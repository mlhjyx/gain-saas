import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { createPinia, setActivePinia } from 'pinia';
import { renderToString } from 'vue/server-renderer';
import { createMemoryHistory, createRouter } from 'vue-router';
import { compile, computed, createSSRApp, effectScope, reactive, ref, shallowReactive, shallowRef, watch } from 'vue';
import { QueryClient } from '@tanstack/vue-query';

const require = createRequire(import.meta.url);
const read = file => readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
function section(file, start, end) {
  const s = read(file);
  const left = s.indexOf(start), right = s.indexOf(end, left + start.length);
  assert(left >= 0 && right > left, [file, start, end].join(' / '));
  return s.slice(left, right);
}
function load(source, imports = {}, globals = {}) {
  const { outputText } = ts.transpileModule(source.replaceAll('import.meta.env.DEV', 'false'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  const resolve = name => imports[name] ?? require(name);
  new Function('exports', 'require', ...Object.keys(globals), outputText)(exports, resolve, ...Object.values(globals));
  return exports;
}
const id = load(read('utils/id.ts'));
const session = load(read('stores/session.ts'));
const nav = load(read('router/navigation.ts'));
const shared = load(read('../../../packages/shared/src/outreach-t0.ts'));
const sharedImports = { '@/utils/sha256': load(read('utils/sha256.ts')), '../../../../../packages/shared/src/outreach-t0': shared, '@/utils/id': id };
const keys = load(read('api/query-keys.ts')).queryKeys;
const mockHttp = fetch => load(read('api/http.ts'), {
  '../realtime/auth-sync': {}, '../router/navigation': nav,
}, { fetch });
const http = mockHttp(() => assert.fail('Unexpected HTTP request'));
const newWrite = () => id.createWriteIntents(() => new Error('conflicting intent'));
const mutation = (file, name, globals) => load(section(file, 'const ' + name + ' = useMutation({', '\n  onSuccess:') +
  '\n}); export { ' + name + ' };', {}, { useMutation: options => options.mutationFn, ...globals })[name];

test('P1-02 JSON snapshot, timestamp, parallel conflict, terminal release and session isolation', async () => {
  setActivePinia(createPinia());
  const store = session.useSessionStore();
  const write = store.sessionResource('writes', newWrite);
  const first = Promise.withResolvers();
  const calls = [];
  const send = (...args) => { calls.push(args); return first.promise; };
  const input = { text: 'original', ids: ['a'] };
  const request = write('x', input, send);
  input.ids.push('b');
  await assert.rejects(write('x', input, send), /conflicting/);
  first.reject({ status: 409, engineCode: 'EXECUTION_UNCERTAIN' });
  await assert.rejects(request);
  await assert.rejects(write('x', input, send), /conflicting/);
  input.ids.pop();
  await assert.rejects(store.sessionResource('writes', newWrite)('x', input, send));
  assert.deepEqual(calls[0], calls[1]);
  await assert.rejects(write('x', input, async () => { throw { status: 422 }; }));
  const fresh = await write('x', input, (_, key) => key);
  assert.notEqual(fresh, calls[0][1]);
  store.clearSession();
  assert.notEqual(store.sessionResource('writes', newWrite), write);
});

test('P1-02 real restricted project, create and employee actions replay identical request bodies after remount', async () => {
  const write = newWrite();
  const projects = 'views/restricted/RestrictedProjectsView.vue';
  const employees = 'views/restricted/RestrictedEmployeesView.vue';
  const calls = [];
  const send = async (...args) => { calls.push(args); throw { status: 503 }; };
  for (const [file, name, globals, input, key] of [
    [projects, 'updateMutation', { updateEmployeeProjectProgress: send }, { projectId: 'p', version: 1, nextStep: 'step' }, 'commandId'],
    [employees, 'createMutation', { createEmployee: send }, { email: 'test@example.com', name: 'test', position: 'sales' }, 'requestId'],
    ...['pause', 'resume', 'cancel', 'assign'].map(action => [employees, 'actionMutation', {
      actionKind: ref(action), targetEmployee: ref({ id: 'e', statusVersion: 'v' }),
      actionReason: ref('reason'), assignName: ref('name'), assignPosition: ref('admin'), [action + 'Employee']: send,
    }, undefined, 'requestId']),
  ]) {
    for (let i = 0; i < 2; i++) await assert.rejects(mutation(file, name, { ...globals, write })(input));
    assert.deepEqual(calls.at(-1), calls.at(-2));
    assert.match(calls.at(-1).at(-1)[key], /^[a-f0-9-]{36}$/);
  }
  assert.match(read(employees), /write\(`employee:resend:/);
});

test('P1-02 every remaining write entry uses a scoped intent and stable manual-send payload', async () => {
  for (const [file, markers] of Object.entries({
    'sourcing/SourcingView': ['lead:accept:', 'task:create:'], 'sourcing/LeadDetailDrawer': ['lead:accept:', 'lead:reject:'],
    'sourcing/SourcingRunConfirmDialog': ['plan:'], 'inbox/InboxContextPanel': ['chat:link:', 'chat:reminder:', 'chat:update:'],
    'inbox/InboxView': ['translate:', 'suggest:', 'extract:', 'confirm:'], 'catalog/CatalogView': ['company:create'],
    'today/TodayView': ['handover:'], 'settings/SettingsTeamTab': ['employee:create:', 'employee:resend:', 'employee:cancel:', 'employee:assign:', 'employee:${statusActionMode'],
    'settings/SettingsChannelsTab': ['wa:disable:', 'wa:unbind:'], 'inbox/InboxEmailPane': ['manual:save:', 'manual:submit:', 'manual:decide:'],
    'social/SocialView': ['social:draft:', 'social:connect:', 'social:destinations:', 'social:disable:', 'social:unbind:'],
    'social/SocialDraftDrawer': ['social:draft:'],
  })) {
    const src = read('views/' + file + '.vue');
    assert(src.includes('useWriteIntent()'), file);
    for (const key of markers) assert(src.includes('write(`' + key) || src.includes("write('" + key), key);
  }
  const calls = [], manualSends = new Map(), manualKeys = id.createIdempotencyLocker();
  for (const status of ['APPROVED', 'UNCONFIRMED', 'QUEUED']) {
    const send = mutation('views/inbox/InboxEmailPane.vue', 'sendManualDraftMutation', {
      manualKeys, manualSends, selectedReplyId: ref('r'),
      manualReplyQuery: { data: ref({ status, draft: { version: 2 }, sendId: status === 'APPROVED' ? null : 'new' }) },
      sendManualReplyDraft: async (...args) => { calls.push(args); if (calls.length === 1) throw { status: 504 }; return { status }; },
    });
    if (!calls.length) await assert.rejects(send()); else await send();
  }
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(calls[1], calls[2]);
});

test('P1-04 single email proof is bound to normalized address, request, row and workspace', async () => {
  const { verifiedChannel, mayRevoke, remainingReasons } = load(read('domains/settings/dnc.ts'), sharedImports);
  const valueHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('a@example.com'))).toString('hex');
  const row = { type: 'email', valueHash, suppressed: false };
  const proof = { verified: true, valueHash, requestId: 'r', workspaceId: 'ws' };
  const verify = (emailCheck, result = row) => verifiedChannel({ emailCheck, results: [result] }, 'email', ' A@WWW.Example.com ', 'ws', 'r');
  assert.equal(await verify(proof), row);
  assert.equal(await verify(undefined), null);
  for (const k of Object.keys(proof)) assert.equal(await verify({ ...proof, [k]: 'other' }), null);
  for (const patch of [{ suppressed: undefined }, { valueHash: 'x' }, { type: 'phone' }]) {
    assert.equal(await verify(proof, { ...row, ...patch }), null);
  }
  assert(!mayRevoke({ type: 'email', revocable: true, id: crypto.randomUUID() }));
  assert(mayRevoke({ type: 'email', revocable: false, targetSignalId: crypto.randomUUID() }));
  assert.deepEqual(remainingReasons({ suppression: { activeReasons: ['unsubscribed', 'complaint'] } }), ['unsubscribed', 'complaint']);
  const s = read('views/settings/SettingsComplianceTab.vue');
  assert(s.includes('{ type: dncChannelFilter.value }') && s.includes('seq !== checkSeq'));
  assert(s.includes('watch([precheckValue, precheckType') && s.includes("activeReasons.join(', ')"));
  assert(s.includes('channels: [{ type, value }], workspaceId'));
});

test('P1-05 mounted member query options make zero speculative calls, including after access loss', () => {
  for (const [name, pkg] of [['View', 'leadPackageQuery'], ['Drawer', 'memberPackageQuery']]) {
    let calls = 0;
    const file = 'views/customers/CustomerDetail' + name + '.vue';
    const data = ref();
    const src = section(file, 'const mayReadContacts =', '// ── 统一实体视图');
    const ui = load(src + '\nexport {memberContactsQuery, visibleContacts}', {}, {
      computed, isAdmin: ref(false), [pkg]: { data, isSuccess: ref(true), isFetching: ref(false) }, resolvedMode: ref('lead'), open: ref(true),
      leadIdParam: ref('a'), targetLeadId: ref('a'), queryKeys: keys, memberCustomersApi: { fetchMemberContacts() { calls++; } },
      useQuery: opts => ({ ...opts, data: ref({ roles: ['old'] }) }),
    });
    const run = () => { if (ui.memberContactsQuery.enabled.value) ui.memberContactsQuery.queryFn({}); };
    run();
    data.value = { memberContactAccess: { canAccessLead: false } };
    run();
    assert.equal(calls, 0);
    data.value.memberContactAccess.canAccessLead = true;
    run();
    assert.equal(calls, 1);
    data.value.memberContactAccess.canAccessLead = false;
    run();
    assert.equal(calls, 1);
    assert.equal(ui.visibleContacts.value, undefined);
    assert(read(file).includes('!mayReadContacts.value || !lookupEligible.value'));
  }
});

test('P0-02 admin list and drawer carry the selected lead into full-page T0 review', async () => {
  const isAdmin = ref(true), targetLeadId = ref('lead+1&2'), resolvedCompanyId = ref('co/1');
  const globals = { computed, isAdmin, targetLeadId, resolvedCompanyId, routeBuilders: nav.routeBuilders };
  const { fullPageRoute } = load(section('views/customers/CustomerDetailDrawer.vue', 'const fullPageRoute =',
    'function handleOpenFullPage') + 'export { fullPageRoute };', {}, globals);
  const { getFullDetailRoute } = load(section('views/customers/CustomersView.vue', 'function getFullDetailRoute',
    '// ── 展示格式化') + 'export { getFullDetailRoute };', {}, globals);
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/customers/company/:companyId', component: {} }, { path: '/customers/lead/:leadId', component: {} },
  ] });
  const row = { companyId: resolvedCompanyId.value, leadId: targetLeadId.value };
  const route = reactive(router.resolve(fullPageRoute.value));
  assert.equal(route.params.companyId, row.companyId);
  assert.equal(route.query.leadId, row.leadId);
  assert.equal(router.resolve(getFullDetailRoute(row)).fullPath, route.fullPath);
  const file = 'views/customers/CustomerDetailView.vue';
  const adminDetailQuery = { data: ref({ company: { id: row.companyId }, leadId: 'fallback' }) };
  const { effectiveLeadId } = load(section(file, 'const leadIdParam =', '// 零 403') +
    section(file, 'const effectiveLeadId =', 'const { checkEligibility') + 'export { effectiveLeadId };', {},
    { computed, route, isAdmin, resolvedMode: ref('company'), adminDetailQuery });
  assert.equal(effectiveLeadId.value, row.leadId);
  assert.match(read(file), /useT0Check\(effectiveLeadId,/);
  assert.match(read(file), /:disabled="!effectiveLeadId \|\| checking"/);
  route.query = {};
  assert.equal(effectiveLeadId.value, 'fallback');
  adminDetailQuery.data.value = { company: { id: row.companyId } };
  route.query = { leadId: ['ambiguous', 'duplicate'] };
  assert.equal(effectiveLeadId.value, '');
  targetLeadId.value = '';
  assert.deepEqual(router.resolve(fullPageRoute.value).query, {});
  isAdmin.value = false;
  targetLeadId.value = row.leadId;
  Object.assign(route, router.resolve(fullPageRoute.value));
  route.query = { leadId: 'ignored' };
  assert.equal(route.params.leadId, row.leadId);
  assert.equal(effectiveLeadId.value, row.leadId);
});

test('P0-02 drawer OPT_OUT survives remount, isolates leads and drops stale checks on session change', async () => {
  setActivePinia(createPinia());
  const store = session.useSessionStore();
  const buyer = { '@/domains/customers/lead-eligibility': load(read('domains/customers/lead-eligibility.ts')) };
  const result = { consentStatus: 'OPT_OUT', channels: { mailto: {}, phone: {}, whatsapp: {}, linkedin: {} } };
  const delayed = Promise.withResolvers();
  const calls = [];
  const { useT0Check } = load(read('views/customers/use-t0-check.ts'), {
    ...buyer, '@/stores/session': session, '@/api/http': http, 'vue-i18n': { useI18n: () => ({ t: key => key }) },
    '@/components/ui': { toast: { success() {}, error: assert.fail } },
    './compliance-gates': load(read('views/customers/compliance-gates.ts'), buyer),
    '@/api/domains/customers': { customersApi: { checkT0Eligibility({ leadId }) {
      calls.push(leadId);
      return calls.length === 1 ? result : delayed.promise;
    } } },
  });
  const open = ref(true), leadId = ref('a'), country = ref('NL');
  const drawer = effectScope();
  const ui = drawer.run(() => useT0Check(leadId, ref('company'), ref({ status: 'NEW' }), country, open));
  await ui.checkEligibility();
  open.value = false;
  drawer.stop();
  const mount = () => useT0Check(leadId, ref('company'), ref(), country);
  const page = mount();
  assert.equal(page.deniedChannels.value.length, 4);
  assert.equal(page.t0CheckResult.value.consentStatus, 'OPT_OUT');
  assert.deepEqual(calls, ['a']);
  leadId.value = 'b';
  assert.equal(page.t0CheckResult.value, null);
  leadId.value = 'a';
  country.value = 'DE';
  assert.equal(page.t0CheckResult.value, null);
  country.value = 'NL';
  assert.equal(page.deniedChannels.value.length, 4);
  const recheck = page.checkEligibility();
  assert.equal(mount().t0CheckResult.value, null);
  assert.deepEqual(calls, ['a', 'a']);
  store.clearSession();
  delayed.resolve(result);
  await recheck;
  assert.equal(page.t0CheckResult.value, null);
  assert.equal(mount().t0CheckResult.value, null);
  await page.checkEligibility();
  assert.equal(mount().deniedChannels.value.length, 4);
  store.clearSession();
  assert.equal(page.t0CheckResult.value, null);
  assert.equal(mount().t0CheckResult.value, null);
});

test('L2-02 unassigned members see no lookup invitation in either empty roles panel', async () => {
  for (const name of ['View', 'Drawer']) {
    const source = read('views/customers/CustomerDetail' + name + '.vue');
    const title = source.indexOf(name === 'Drawer' ? 'workbench.detail.publicRolesTitle' : 'workbench.detail.noPublicRolesTitle');
    const panel = source.slice(source.lastIndexOf('<div', title), source.indexOf('</template>', title));
    const render = compile(panel);
    const html = mayReadContacts => renderToString(createSSRApp({ render, setup: () => ({ mayReadContacts, publicRoles: [], t: key => key }) }));
    assert.doesNotMatch(await html(false), /noPublicRolesHint|noPublicRolesTitle/, name);
    assert.match(await html(true), /noPublicRolesHint/, name);
  }
});

test('P1-06 legacy status-only, empty positions, exhausted seats and masked self', () => {
  const { mayCreateEmployee, selfMembership } = load(read('domains/settings/directory.ts'));
  const valid = { positions: ['sales'], seats: { available: 1 } };
  assert(mayCreateEmployee(valid));
  for (const patch of [{ statusOnly: true }, { positions: [] }, { seats: { available: 0 } }]) {
    assert(!mayCreateEmployee({ ...valid, ...patch }));
  }
  assert.equal(selfMembership([{ email: 'a***', id: 'member', userId: 'u' }], 'u'), 'member');
  assert.equal(selfMembership([{ email: 'a***', id: 'member' }], 'u'), undefined);
  assert(!read('views/settings/SettingsTeamTab.vue').includes('currentEmail'));
});

test('P1-07 Ops skips tenant wiring. Production debug capability is frozen and read-only', () => {
  setActivePinia(createPinia());
  const store = session.useSessionStore();
  let subscribed = 0, fetches = 0, event;
  const window = { location: { pathname: '/ops/login' } };
  const runtime = load(read('realtime/runtime-wiring.ts'), {
    '../api/domains/auth': { fetchSession() { fetches++; } }, '../api/http': http, '../api/query-keys': { queryKeys: keys },
    '../i18n': {}, '../router/navigation': nav, '../stores/bgTasks': {},
    './auth-sync': { getTabId: () => 'tab', authSync: { subscribe(fn) { event = fn; subscribed++; return () => {}; } } },
  }, { window });
  const route = ref({ path: '/ops/login', meta: { shell: 'ops' } });
  const deps = { router: { currentRoute: route, afterEach: () => () => {} }, sessionStore: store,
    uiPrefsStore: {}, bgTasksStore: {}, realtimeStore: { activeAudiences: [] }, queryClient: {} };
  runtime.initGainosRuntime(deps);
  assert.equal(subscribed, 0);
  assert(!window.__GAINOS_SSE_DEBUG__);
  window.location.pathname = '/login';
  route.value = { path: '/login', meta: { shell: 'public' } };
  const handle = runtime.initGainosRuntime(deps);
  const debug = window.__GAINOS_SSE_DEBUG__;
  assert.deepEqual(Object.keys(debug), ['getSnapshot']);
  assert(Object.isFrozen(debug) && Object.isFrozen(debug.getSnapshot()) && Object.isFrozen(debug.getSnapshot().activeStreams));
  route.value = { path: '/ops', meta: { shell: 'ops' } };
  for (const type of ['AUTH_ACCOUNT_CHANGED', 'AUTH_LOGOUT', 'SESSION_INVALIDATED']) event({ type });
  assert.equal(fetches, 0);
  assert.equal(store.sessionGeneration, 0);
  handle.dispose();
  assert.match(read('main.ts'), /if \(!ops\)[\s\S]*import\('\.\/realtime\/runtime-wiring'\)/);
  assert.doesNotMatch(read('api/domains/ops.ts'), /admin\/v1|EnterpriseApplication|platformAdmin/);
  assert.doesNotMatch(read('api/query-keys.ts'), /platformAdminSession|enterpriseApplication/);
});

test('P1-09 actual XHR branch invalidates once and rejects permission and quota errors without re-presign', async () => {
  let probes = 0, invalidations = 0;
  const client = mockHttp(async () => { probes++; return new Response('', { status: 401 }); });
  client.configureHttp({ onSessionInvalidated() { invalidations++; } });
  class Xhr {
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return 'header-id'; }
    send() { this.status = 401; this.responseText = JSON.stringify({ meta: { requestId: 'unsafe\n' } }); this.onload(); }
  }
  const upload = load(read('api/upload-chunker.ts') + '\nexport { sendBinaryWithXhr, parseXhrError }', {
    './http': client, '@/utils/id': id, '@/utils/format': {},
  }, { XMLHttpRequest: Xhr });
  const results = await Promise.allSettled([1, 2].map(() => upload.sendBinaryWithXhr({ body: new Blob() })));
  assert.equal(probes, 1);
  assert.equal(invalidations, 1);
  for (const { reason } of results) {
    assert.equal(reason.status, 401);
    assert.equal(reason.requestId, 'header-id');
    assert(!reason.requiresPresign);
  }
  assert.equal(upload.parseXhrError(409, { meta: { requestId: 'safe.1:ok' } }, 'header-id').requestId, 'safe.1:ok');
  assert.equal(upload.parseXhrError(403, {}, '<unsafe>').requestId, undefined);
  assert(!upload.expiredUpload(403, 'FORBIDDEN'));
  assert(!upload.expiredUpload(409, 'SELLER_DOCUMENT_QUOTA_EXCEEDED'));
  assert(upload.expiredUpload(403, 'UPLOAD_SESSION_EXPIRED'));
  assert(upload.expiredUpload(404, 'NO_SUCH_UPLOAD'));
  assert(upload.expiredUpload(410));
  const panel = read('views/catalog/CatalogUploadPanel.vue');
  for (const owner of ['quotaBanner', 'item']) assert(panel.includes(owner + '.requestId'));
  assert.match(read('api/domains/workspace.ts'), /usage-summary',[^}]+\}[^}]+noStore: true/);
  assert.match(read('api/domains/catalog.ts'), /seller-documents`, \{\s*params: cursor[^\n]+noStore: true/);
});

test('P1-10 lockless tabs use one visible-only 30 second timer per tab, no SSE or control global', () => {
  let connects = 0, polls = 0;
  const timers = new Map();
  const window = { addEventListener() {} }, document = { visibilityState: 'hidden' };
  const { sseBus } = load(read('realtime/sse-bus.ts'), { './auth-sync': { getTabId: () => 't' } }, {
    window, document, navigator: {}, BroadcastChannel: undefined,
    setInterval(fn, ms) { timers.set(ms, fn); return ms; }, clearInterval(ms) { timers.delete(ms); }, fetch() { connects++; },
  });
  sseBus.onFallbackPoll(() => polls++);
  for (let i = 0; i < 2; i++) sseBus.start({ authenticated: true, workspaceId: 'ws' });
  assert.equal(sseBus.getSnapshot().state, 'degraded-polling');
  assert.equal(sseBus.getSnapshot().role, 'follower');
  timers.get(30000)();
  assert.equal(polls, 0);
  document.visibilityState = 'visible';
  timers.get(30000)();
  assert.equal(polls, 1);
  assert.equal(connects, 0);
  assert(!window.__GAINOS_SSE_BUS__);
  sseBus.stop();
  assert.equal(timers.size, 0);
});

test('P1-11 onboarding projection distinguishes absent, draft, completed and missing proof', () => {
  const activeCompanyId = ref(null), data = ref();
  const { companyStage } = load(section('views/catalog/CatalogView.vue', 'const companyStage =', 'const resumingDraft') +
    'export { companyStage }', {}, { activeCompanyId, onboardingStatusQuery: { data }, computed });
  assert.equal(companyStage.value, 'none');
  activeCompanyId.value = 'a';
  assert.equal(companyStage.value, 'unknown');
  data.value = { complete: false };
  assert.equal(companyStage.value, 'draft');
  data.value.complete = true;
  assert.equal(companyStage.value, 'complete');
});

test('P1-11 WhatsApp dispatch keeps exact confirmed body, files and key on retry. Wrong recipients are excluded', async () => {
  const { canDispatchQuote } = load(read('domains/inbox/quote.ts'));
  const conversation = { id: 'c', channelAccountId: 'a', relatedProjects: [{ id: 'p' }] };
  const quote = { id: 'q', conversationId: 'c', channelAccountId: 'a', projectId: 'p', validUntil: '2099-01-01',
    renderedSummary: 'Confirmed price\n', termsComplete: true, status: 'confirmed' };
  assert(canDispatchQuote(quote, conversation));
  for (const patch of [{ specialDiscount: true }, { expired: true }, { status: 'draft' }, { projectId: 'other' },
    { channelAccountId: 'other' }, { conversationId: 'other' }]) assert(!canDispatchQuote({ ...quote, ...patch }, conversation));
  const calls = [];
  let captured, mutationOptions;
  const { sendComposer } = load(section('views/inbox/InboxView.vue', 'function sendComposer()', 'function handleComposerKeydown') +
    '\nexport {sendComposer}', {}, {
    pendingMessage: ref(), composerMounted: true, sessionStore: { sessionGeneration: 1 }, selectedConversationId: ref('c'),
    selectedConversation: ref(conversation), draftIdempotencyKey: ref('k'), quoteOpen: ref(true), selectedQuote: ref(quote),
    canDispatchQuote, canSubmitMessage: ref(true), write: newWrite(),
    useMutation(opts) { mutationOptions = opts; return { mutate(s) { captured = s; }, isPending: ref(false) }; },
    submitChatMessage: async (...args) => { calls.push(args); throw { code: 'DISPATCH_UNCERTAIN', status: 409 }; },
  });
  sendComposer();
  quote.renderedSummary = 'changed';
  await assert.rejects(mutationOptions.mutationFn(captured));
  await assert.rejects(mutationOptions.mutationFn(captured));
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0][0], 'c');
  assert.deepEqual(calls[0][1], { content: 'Confirmed price\n', quoteVersionId: 'q', useQuoteAttachments: true });
  assert.match(calls[0][2], /^[a-f0-9-]{36}$/);
});

test('P1-11 paused/legacy fence prevents open and link even if an earlier active read finishes late', async () => {
  const file = 'views/purchases/PurchasesView.vue';
  setActivePinia(createPinia());
  const store = session.useSessionStore();
  const calls = [];
  const { submitPurchase } = load(section(file, 'async function submitPurchase', 'const DECIMAL_RE') + '\nexport {submitPurchase}', {}, {
    generation: store.sessionGeneration, sessionStore: store, requests: new Map(), t: k => k,
    purchaseMode: computed(() => store.modeFence ?? 'active'),
    actPurchase: async cmd => { calls.push(cmd); return { sourceId: 's' }; },
  });
  await submitPurchase({ kind: 'intake' }, 'i');
  for (const mode of ['paused', 'legacy']) {
    const late = store.boardRead();
    store.observeMode(mode);
    late('active');
    for (const kind of ['open', 'link']) await assert.rejects(submitPurchase({ kind }, 'k'), /checkIntent/);
  }
  assert.equal(calls.length, 1);
  assert(read('realtime/runtime-wiring.ts').includes('sessionStore.observeMode(event.mode)'));
  assert(read(file).includes('showAddSourceForm" :inert="!canWriteProject'));
});

test('restricted probe ordering, revoked cache, transient retry, maintenance and single-flight invalidation', async () => {
  for (const file of ['router/index.ts', 'realtime/runtime-wiring.ts', 'views/restricted/RestrictedShell.vue', 'views/public/LoginView.vue']) {
    assert.match(read(file), /position: \w+\.workspace\.position \?\? null/);
  }
  const { purgeDirectory } = load(read('domains/settings/revoke-directory.ts'), { '@/api/query-keys': { queryKeys: keys } });
  const queryClient = new QueryClient();
  const queryKey = keys.restricted.employees();
  const late = Promise.withResolvers();
  queryClient.setQueryData(queryKey, ['old']);
  const pending = queryClient.fetchQuery({ queryKey, queryFn: () => late.promise }).catch(() => {});
  setActivePinia(createPinia());
  const sessionStore = session.useSessionStore();
  sessionStore.setSession({ userId: 'u', workspaceId: 'ws', canManageEmployees: true, identityOnly: true });
  const redirects = [], revoked = [], probes = [], warnings = [];
  const mount = () => load(section('views/restricted/RestrictedShell.vue', 'function downgradeNotice()', 'function handleVisibilityChange') +
    '\nexport {probeSession, probeFailed, disputedDowngraded}', {}, {
    ref, sessionStore, userEmail: ref('u@example.com'), queryClient, purgeDirectory,
    fetchSession: () => { const d = Promise.withResolvers(); probes.push(d); return d.promise; },
    t: key => key, toast: { warning: message => warnings.push(message) }, route: { path: nav.ROUTES.RESTRICTED_EMPLOYEES },
    router: { replace: to => redirects.push(to) }, ROUTES: nav.ROUTES, ApiError: http.ApiError,
    notifyUnauthorized: code => revoked.push(code),
  });
  const ui = mount();
  const oldGeneration = sessionStore.sessionGeneration;
  const a = ui.probeSession(true), b = ui.probeSession(true);
  const fresh = { user: { id: 'u' }, workspace: { id: 'ws', role: 'member', position: 'verbatim', identityOnly: true } };
  probes[1].resolve(fresh);
  await b;
  probes[0].resolve({ ...fresh, workspace: { ...fresh.workspace, position: 'stale', canManageEmployees: true } });
  await a;
  late.resolve(['secret']);
  await pending;
  assert.equal(queryClient.getQueryData(queryKey), undefined);
  assert.equal(sessionStore.snapshot.position, 'verbatim');
  assert(!sessionStore.canManageEmployees);
  assert.deepEqual(redirects, [nav.ROUTES.RESTRICTED_PROJECTS]);
  assert(sessionStore.sessionGeneration > oldGeneration);
  assert.deepEqual(warnings, ['restricted.disputedDesc']);
  const remounted = mount();
  assert.equal(remounted.disputedDowngraded.value, true);
  assert.notEqual(ui.disputedDowngraded, remounted.disputedDowngraded);
  remounted.disputedDowngraded.value = false;
  assert.equal(mount().disputedDowngraded.value, false);
  assert.match(read('views/restricted/RestrictedShell.vue'), /v-else-if="disputedDowngraded"[\s\S]*@click="disputedDowngraded = false"/);
  for (const status of [0, 503, 401]) {
    const p = ui.probeSession(true);
    probes.at(-1).reject(new http.ApiError({ status, code: 'ERR', retryAfterSeconds: 15 }));
    await p;
    if (!status) assert(ui.probeFailed.value && sessionStore.isAuthenticated);
  }
  assert.equal(sessionStore.maintenanceHoldSeconds, 15);
  assert.deepEqual(revoked, ['ERR']);
});

test('P2-01..03 registration-policy, shell split and initial query budgets', () => {
  assert(nav.isAuth401ExemptApiPath('/api/auth/registration-policy'));
  assert(http.isAuth401Exempt('/auth/registration-policy?version=1'));
  assert(!http.isAuth401Exempt('/auth/registration-policy-other'));
  assert(!read('api/http.ts').includes('registration-policy'));
  assert.doesNotMatch(read('main.ts'), /^import .*from .*runtime-wiring/m);
  const analytics = read('views/analytics/AnalyticsView.vue');
  assert.equal((analytics.match(/^  enabled: isAdmin,/gm) ?? []).length, 1);
  for (const flag of ['trendsOpen', 'judgmentOpen', 'catalogOpen', 'reconciliationOpen']) {
    assert(analytics.includes('const ' + flag + ' = ref(false)'));
    assert(analytics.includes('isAdmin.value && ' + flag + '.value'));
  }
  const compliance = read('views/settings/SettingsComplianceTab.vue');
  assert.equal((compliance.match(/enabled: computed\(\(\) => isAdmin.value && activeSubtab.value === 'health'/g) ?? []).length, 2);
  assert(!compliance.includes('enabled: isAdmin,'));
});

test('P2-04 rejects A-B-A, later same-entity requests, generation changes and unmounted callbacks', () => {
  const store = { sessionGeneration: 1 };
  const { useEntityGuard } = load(read('composables/useEntityGuard.ts'), { '@/stores/session': { useSessionStore: () => store } });
  const entity = ref('a'), scope = effectScope();
  const guard = scope.run(() => useEntityGuard(() => entity.value));
  const older = guard('older'), first = guard('ai'), second = guard('ai');
  assert(older() && !first() && second());
  entity.value = 'b'; entity.value = 'a';
  assert(!older() && !second());
  const commitment = guard('commitment');
  store.sessionGeneration++;
  assert(!commitment());
  const contact = guard('verify');
  scope.stop();
  assert(!contact());
  for (const name of ['older', 'suggest', 'commitment']) assert(read('views/inbox/InboxView.vue').includes("conversationGuard('" + name + "')"));
  assert(read('views/customers/CustomerDetailDrawer.vue').includes("contactGuard('verify')"));
});

test('P2-05 URL filtering, credential clearing on close, Microsoft aliases', () => {
  const { safeExternalHref } = load(read('utils/url.ts'));
  for (const raw of ['javascript:alert(1)', '//example.org', 'file:///etc', 'https://a@b', 'data:text/html,1', '']) assert(!safeExternalHref(raw));
  assert.equal(safeExternalHref('https://example.org'), 'https://example.org/');
  for (const file of ['catalog/DocumentPreviewDrawer', 'purchases/PurchasesView', 'customers/CustomerDetailView']) {
    assert(read('views/' + file + '.vue').includes('safeExternalHref('));
  }
  const credForm = { password: 'smtp', imapPassword: 'imap' }, credDialogOpen = ref(true);
  load(section('views/settings/SettingsChannelsTab.vue', 'function clearPasswords()', 'const saveCredentialsMutation'),
    {}, { watch, onUnmounted() {}, credForm, credDialogOpen });
  credDialogOpen.value = false;
  assert.deepEqual(credForm, { password: '', imapPassword: '' });
  for (const slug of ['m365', 'microsoft']) {
    const { providerLabel } = load(section('views/public/OAuthCallbackView.vue', 'const providerSlug =', 'onMounted(') +
      'export {providerLabel}', {}, { computed, route: { params: { provider: slug } }, t: key => key });
    assert.equal(providerLabel.value, 'oauth.providerMicrosoft');
  }
});

test('publish guards enforce rights, platform, visibility, video, LinkedIn and X official domains', () => {
  const g = load(read('domains/social/publish-guards.ts'));
  assert.equal(g.DEFAULT_MAX_VIDEO_BYTES, 100_000_000);
  for (const [loading, error, options] of [[true, false, ['SELF_ONLY']], [false, true, ['SELF_ONLY']], [false, false, ['fake']]]) {
    assert.deepEqual(g.tikTokVisibility(loading, error, options).options, []);
  }
  assert.deepEqual(g.tikTokVisibility(false, false, ['SELF_ONLY']), { state: 'ready', options: ['SELF_ONLY'] });
  assert(!g.validateXLinksClient(undefined, 'Visit example.com'));
  const cap = { limits: { allowedOfficialWebsiteHosts: ['example.org'], maxOfficialWebsiteLinks: 1 } };
  assert(g.validateXLinksClient(cap, 'https://shop.example.org'));
  assert(!g.validateXLinksClient(cap, 'https://evil-example.org'));
  assert(!g.validateXLinksClient(cap, 'example.org and example.org'));
  assert(!g.linkedInTextAllowed('x'.repeat(3001)));
  assert(!g.linkedInMediaAllowed([{ kind: 'image', mimeType: 'image/png', byteLength: 5000001 }]));
  for (const provider of ['facebook', 'x', 'instagram', 'tiktok', 'linkedin']) {
    const task = { provider, status: 'succeeded' };
    assert.equal(g.isRemoteDeletable(task, true), ['facebook', 'x'].includes(provider));
    assert(!g.isRemoteDeletable(task, false));
    const deleted = { ...task, deleteState: 'manual_deleted' };
    assert(!g.isRemoteDeletable(deleted, true));
    assert(!g.canUndoManualDelete(deleted, true, false));
    assert(g.canUndoManualDelete(deleted, true, true));
  }
});

test('audit labels do not expose raw actor IDs and both dictionaries cover every known action', () => {
  const audit = load(read('domains/settings/audit-format.ts'));
  for (const key of audit.KNOWN_PUBLISH_AUDIT_ACTIONS) {
    for (const lang of ['zh', 'en']) assert(read('i18n/modules/auth-' + lang + '.ts').includes(audit.AUDIT_ACTION_KEY_MAP[key].slice(7) + ':'));
  }
  for (const raw of ['system', 's@example.org', 'opaque', crypto.randomUUID()]) assert(!audit.formatAuditActorLabel(raw).includes(raw));
  assert.equal(audit.formatAuditActorLabel(null, 'system'), 'system');
});

test('outreach is one-use, time/user/workspace bound, requires manual selection on mismatch and a source notice in CH/EU/EEA', () => {
  const saved = new Map();
  const sessionStorage = { setItem: (k, v) => saved.set(k, v), getItem: k => saved.get(k), removeItem: k => saved.delete(k) };
  let now = Date.now();
  const c = load(read('domains/outreach/compose-handoff.ts'), sharedImports, { sessionStorage, Date: { now: () => now } });
  const data = { workspaceId: 'w', userId: 'u', leadId: 'l', internalDraft: true, subject: 's', body: 'b' };
  const save = () => c.saveOutreachComposeHandoff(data);
  const token = save();
  assert.equal(c.consumeOutreachComposeHandoff(token, data).internalDraft, true);
  assert.equal(c.consumeOutreachComposeHandoff(token, data), null);
  for (const key of ['userId', 'workspaceId', 'leadId']) assert.equal(c.consumeOutreachComposeHandoff(save(), { ...data, [key]: 'different' }), null);
  const expired = save();
  now += c.COMPOSE_TTL_MS + 1;
  assert.equal(c.consumeOutreachComposeHandoff(expired, data), null);
  assert(c.isConfirmedRecommendedLead({ queue: 'recommended', status: 'QUALIFIED' }));
  assert(!c.isConfirmedRecommendedLead({ queue: 'pending', status: 'QUALIFIED' }));
  assert(!c.isConfirmedRecommendedLead({ queue: 'recommended', status: 'NEW' }));
  for (const country of ['CH', 'FR', 'NO']) assert(c.requiresOutreachSourceNotice(country));
  assert(!c.requiresOutreachSourceNotice('US'));
  assert.deepEqual(c.restoreTarget('a', ['b'], true), { requireManualSelection: true, recipient: '' });
  assert.equal(c.restoreTarget('a', ['a'], false).requireManualSelection, true);
  assert.equal(c.restoreTarget('a', ['a'], true).recipient, 'a');
});

test('bootstrap actually initializes the requested realm with matching module exports', async () => {
  const main = section('main.ts', 'async function bootstrap()', 'void bootstrap();');
  for (const pathname of ['/ops', '/ops/login', '/ops/future', '/login', '/restricted/projects']) {
    const calls = [];
    const app = { use() {}, mount() { calls.push('mount'); } };
    const { bootstrap } = load(main + 'export {bootstrap}', {
      '@tanstack/vue-query': { QueryClient: class {}, VueQueryPlugin: {} },
      './realtime/runtime-wiring': { initGainosRuntime() { calls.push('tenant'); } },
      './stores/realtime': { useRealtimeStore: () => ({}) },
    }, {
      createApp: () => app, createPinia, App: {}, i18n: {}, window: { location: { pathname } },
      useUiPrefsStore: () => ({}), useSessionStore: () => ({}), loadLocaleMessages() {},
      router: { isReady() {} },
    });
    await bootstrap();
    assert.deepEqual(calls, pathname.startsWith('/ops') ? ['mount'] : ['tenant', 'mount']);
  }
});

test('directory 403 evicts old employees before redirect and discards a late successful response', async () => {
  setActivePinia(createPinia());
  const store = session.useSessionStore();
  store.setSession({ userId: 'actor', workspaceId: 'w', canManageEmployees: true });
  const queryClient = new QueryClient(), queryKey = keys.restricted.employees();
  queryClient.setQueryData(queryKey, { employees: [{ id: 'e' }] });
  const routes = [], late = Promise.withResolvers();
  const { purgeDirectory } = load(read('domains/settings/revoke-directory.ts'), { '@/api/query-keys': { queryKeys: keys } });
  const source = section('views/restricted/RestrictedEmployeesView.vue', 'const generation =', 'const directory =');
  const ui = load(source + 'export {directoryQuery, revokeDirectory}', {}, {
    session: store, ref, computed, queryClient, queryKeys: keys, ApiError: http.ApiError, purgeDirectory,
    ROUTES: nav.ROUTES, useQuery: opts => opts, fetchEmployees: () => late.promise,
    router: { currentRoute: ref({ path: nav.ROUTES.RESTRICTED_EMPLOYEES }), replace(path) {
      assert.equal(queryClient.getQueryData(queryKey), undefined);
      routes.push(path);
    } },
  });
  const readEmployees = ui.directoryQuery.queryFn({ signal: new AbortController().signal });
  await ui.revokeDirectory(new http.ApiError({ status: 403, code: 'FORBIDDEN' }));
  late.resolve({ employees: [{ id: 'old' }] });
  await assert.rejects(readEmployees, { name: 'AbortError' });
  assert.equal(ui.directoryQuery.enabled.value, false);
  assert.deepEqual(routes, [nav.ROUTES.RESTRICTED_PROJECTS]);
});

test('P1-11 direct claim and assignment cannot bypass paused mode', () => {
  for (const name of ['claimMutation', 'assignMutation']) {
    const fn = mutation('views/purchases/PurchasesView.vue', name, {
      generation: 1, sessionStore: { sessionGeneration: 1 }, selectedProject: ref({ id: 'p' }),
      canManageMode: ref(true), purchaseMode: ref('paused'), t: k => k,
    });
    assert.throws(() => fn({ id: 'p' }), /checkIntent/);
  }
});

test('DNC precheck resets synchronously and late responses cannot restore a prior address result', async () => {
  const file = 'views/settings/SettingsComplianceTab.vue';
  const wait = Promise.withResolvers();
  const run = section(file, 'const precheckType =', 'function refreshSubtab()') +
    'export {precheckValue, precheckMutation, precheckResults}';
  const ui = load(run, {}, {
    ref, watch, sessionStore: { workspaceId: 'w', sessionGeneration: 1 }, useMutation: opts => opts.mutationFn,
    ...id, checkWorkspaceDncChannels: () => wait.promise, verifiedChannel: async () => ({ suppressed: false }),
  });
  ui.precheckValue.value = 'before@example.com';
  const pending = ui.precheckMutation();
  ui.precheckResults.value = [{ suppressed: false }];
  ui.precheckValue.value = 'after@example.com';
  assert.deepEqual(ui.precheckResults.value, []);
  wait.resolve({});
  await pending;
  assert.deepEqual(ui.precheckResults.value, []);
});

test('R1-1 recorded intake survives a definite open rejection. Only uncertain creates freeze the form', async () => {
  const file = 'views/purchases/PurchasesView.vue';
  const source = section(file, 'const generation = sessionStore.sessionGeneration;', 'const DECIMAL_RE') +
    section(file, 'function parseList(', 'function nowLocalInput') +
    section(file, 'const createDialogOpen =', 'const createModeTabs') +
    section(file, 'const createForm =', 'const detailDrawerOpen =') +
    'export { createForm, createProjectMutation, hasUncertainCreateRequest, hasRecordedIntakeSource, restartCreate, requests }';
  setActivePinia(createPinia());
  const sessionStore = session.useSessionStore(), calls = [];
  const intake = Promise.withResolvers();
  let failure = { status: 400 };
  const mount = () => load(source, {}, {
    ...id, sessionStore, ref, reactive, computed, purchaseMode: ref('active'), board: ref({}), t: key => key,
    nowLocalInput: () => '2026-12-01T00:00', toIsoOffset: v => v, handlePurchaseError() {},
    useMutation: options => options, actPurchase: async cmd => {
      calls.push(cmd);
      if (cmd.kind === 'intake') return intake.promise;
      throw failure;
    },
  });
  let ui = mount();
  Object.assign(ui.createForm, { title: 'bad', sourceAccount: 'acct', sourceSummary: 'inquiry' });
  const submit = () => ui.createProjectMutation.mutationFn().catch(error => {
    assert.equal(error, failure);
    ui.createProjectMutation.onError(error);
  });
  const first = submit();
  assert(ui.hasUncertainCreateRequest.value);
  intake.resolve({ sourceId: 'recorded' });
  await first;
  ui = mount();
  assert(ui.hasRecordedIntakeSource.value && !ui.hasUncertainCreateRequest.value);
  ui.requests.set('other', { kind: 'intake', projectId: 'other' });
  assert(!ui.hasUncertainCreateRequest.value);
  Object.assign(ui.createForm, { title: 'fixed', productsText: 'p1,p2', participantsText: 'buyer', nextStep: 'call' });
  failure = { status: 409, code: 'RESULT_UNKNOWN' };
  await submit();
  assert.deepEqual(calls.map(c => c.kind), ['intake', 'open', 'open']);
  assert.equal(calls[2].sourceId, 'recorded');
  assert.notEqual(calls[2].commandId, calls[1].commandId);
  assert.equal(calls[2].title, 'fixed');
  assert.deepEqual(calls[2].products, ['p1', 'p2']);
  assert.deepEqual(calls[2].participants, ['buyer']);
  assert.equal(calls[2].nextStep, 'call');
  assert(ui.hasUncertainCreateRequest.value);
  ui.restartCreate();
  assert(ui.hasRecordedIntakeSource.value && ui.hasUncertainCreateRequest.value);
  failure = { status: 409 };
  await submit();
  assert.deepEqual(calls[3], calls[2]);
  assert(!ui.hasUncertainCreateRequest.value);
  ui.restartCreate();
  assert(!ui.hasRecordedIntakeSource.value);
  assert.equal(ui.createForm.sourceSummary, '');
  assert.equal(ui.createForm.title, '');
  const html = section(file, 'v-model:open="createDialogOpen"', '</UiDialog>');
  assert(html.includes(':inert="hasUncertainCreateRequest || purchaseMode !== \'active\'"'));
  assert.match(html, /:inert="hasRecordedIntakeSource"[\s\S]*createForm.sourceSummary[\s\S]*v-else[\s\S]*createForm.title/);
  assert.match(html, /v-if="hasRecordedIntakeSource && !hasUncertainCreateRequest"[^>]*@click="restartCreate"/);
});

test('R1-3 SHA-256 fallback handles UTF-8, offset views, padding boundaries, DNC and social files', async () => {
  const browser = { globalThis: { crypto: { subtle: undefined } } };
  const fallback = load(read('utils/sha256.ts'), {}, browser);
  const digest = data => createHash('sha256').update(data).digest('hex');
  for (const value of ['', 'abc', 'buyer@example.org', '询盘 🚢 café']) {
    assert.equal(await fallback.sha256TextHex(value), digest(value));
  }
  const bytes = Uint8Array.from({ length: 65541 }, (_, i) => i * 239);
  for (const length of [1, 55, 56, 63, 64, 65, 119, 120, 128, 65537]) {
    const view = bytes.subarray(3, 3 + length);
    assert.equal(await fallback.sha256Hex(view), digest(view));
    assert.equal(await sharedImports['@/utils/sha256'].sha256Hex(view), digest(view));
  }
  const { verifiedChannel } = load(read('domains/settings/dnc.ts'), { ...sharedImports, '@/utils/sha256': fallback }, browser);
  const valueHash = digest('a@example.com');
  const row = { type: 'email', suppressed: false, valueHash };
  const check = { results: [row], emailCheck: { verified: true, requestId: 'r', workspaceId: 'w', valueHash } };
  assert.equal(await verifiedChannel(check, 'email', ' A@WWW.Example.com ', 'w', 'r'), row);
  assert.equal(await verifiedChannel(check, 'email', 'b@example.com', 'w', 'r'), null);
  const { computeFileSha256Hex } = load(section('views/social/SocialView.vue', 'async function computeFileSha256Hex', '// ── 1.') +
    'export { computeFileSha256Hex }', {}, { ...browser, ...fallback });
  assert.equal(await computeFileSha256Hex(new File([bytes], 'photo.png')), digest(bytes));
});

test('R1-4 definite resume conflict requires fresh version and key. Unknown outcome retains both', async () => {
  const file = 'views/sourcing/SourcingRunConfirmDialog.vue';
  const saved = { key: 'original' }, calls = [];
  const resumable = ref({ canResume: true, taskRunId: 'run', dispatchVersion: 1 });
  let version = 1, failure = { status: 409 };
  const { handleCheckDispatchIntent } = load(section(file, 'async function handleCheckDispatchIntent', '</script>') +
    'export { handleCheckDispatchIntent }', {}, {
    ...id, props: { task: { id: 'task' } }, phase: ref('result_unknown'), intentCheckStatus: ref('idle'),
    slot: ref('s'), pendingRuns: new Map([['s', saved]]), resumable, generation: 1, session: { sessionGeneration: 1 },
    lastCheckedIntent: ref(), toast: { error() {} }, t: key => key, dispatchOutcome: () => 'pending',
    sourcingApi: {
      resumeTaskRun: async (task, run, attempt) => { calls.push({ ...attempt }); throw failure; },
      getTaskDispatchIntent: async () => ({ dispatchState: 'REVIEW', taskRunId: 'run' }),
      getTaskRun: async () => ({ canResume: true, taskRunId: 'run', dispatchVersion: ++version }),
    },
  });
  await handleCheckDispatchIntent(true);
  assert.equal(saved.resume, undefined);
  assert.equal(saved.key, 'original');
  await handleCheckDispatchIntent();
  failure = { status: 409, code: 'RESULT_UNKNOWN' };
  await handleCheckDispatchIntent(true);
  assert.equal(calls[0].expectedVersion, 1);
  assert.equal(calls[1].expectedVersion, 2);
  assert.notEqual(calls[0].operationKey, calls[1].operationKey);
  assert.deepEqual(saved.resume, calls[1]);
  await handleCheckDispatchIntent();
  await handleCheckDispatchIntent(true);
  assert.deepEqual(calls[2], calls[1]);
});

test('R1-2 regular WA locks on RESULT_UNKNOWN, survives switching and remount, and replays only after checking chat', async () => {
  setActivePinia(createPinia());
  const store = session.useSessionStore();
  const file = 'views/inbox/InboxView.vue';
  const source = section(file, 'const composerText =', 'function handleGlobalRefresh()') +
    'export { composerText, pendingAttachments, draftIdempotencyKey, pendingMessage, composerLocked, canSubmitMessage, ' +
    'sendComposer, checkMessageHistory, discardRetryIntent, removePendingAttachment, handleAttachmentFileChange }';
  const calls = [], account = ref('one');
  const { useEntityGuard } = load(read('composables/useEntityGuard.ts'), { '@/stores/session': { useSessionStore: () => store } });
  let check, received, mutation;
  function mount() {
    const scope = effectScope(), selected = ref(null), quoted = ref(null);
    const conversation = computed(() => ({ id: selected.value, channelAccountId: account.value }));
    let unmount;
    const transient = Object.fromEntries(('loadingOlderMessages extractingCommitmentMsgId commitmentDraft commitmentDialogOpen ' +
      'olderMessages nextMessagesCursor selectedMessageIds translationsMap aiSuggestResult aiSuggestIntent aiSuggestLang ' +
      'aiSuggestNeedsLang aiSuggestOpen showNoteComposer noteDraftSummary').split(' ').map(name => [name, ref()]));
    const ui = scope.run(() => load(source, {}, {
      ...id, ...transient, computed, ref, shallowReactive, shallowRef, watch, onUnmounted: f => { unmount = f; },
      useSessionStore: () => store, selectedConversationId: selected, selectedConversation: conversation,
      quotedMessage: quoted, conversationGuard: useEntityGuard(() => selected.value),
      useQuery: () => ({}), queryKeys: keys, queryClient: { invalidateQueries() {} },
      useMutation: opts => {
        mutation = opts;
        return { isPending: ref(false), mutate: value => { received = value; } };
      },
      messagesQuery: { refetch: () => check() }, t: key => key, toast: { error() {} },
      validateAttachmentBatch: () => ({ ok: true }), fileToBase64: async f => Buffer.from(await f.arrayBuffer()).toString('base64'),
      extractChatGuardError: () => null, formatError: () => '', submitChatMessage: (...args) => { calls.push(args); },
    }));
    selected.value = 'A';
    return { ...ui, selected, quoted, dispose() { unmount(); scope.stop(); } };
  }
  const unknown = { code: 'RESULT_UNKNOWN', status: 409 };
  let ui = mount();
  ui.composerText.value = 'original';
  ui.quoted.value = { id: 'q', content: 'source' };
  const attachment = new File(['abc'], 'a.png', { type: 'image/png' });
  ui.pendingAttachments.value = [{ id: 'f', file: attachment, name: attachment.name, size: 3, mimeType: attachment.type }];
  const key = ui.draftIdempotencyKey.value;
  ui.sendComposer();
  const snapshot = received;
  await mutation.mutationFn(snapshot);
  assert(ui.composerLocked.value);
  ui.selected.value = 'B';
  ui.composerText.value = 'other';
  mutation.onError(unknown, snapshot);
  assert.equal(ui.composerText.value, 'other');
  assert(!ui.composerLocked.value);
  ui.selected.value = 'A';
  assert.equal(ui.draftIdempotencyKey.value, key);
  assert(ui.composerLocked.value);
  assert.equal(ui.pendingMessage.value.snapshot, snapshot);
  assert(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.attachments[0]));
  ui.dispose();
  ui = mount();
  assert.equal(ui.composerText.value, 'original');
  assert.equal(ui.draftIdempotencyKey.value, key);
  assert.deepEqual(ui.quoted.value, { id: 'q', content: 'source' });
  ui.removePendingAttachment('f');
  ui.handleAttachmentFileChange({ target: { files: [attachment] } });
  assert.equal(ui.pendingAttachments.value.length, 1);
  assert.equal(ui.pendingAttachments.value[0].file, attachment);
  received = null;
  ui.sendComposer();
  ui.discardRetryIntent();
  assert.equal(received, null);
  assert(ui.composerLocked.value && !ui.canSubmitMessage.value);
  check = () => ({ isError: true });
  await ui.checkMessageHistory();
  assert(!ui.canSubmitMessage.value);
  const late = Promise.withResolvers();
  check = () => late.promise;
  const reading = ui.checkMessageHistory();
  ui.selected.value = 'B';
  ui.selected.value = 'A';
  const history = { data: { conversation: { id: 'A', channelAccountId: 'one' } } };
  late.resolve(history);
  await reading;
  assert(!ui.canSubmitMessage.value);
  check = () => history;
  await ui.checkMessageHistory();
  assert(ui.canSubmitMessage.value);
  account.value = 'changed';
  ui.sendComposer();
  assert.equal(received, null);
  account.value = 'one';
  ui.sendComposer();
  assert.equal(received, snapshot);
  await mutation.mutationFn(received);
  assert.deepEqual(calls, [0, 1].map(() => ['A', { content: 'original', quotedSourceMessageId: 'q',
    attachments: [{ filename: 'a.png', mimeType: 'image/png', dataBase64: 'YWJj' }] }, key]));
  mutation.onError(unknown, received);
  assert(ui.composerLocked.value && !ui.canSubmitMessage.value);
  await ui.checkMessageHistory();
  ui.discardRetryIntent();
  assert(!ui.composerLocked.value);
  assert.equal(ui.composerText.value, '');
  assert.equal(ui.quoted.value, null);
  assert.equal(ui.pendingAttachments.value.length, 0);
  assert.notEqual(ui.draftIdempotencyKey.value, key);

  // A definite rejection retains editable text and releases the rejected key.
  ui.composerText.value = 'correct me';
  ui.sendComposer();
  await mutation.mutationFn(received);
  mutation.onError({ status: 400 }, received);
  assert(!ui.composerLocked.value);
  assert.equal(ui.composerText.value, 'correct me');
  assert.notEqual(ui.draftIdempotencyKey.value, received.key);

  // A late success must also clear the restored snapshot in a newly mounted inbox.
  ui.sendComposer();
  await mutation.mutationFn(received);
  const previousMutation = mutation;
  ui.dispose();
  ui = mount();
  assert(ui.composerLocked.value);
  previousMutation.onSuccess({ commandId: 'queued' }, received);
  assert(!ui.composerLocked.value);
  assert.equal(ui.composerText.value, '');
  assert.notEqual(ui.draftIdempotencyKey.value, received.key);

  ui.composerText.value = 'old session';
  ui.sendComposer();
  await mutation.mutationFn(received);
  mutation.onError(unknown, received);
  ui.dispose();
  store.clearSession();
  ui = mount();
  assert(!ui.composerLocked.value);
  assert.equal(ui.composerText.value, '');
  ui.dispose();
  const html = read(file);
  assert.match(html, /v-model="composerText"\s+:readonly="composerLocked"/);
  assert.match(html, /:disabled="composerLocked"\s+@click="removePendingAttachment/);
  assert.match(html, /:disabled="composerLocked \|\| quoteOpen \|\| pendingAttachments.length/);
});
