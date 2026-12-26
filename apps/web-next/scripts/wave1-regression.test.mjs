import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { createPinia, setActivePinia } from 'pinia';
import { ref, reactive, computed } from 'vue';

const require = createRequire(import.meta.url);
const read = file => readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
// Exercise the production functions in memory, without starting a browser or an HTTP service.
function load(source, imports = {}, locals = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  const resolve = name => imports[name] ?? require(name);
  new Function('exports', 'require', ...Object.keys(locals), outputText)(exports, resolve, ...Object.values(locals));
  return exports;
}
function section(file, start, end) {
  const src = read(file);
  const from = src.indexOf(start);
  const to = src.indexOf(end, from + start.length);
  assert(from >= 0 && to > from);
  return src.slice(from, to);
}
const id = load(read('utils/id.ts'));
const buyer = load(read('domains/customers/lead-eligibility.ts'));
const imports = { '@/utils/id': id, '@/domains/customers/lead-eligibility': buyer };
const mockHttp = fetch => load(read('api/http.ts'), {
  '../realtime/auth-sync': {}, '../router/navigation': { isAuth401ExemptApiPath: () => false },
}, { fetch });
const http = mockHttp(() => { throw new Error('Unexpected request'); });
imports['../http'] = http;
const sourcing = load(read('api/domains/sourcing.ts'), imports);
const inbox = load(read('api/domains/inbox.ts'), imports);
const { useSessionStore } = load(read('stores/session.ts'));

test('P0-01 both evidence levels, legacy, conflicting revisions and sanctions', () => {
  const { canAcceptLead, acceptBody } = buyer;
  const verified = { buyerVerification: { status: 'verified' } };
  assert.equal(canAcceptLead({ status: 'NEW' }), true);
  for (const lead of [{}, { queue: 'pending' }, { status: 'NEW', queue: 'pending' },
    { status: 'NEW', fit: verified }, { status: 'NEW', fit: { buyerRunId: 'r' } },
    { status: 'NEW', sanctions: { status: 'potential_match' } },
    { status: 'NEW', buyerRevision: 'v1', fit: { ...verified, buyerRevision: 'v2' } },
    { status: 'NEW', fit: { ...verified, buyerContactEligible: false, buyerRevision: 'v1' } },
  ]) assert.equal(canAcceptLead(lead), false);
  for (const status of ['pending', 'excluded', 'rejected', 'suppressed', 'sanctions_hold']) {
    for (const field of ['fit', 'fitReasons']) {
      assert.equal(canAcceptLead({ status: 'NEW', buyerRevision: 'v1', [field]: { buyerVerification: { status } } }), false);
    }
    assert.equal(canAcceptLead({ status: status.toUpperCase() }), false);
  }
  for (const lead of [
    { status: 'NEW', fitReasons: verified, buyerRevision: ' v1 ' },
    { status: 'NEW', fit: { ...verified, buyerRevision: ' v1 ' } },
  ]) {
    assert(canAcceptLead(lead));
    assert.deepEqual(acceptBody(lead), { buyerRevision: ' v1 ' });
  }
});

test('P0-02 no implicit passes, suppressions and denied channels', () => {
  const gates = load(read('views/customers/compliance-gates.ts'), imports);
  assert.equal(gates.isSuppressed({ suppressed: false }), false);
  assert.equal(gates.countAttentionGates(gates.buildComplianceGates()), 6);
  const t0CheckResult = { blockedAll: true, consentStatus: 'OPT_OUT',
    channels: { email: { allowed: false } }, channelSuppressions: { email: { suppressed: true } } };
  for (const result of [t0CheckResult, { consentStatus: 'OPT_OUT' },
    { channels: { mailto: { allowed: false } } }, { channelSuppressions: { phone: { suppressed: true } } }]) {
    const rows = gates.buildComplianceGates({ t0CheckResult: result });
    assert.equal(rows.find(g => g.id === 'dncJurisdiction').state, 'block');
    assert(!rows.some(g => g.state === 'pass'));
  }
});

test('P0-02 stale lead check is dropped and company-only never submits', async () => {
  const wait = Promise.withResolvers();
  const calls = [];
  const { useT0Check } = load(read('views/customers/use-t0-check.ts'), {
    'vue-i18n': { useI18n: () => ({ t: v => v }) }, '@/api/http': http,
    '@/api/domains/customers': { customersApi: { checkT0Eligibility(payload) { calls.push(payload); return wait.promise; } } },
    '@/components/ui': { toast: {} }, '@/stores/session': { useSessionStore: () => ({ sessionGeneration: 1 }) },
    './compliance-gates': {}, ...imports,
  });
  const lead = ref('');
  const ui = useT0Check(lead, ref('company'), ref({ status: 'NEW' }), ref('DE'));
  await ui.checkEligibility();
  assert.equal(calls.length, 0);
  lead.value = 'lead-a';
  const check = ui.checkEligibility();
  assert.deepEqual(calls, [{ leadId: 'lead-a', countryCode: 'DE', leadStatus: 'NEW', sanctionsHold: false }]);
  lead.value = 'lead-b';
  wait.resolve({ blockedAll: true });
  await check;
  assert.equal(ui.t0CheckResult.value, null);
});

test('P0-03 start, check and expand share the dispatch state machine', async () => {
  for (const dispatchState of ['DISPATCHING', 'VERIFYING', 'REVIEW', 'future']) {
    assert.equal(sourcing.dispatchOutcome({ dispatchState }), 'pending');
  }
  for (const dispatchState of ['REJECTED', 'ABANDONED', 'ABANDONED_UNVERIFIED', 'LATE_ACCEPTED']) {
    assert.equal(sourcing.dispatchOutcome({ dispatchState }), 'failed');
  }
  assert.equal(sourcing.dispatchOutcome({ dispatchState: 'CONFIRMED' }), 'started');
  assert.equal(sourcing.dispatchOutcome({ runId: 'legacy' }), 'started');
  let url;
  const api = load(read('api/domains/sourcing.ts'), { ...imports, '../http': mockHttp(async path => {
    url = path;
    return Response.json({ data: { pendingIntent: { intentId: 'old' } } });
  }) });
  assert.equal((await api.sourcingApi.getTask('task', 'plan')).pendingIntent.intentId, 'old');
  assert.equal(url, '/api/tasks/task?planId=plan');
});

test('P0-04 switch while encoding cancels submit, switch after submit protects next draft', async () => {
  const file = 'views/inbox/InboxView.vue';
  const src = section(file, 'function sendComposer()', 'function handleComposerKeydown');
  for (const switchEarly of [true, false]) {
    const wait = Promise.withResolvers();
    const selected = ref('A'), conversation = ref({ id: 'A', channelAccountId: 'one' });
    const text = ref('original'), key = ref('original-key'), calls = [];
    let captured, mutation;
    const { sendComposer } = load(src + '\nexport {sendComposer}', {}, {
      pendingMessage: ref(), pendingMessages: new Map(), isUnknownOutcomeError: id.isUnknownOutcomeError,
      composerMounted: true, quoteOpen: ref(false), sessionStore: { sessionGeneration: 1 }, selectedConversationId: selected,
      selectedConversation: conversation, draftIdempotencyKey: key, composerText: text,
      quotedMessage: ref({ id: 'quote' }), pendingAttachments: ref([{ file: {}, name: 'a', mimeType: 'image/png' }]),
      useMutation: options => { mutation = options; return { mutate: value => { captured = value; }, isPending: ref(false) }; },
      validateAttachmentBatch: () => ({ ok: true }), fileToBase64: () => wait.promise,
      submitChatMessage: (...args) => { calls.push(args); return {}; },
      queryClient: { invalidateQueries() {} }, queryKeys: { inbox: { messages: () => [], conversations: () => [] } },
    });
    sendComposer();
    const send = mutation.mutationFn(captured);
    const change = () => { selected.value = 'B'; conversation.value = { id: 'B', channelAccountId: 'two' }; text.value = 'new'; key.value = 'new-key'; };
    if (switchEarly) change();
    wait.resolve('encoded');
    if (switchEarly) {
      await assert.rejects(send, /Composer changed/);
      assert.equal(calls.length, 0);
    } else {
      const result = await send;
      change();
      mutation.onSuccess(result, captured);
      assert.deepEqual(calls, [['A', { content: 'original', attachments: [{ filename: 'a', mimeType: 'image/png', dataBase64: 'encoded' }], quotedSourceMessageId: 'quote' }, 'original-key']]);
    }
    mutation.onError(new Error('lost'), captured);
    assert.equal(text.value, 'new');
    assert.equal(key.value, 'new-key');
  }
});

test('P1-01 interrupted 202, timeout during body, malformed/empty JSON and opt-ins', async () => {
  for (const body of [async () => { throw new Error('lost'); }, async () => '', async () => '{']) {
    const api = mockHttp(async () => ({ ok: true, status: 202, text: body }));
    await assert.rejects(api.httpPost('/test', {}), { code: 'RESULT_UNKNOWN', isNetwork: true, status: 202 });
  }
  const api = mockHttp(async (_, { signal }) => ({ ok: true, status: 202,
    text: () => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))) }));
  await assert.rejects(api.httpPost('/test', {}, { timeoutMs: 10 }), { code: 'RESULT_UNKNOWN', isTimeout: true });
  assert.equal(await mockHttp(async () => new Response(null, { status: 204 })).httpPost('/test'), null);
  assert.equal(await mockHttp(async () => new Response('')).httpPost('/test', {}, { allowEmptyResponse: true }), null);
});

test('P1-03 uncertain 409 is never an editable guard rejection', () => {
  for (const code of ['RESULT_UNKNOWN', 'EXECUTION_UNCERTAIN', 'DISPATCH_UNCERTAIN',
    'COMMENT_DELIVERY_UNCERTAIN', 'OUTCOME_UNKNOWN', 'UPSTREAM_TIMEOUT']) {
    const err = new http.ApiError({ code, status: 409 });
    assert(id.isUnknownOutcomeError(err));
    assert.equal(inbox.extractChatGuardError(err), null);
  }
  for (const status of [0, 408, 429, 503]) assert(id.isUnknownOutcomeError({ status }));
  assert(!id.isUnknownOutcomeError({ status: 409, code: 'VALIDATION_ERROR' }));
});

test('P1-08 secure fallback has RFC v4 version and variant, absence fails explicitly', () => {
  const generator = crypto => load(read('utils/id.ts'), {}, { globalThis: { crypto } }).createUuidV4;
  assert.equal(generator({ getRandomValues: a => a.fill(255) })(), 'ffffffff-ffff-4fff-bfff-ffffffffffff');
  assert.throws(generator(undefined), /Secure random/);
});

test('P0-07 local logout, role change and invalidation fence older account probes', async () => {
  setActivePinia(createPinia());
  const session = useSessionStore();
  const tasks = load(read('stores/bgTasks.ts')).useBgTasksStore();
  const probe = Promise.withResolvers();
  let event, clears = 0;
  const runtime = load(read('realtime/runtime-wiring.ts').replaceAll('import.meta.env.DEV', 'false'), {
    '../api/domains/auth': { fetchSession: () => probe.promise }, '../api/http': http,
    '../api/query-keys': {}, '../i18n': {}, '../router/navigation': {}, '../stores/bgTasks': {},
    './auth-sync': { authSync: { subscribe(fn) { event = fn; return () => {}; } } },
  });
  const handle = runtime.initGainosRuntime({ sessionStore: session, bgTasksStore: tasks,
    router: { currentRoute: ref({ path: '/login', meta: { requiresAuth: false } }), afterEach: () => () => {} },
    queryClient: { clear() { clears++; } }, realtimeStore: { reset() {} }, uiPrefsStore: {} });
  const ctrl = new AbortController();
  session.setSession({ userId: 'a', workspaceId: 'ws', role: 'admin' });
  tasks.registerTask({ id: 'file' }, ctrl);
  session.clearSession();
  assert(ctrl.signal.aborted);
  assert.equal(tasks.tasks.length, 0);
  session.setSession({ userId: 'a', workspaceId: 'ws', role: 'admin' });
  const previous = session.sessionGeneration;
  session.setSession({ ...session.snapshot, role: 'member' });
  assert(session.sessionGeneration > previous);
  event({ type: 'AUTH_ACCOUNT_CHANGED' });
  assert.equal(session.snapshot, null);
  event({ type: 'AUTH_LOGOUT' });
  probe.resolve({ user: { id: 'b' }, workspace: { id: 'ws', role: 'admin' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.snapshot, null);
  assert.equal(clears, session.sessionGeneration);
  handle.dispose();
  for (const file of ['App.vue', 'layouts/WorkbenchShell.vue', 'views/restricted/RestrictedShell.vue']) {
    assert.match(read(file), /<RouterView[^>]+:key="[^"]*sessionGeneration/);
  }
});

test('P1-03 intake and quote survive reopening without crossing session generations', async () => {
  setActivePinia(createPinia());
  const sessionStore = useSessionStore();
  const file = 'views/purchases/PurchasesView.vue';
  const source = section(file, 'const generation = sessionStore.sessionGeneration;', 'const DECIMAL_RE') +
    section(file, 'const pendingCreateIntakeSourceId =', 'let createActiveSlot:') +
    '\nexport {locker, pendingCreateIntakeSourceId, pendingCreateExternalId, pendingCreate, submitPurchase}';
  const calls = [];
  const reopen = () => load(source, {}, { ...id, sessionStore, ref, reactive, computed, purchaseMode: ref('active'),
    actPurchase: async cmd => { calls.push(cmd); throw { status: 409, code: 'RESULT_UNKNOWN' }; } });
  const ui = reopen();
  ui.pendingCreateIntakeSourceId.value = 'source';
  ui.pendingCreateExternalId.value = 'external';
  const key = ui.locker.acquire('create-open:intake');
  await assert.rejects(ui.submitPurchase({ kind: 'open', sourceId: 'source' }, key));
  const next = reopen();
  assert(next.pendingCreate.value);
  assert.equal(next.pendingCreateIntakeSourceId.value, 'source');
  assert.equal(next.pendingCreateExternalId.value, 'external');
  assert.equal(next.locker.acquire('create-open:intake'), key);
  await assert.rejects(next.submitPurchase({ kind: 'open', sourceId: 'other' }, key));
  assert.deepEqual(calls[0], calls[1]);
  const send = section('views/purchases/PurchaseQuoteDrawer.vue', 'async function sendQuote(', 'const createQuoteMutation');
  const quotes = [];
  const drawer = () => load(send + '\nexport {sendQuote}', {}, {
    locker: sessionStore.sessionResource('quote-keys', id.createIdempotencyLocker),
    pendingQuotes: sessionStore.sessionResource('quote-payloads', () => new Map()),
    createPurchaseQuoteVersion: async (payload, key) => { quotes.push([payload, key]); throw { status: 503 }; },
  });
  await assert.rejects(drawer().sendQuote({ projectId: 'p' }));
  await assert.rejects(drawer().sendQuote(sessionStore.sessionResource('quote-payloads').get('p')));
  assert.deepEqual(quotes[0], quotes[1]);
  sessionStore.clearSession();
  assert(!reopen().pendingCreate.value);
  assert.notEqual(reopen().locker.acquire('create-open:intake'), key);
});

test('LinkedIn media limits and outbound comment header', async () => {
  let headers;
  const api = load(read('api/domains/social.ts'), { '@/domains/social/publish-guards': load(read('domains/social/publish-guards.ts')), '../http': mockHttp(async (_, options) => {
    headers = options.headers;
    return Response.json({ data: {} });
  }) });
  const photo = { kind: 'image', mimeType: 'image/png', byteLength: 5_000_000 };
  const video = { kind: 'video', mimeType: 'video/mp4' };
  assert(api.linkedInMediaAllowed(Array(4).fill(photo)));
  assert(api.linkedInMediaAllowed([video]));
  assert(!api.linkedInMediaAllowed([photo, video]));
  assert(!api.linkedInMediaAllowed(Array(5).fill(photo)));
  assert(!api.linkedInMediaAllowed([{ ...photo, byteLength: 5_000_001 }]));
  assert(!api.linkedInMediaAllowed([{ ...photo, mimeType: 'image/webp' }]));
  await api.createSocialPostComment('task', { message: 'example' }, 'stable-key');
  assert.equal(headers['Idempotency-Key'], 'stable-key');
});

test('P0-01 accepted request carries the displayed revision and blocked requests never hit HTTP', async () => {
  const calls = [];
  const api = load(read('api/domains/sourcing.ts'), { ...imports, '../http': mockHttp(async (_, options) => {
    calls.push(JSON.parse(options.body));
    return Response.json({ data: { accepted: true } });
  }) }).sourcingApi;
  const leadSnapshot = { status: 'NEW', fit: { buyerRevision: 'revision-23', buyerVerification: { status: 'verified' } } };
  await api.acceptLead('lead', {}, { idempotencyKey: 'accept-key', leadSnapshot });
  leadSnapshot.fit.buyerVerification.status = 'pending';
  await assert.rejects(api.acceptLead('lead', {}, { idempotencyKey: 'accept-key', leadSnapshot }));
  assert.deepEqual(calls, [{ buyerRevision: 'revision-23' }]);
});

test('P1-01 receipt-dependent writes reject structurally incomplete success', async () => {
  const api = mockHttp(async () => Response.json({ data: {} }, { status: 202 }));
  await assert.rejects(api.httpPost('/test', {}, { requiredReceiptId: 'commandId' }),
    { code: 'RESULT_UNKNOWN', isNetwork: true });
});

test('P0-03 server pending intent and locally interrupted run survive dialog disposal', async () => {
  const { watch, nextTick } = require('vue');
  const file = 'views/sourcing/SourcingRunConfirmDialog.vue';
  const src = section(file, 'const selectedPlanId =', 'const planOptions =') +
    '\nexport {phase, runIdempotencyKey, selectedPlanId, pendingRuns}';
  setActivePinia(createPinia());
  function mount(task) {
    const open = ref(false);
    const state = load(src, {}, { open, props: { task }, ref, watch, computed, useSessionStore,
      plans: ref([]), ...id, sourcingApi: { getTask: async () => task } });
    open.value = true;
    return state;
  }
  const task = { id: 'a', selectedPlanId: 'plan' };
  const first = mount({ ...task, pendingIntent: { planId: 'plan', intentId: 'original' } });
  await nextTick();
  assert.equal(first.phase.value, 'result_unknown');
  first.pendingRuns.set('a:plan', { key: 'locally-held' });
  const next = mount(task);
  await nextTick();
  assert.equal(next.phase.value, 'result_unknown');
  assert.equal(next.runIdempotencyKey.value, 'locally-held');
});

test('P0-06 comment retry requires a successful refresh and reuses the exact intent', async () => {
  const { watch, shallowRef, shallowReactive } = require('vue');
  const file = 'views/social/SocialCommentsDrawer.vue';
  const src = section(file, 'interface CommentIntent', 'async function handleCommentAction') +
    '\nexport {submitComment, verifyComments}';
  setActivePinia(createPinia());
  const attempts = [];
  let mutation;
  function mount() {
    return load(src, {}, { ref, computed, watch, shallowRef, shallowReactive, ...id,
      open: ref(true), taskId: ref('post'), useSessionStore, commentInput: ref('original'),
      replyTarget: ref(null), commentsQuery: { refetch: async () => ({ isError: false }) },
      t: k => k, toast: { error() {} },
      useMutation: options => { mutation = options; return { mutate: intent => attempts.push(intent), isPending: ref(false) }; },
    });
  }
  mount().submitComment();
  mutation.onError({ status: 409, code: 'COMMENT_DELIVERY_UNCERTAIN' }, attempts[0]);
  const next = mount();
  next.submitComment();
  assert.equal(attempts.length, 1);
  await next.verifyComments();
  next.submitComment();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
});
