import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';

const webRequire = createRequire(new URL('../package.json', import.meta.url));
const serverRequire = createRequire(new URL('../../server/package.json', import.meta.url));
process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
const { require: loadTs } = serverRequire('tsx/cjs/api');
const load = path => loadTs(`../src/${path}.ts`, import.meta.url);

const { previewCompanyInput, isCompanyConfirmed, canConfirmCompany } = load('views/catalog/onboarding-contract');
const { canSaveRule, ruleKindLabels, ruleOperatorLabels } = load('views/sourcing/qualification-rules');
const { ApiError } = load('api/http');
const { catalogApi } = load('api/domains/catalog');
const domain = load('api/domains/sourcing');
const { sourcingApi } = domain;
const { continuationTargets } = load('views/sourcing/continuation');
const { deliverySummary } = load('views/sourcing/run-results');

function loadDialog(overrides) {
  const filename = 'SourcingRunConfirmDialog.vue';
  const source = readFileSync(new URL(`../src/views/sourcing/${filename}`, import.meta.url), 'utf8');
  const { compileScript, compileTemplate, parse } = webRequire('vue/compiler-sfc');
  const { descriptor, errors } = parse(source, { filename });
  assert.deepEqual(errors, []);
  const script = compileScript(descriptor, { id: filename });
  const result = compileTemplate({
    source: descriptor.template.content, filename, id: filename, compilerOptions: { bindingMetadata: script.bindings },
  });
  assert.deepEqual(result.errors, []);

  const ts = webRequire('typescript');
  const transpile = content => ts.transpileModule(content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const vue = webRequire('vue');
  const modules = {
    vue: { ...vue, useModel: vue.toRef },
    'vue-i18n': { useI18n: () => ({ t: key => key, te: () => false }) },
    '@/api/domains/vertical-packs': load('api/domains/vertical-packs'),
    '@/api/domains/sourcing': domain,
    '@/api/http': load('api/http'),
    '@/api/query-keys': load('api/query-keys'),
    '@/router/navigation': load('router/navigation'),
    '@/utils/id': load('utils/id'),
    './confirmation': load('views/sourcing/confirmation'),
    './scope': load('views/sourcing/scope'),
    './presentation': load('views/sourcing/presentation'),
    '../../../../../packages/shared/src/discovery-delivery': loadTs('../../../packages/shared/src/discovery-delivery.ts', import.meta.url),
    ...overrides,
  };
  const resolve = name => modules[name] ?? {};
  const exports = {};
  compileFunction(transpile(script.content), ['require', 'exports'], { filename })(resolve, exports);
  compileFunction(transpile(result.code), ['require', 'exports'], { filename })(resolve, exports);
  return { setup: exports.default.setup, render: exports.render };
}

test('Day-0 preview posts assigned ISO-2 codes even when localized market names are present', async t => {
  const input = previewCompanyInput({
    name: 'Factory',
    products: [{ name: 'Valve' }],
    markets: [
      { code: 'DE', name: 'Germany' },
      { code: ' gb ', name: '英国' },
      { code: 'de', name: '德国' },
      { code: 'ZZ', name: 'France' },
      { code: 'France', name: 'FR' },
      { name: 'United States' },
      { code: 49, name: 'Germany' },
    ],
  }, { name: '', website: '' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, request) => {
    calls.push({ path, body: JSON.parse(request.body) });
    return Response.json({ data: { id: randomUUID(), status: 'ACTIVE' } });
  });
  const confirmed = await catalogApi.completeOnboardingCompany(input);
  assert.deepEqual(calls, [{ path: '/api/onboarding/company',
    body: { name: 'Factory', products: ['Valve'], targetMarkets: ['DE', 'GB'] } }]);
  assert.equal(confirmed.status, 'ACTIVE');
});

test('Day-0 preview without identified products omits the optional list', () => {
  for (const products of [[], [{ name: '  ' }]]) {
    const body = previewCompanyInput({ name: 'Studio', products, markets: [{ code: 'GB', name: 'United Kingdom' }] },
      { name: '', website: '' });
    assert.equal(Object.hasOwn(body, 'products'), false);
    assert.deepEqual(body.targetMarkets, ['GB']);
  }
});

test('Legacy ICP null lists do not prevent the rule editor from rendering', async t => {
  const profile = { id: randomUUID(), targetMarkets: ['GB'], exclusions: null, painPoints: null,
    triggerSignals: null, valueProps: null, rules: [] };
  t.mock.method(globalThis, 'fetch', async path =>
    Response.json({ data: path === '/api/icps' ? [profile] : profile }));
  const [listed] = await sourcingApi.listBuyerProfiles();
  for (const row of [listed, await sourcingApi.getBuyerProfile(profile.id)]) {
    assert.deepEqual(row.targetMarkets, ['GB']);
    for (const key of ['exclusions', 'painPoints', 'triggerSignals', 'valueProps']) assert.deepEqual(row[key], []);
  }
});

test('ACTIVE shows the confirmed state while only REVIEW offers company confirmation', () => {
  assert.equal(isCompanyConfirmed('ACTIVE'), true);
  assert.equal(canConfirmCompany('REVIEW'), true);
  for (const status of ['DRAFT', 'ENRICHING', 'ACTIVE', 'CONFIRMED', undefined]) {
    assert.equal(canConfirmCompany(status), false);
  }
  for (const status of ['DRAFT', 'REVIEW', 'CONFIRMED', undefined]) {
    assert.equal(isCompanyConfirmed(status), false);
  }
});

test('ICP rule options and save guard follow qualification kind and operator enums', async t => {
  assert.deepEqual(Object.keys(ruleKindLabels), ['MUST_HAVE', 'NICE_TO_HAVE', 'EXCLUSION']);
  assert.deepEqual(Object.keys(ruleOperatorLabels).sort(),
    ['contains', 'eq', 'gte', 'in', 'lte', 'matches', 'neq', 'not_contains', 'not_in']);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, request) => {
    calls.push({ path, method: request.method, body: JSON.parse(request.body) });
    return Response.json({ data: { id: randomUUID() } });
  });
  const icpId = randomUUID();
  for (const kind of Object.keys(ruleKindLabels)) {
    const rule = { kind, field: 'industry', operator: 'eq', value: 'Industrial valves', weight: 1 };
    assert.equal(canSaveRule(kind, rule.operator, rule.field, rule.value, rule.weight), true);
    await sourcingApi.createBuyerProfileRule(icpId, rule);
    assert.deepEqual(calls.at(-1), { path: `/api/icps/${icpId}/rules`, method: 'POST', body: rule });
  }
  for (const [kind, op] of [['include', 'eq'], ['EXCLUSION', 'equals'], ['toString', 'eq'], ['MUST_HAVE', 'constructor']]) {
    assert.equal(canSaveRule(kind, op, 'industry', 'Industrial valves', 1), false);
  }
  assert.equal(canSaveRule('NICE_TO_HAVE', 'eq', 'industry', 'Industrial valves', -1), false);
});

function dialogFixture({ status = 'DRAFT', currentConfirmation } = {}) {
  const vue = webRequire('vue');
  const planId = randomUUID();
  const nextPlanId = randomUUID();
  const icpId = randomUUID();
  const companyId = randomUUID();
  const task = { id: randomUUID(), status: 'active', icpId, selectedPlanId: planId };
  const props = vue.reactive({ open: false, task, icpId });
  const plans = vue.ref([{ id: planId, icpId, status }]);
  const summary = {
    sellerCompanyId: companyId, confirmedProducts: ['Valve'], markets: ['DE'], sources: ['web'],
    buyerRoleLimit: null, queryCount: 1, ruleCount: 0, exclusionCount: 0,
  };
  const preview = vue.ref({
    planId, planVersion: 1, status, canConfirm: true, canExecute: true,
    seenScopeDigest: 'a'.repeat(64), summary, currentConfirmation,
  });
  const previewError = vue.ref(null);
  const state = [plans, preview];
  const calls = { confirmations: [], starts: [], generations: [] };
  const effects = vue.effectScope();
  const stub = () => null;
  const { setup, render } = loadDialog({
    '@lucide/vue': Object.fromEntries(
      ['AlertTriangle', 'Check', 'CheckCircle2', 'Loader2', 'Play', 'RefreshCw', 'SearchCheck', 'ShieldCheck', 'Sparkles']
        .map(icon => [icon, stub]),
    ),
    'reka-ui': { CheckboxIndicator: stub, CheckboxRoot: stub },
    './VerticalPackSelector.vue': { default: stub },
    '@tanstack/vue-query': {
      useQuery: () => {
        const data = state.shift();
        return { data, isFetching: vue.ref(false), isPending: vue.ref(false),
          isError: vue.computed(() => data === preview && !!previewError.value), error: previewError };
      },
      useQueryClient: () => ({
        setQueryData: (_key, update) => { plans.value = update(plans.value); },
        invalidateQueries: async () => {},
      }),
    },
    '@/stores/session': { useSessionStore: () => ({ companyId, sessionGeneration: 1, sessionResource: (_, init) => init() }) },
    '@/stores/bgTasks': { useBgTasksStore: () => ({ registerTask() {}, updateTask() {} }) },
    '@/composables/useWriteIntent': { useWriteIntent: () => (_slot, payload, write) => write(payload, randomUUID()) },
    '@/components/ui': {
      toast: { success() {}, error: assert.fail },
      UiDialog: (_, { slots }) => slots.default?.(), UiBadge: stub, UiButton: stub, UiSelect: stub,
    },
    '@/api/domains/sourcing': { ...domain, sourcingApi: {
      getTask: async () => task,
      createQueryPlan: async id => {
        calls.generations.push(id);
        return { id: nextPlanId, icpId, status: 'DRAFT' };
      },
      confirmQueryPlanScope: async (_, input) => {
        calls.confirmations.push(input);
        return { ...input, planId, confirmationId: randomUUID(), summary };
      },
      startTaskRun: async (_, input) => {
        calls.starts.push(input);
        return { taskRunId: randomUUID(), runId: randomUUID(), status: 'RUNNING' };
      },
    } },
  });
  const dialog = effects.run(() => vue.proxyRefs(setup(props, { emit() {}, expose() {} })));
  return { vue, dialog, render, props, plans, preview, previewError, calls, icpId, nextPlanId, effects };
}

function textContent(node) {
  if (Array.isArray(node)) return node.map(textContent).join(' ');
  if (node && typeof node === 'object') return textContent(node.children);
  return typeof node === 'string' ? node : '';
}

function byHook(node, hook) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = byHook(child, hook);
      if (found) return found;
    }
  } else if (node && typeof node === 'object') {
    if (node.props?.['data-gs'] === hook) return node;
    return byHook(typeof node.children?.default === 'function' ? node.children.default() : node.children, hook);
  }
}

test('historical plans retain generation and show the actual preview 409 codes and details', async t => {
  const fixture = dialogFixture({ status: 'EXECUTED' });
  const { vue, props, dialog, previewError, calls, icpId, nextPlanId, render, effects } = fixture;
  t.after(() => effects.stop());
  props.open = true;
  await vue.nextTick();
  const details = { status: 'EXECUTED', planVersion: 1, currentConfirmation: { state: 'STALE', invalidationReason: 'PLAN_SCOPE_CHANGED' } };
  // Exercise the same HTTP client as the preview query, including envelope extraction.
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { code: 'PLAN_SCOPE_CHANGED', message: 'Scope changed', details } }, { status: 409 }));
  try {
    await sourcingApi.previewQueryPlanConfirmation(dialog.selectedPlanId);
    assert.fail('Expected conflict');
  } catch (error) {
    assert.ok(error instanceof ApiError);
    previewError.value = error;
  }
  const tree = render({}, [], props, dialog);
  const code = byHook(tree, 'sourcing-run-preview-error-code');
  assert.equal(textContent(code), 'PLAN_SCOPE_CHANGED');
  const displayedDetails = byHook(tree, 'sourcing-run-preview-error-details');
  assert.deepEqual(JSON.parse(textContent(displayedDetails)), details);
  const generate = byHook(tree, 'sourcing-generate-new-plan-btn');
  assert.ok(generate && !generate.props.disabled);
  assert.equal(dialog.canSubmitLaunch, false);
  await generate.props.onClick();
  assert.deepEqual(calls.confirmations, []);
  assert.deepEqual(calls.generations, [icpId]);
  assert.equal(dialog.selectedPlanId, nextPlanId);
});

test('plan confirmation chooses the engine action by status and reuses valid receipts', async t => {
  const confirmationId = randomUUID();
  for (const [status, currentConfirmation, action, target] of [
    ['DRAFT', { state: 'NONE' }, 'confirm', 3],
    ['READY', { state: 'NONE' }, 'reconfirm', 5],
    ['READY', { state: 'LEGACY_V1' }, 'reconfirm', 10],
    ['EXECUTED', { state: 'STALE' }, 'reconfirm', 20],
    ['EXECUTED', { state: 'VALID', confirmationId, summary: {} }, null, 50],
    ['EXPIRED', { state: 'NONE' }, null, 100],
  ]) {
    const { dialog, props, vue, calls, effects } = dialogFixture({ status, currentConfirmation });
    t.after(() => effects.stop());
    props.open = true;
    await vue.nextTick();
    assert.equal(dialog.deliveryTarget, 20);
    dialog.deliveryTarget = target;
    dialog.scopeConfirmedChecked = true;
    assert.equal(dialog.canSubmitLaunch, status !== 'EXPIRED');
    await dialog.executeConfirmAndStart();
    assert.deepEqual(calls.confirmations.map(input => input.action), action ? [action] : []);
    if (status === 'EXPIRED') {
      assert.equal(calls.starts.length, 0);
    } else {
      assert.deepEqual(calls.starts.map(({ deliveryTarget, deliveryMode }) => [deliveryTarget, deliveryMode]),
        [[target, 'SMALL_BATCH_PILOT']]);
      if (!action) assert.equal(calls.starts[0].confirmationId, confirmationId);
    }
  }
});

test('new targets serialize while invalid tiers and historical 1000 cannot be posted from a fresh intent', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_path, request) => {
    calls.push(JSON.parse(request.body));
    return Response.json({ data: { taskRunId: randomUUID() } });
  });
  const ids = { idempotencyKey: randomUUID(), planId: randomUUID() };
  const taskId = randomUUID();
  const expected = [3, 5, 10, 20, 50, 100, 200, 500, 'all'];
  assert.deepEqual(domain.DISCOVERY_DELIVERY_TARGETS, expected);
  for (const deliveryTarget of expected) {
    await sourcingApi.startTaskRun(taskId, { ...ids, deliveryTarget });
  }
  for (const deliveryTarget of [0, -1, 7, 999, 1000, '3']) {
    assert.throws(() => sourcingApi.startTaskRun(taskId, { ...ids, deliveryTarget }), { code: 'VALIDATION_ERROR' });
  }
  assert.deepEqual(calls.map(body => body.deliveryTarget), expected);
  await sourcingApi.startTaskRun(taskId, { ...ids, deliveryTarget: 5, deliveryMode: 'SMALL_BATCH_PILOT', mandateVersion: 2 });
  assert.deepEqual(calls.at(-1), {
    planId: ids.planId, attemptId: ids.idempotencyKey,
    deliveryTarget: 5, deliveryMode: 'SMALL_BATCH_PILOT', mandateVersion: 2,
  });
});

test('result presentation accepts the historical lock and validates new targets', () => {
  for (const target of [3, 5, 10, 20, 50, 1000]) {
    assert.equal(deliverySummary({
      deliveryTarget: target, streamingDelivery: {
        version: 'streaming-delivery/v1', deliveryTarget: target,
        lockedAt: '2027-01-01T00:00:00Z', lockedCount: 3, resumedCount: 2,
      },
    }).added, 1);
  }
  assert.equal(deliverySummary({
    deliveryTarget: 7, streamingDelivery: {
      version: 'streaming-delivery/v1', deliveryTarget: 7,
      lockedAt: '2027-01-01T00:00:00Z', lockedCount: 3, resumedCount: 2,
    },
  }).locked, null);
  assert.deepEqual(continuationTargets('PARTIAL', 1000), ['all']);
  assert.deepEqual(continuationTargets('DONE', 5), [10, 20, 50, 100, 200, 500, 'all']);
  assert.deepEqual(continuationTargets('PARTIAL', 7), []);
});
