import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeEach, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compileFunction } from 'node:vm';

import ts from 'typescript';

const web = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const vue = web('vue');
const pinia = web('pinia');
const { compileScript, parse } = web('vue/compiler-sfc');
const { createRenderer, h, reactive } = vue;
const batchId = '10000000-0000-0000-0000-000000000001';
const task = (id, overrides = {}) => ({
  taskId: id, provider: 'instagram', batchId, channelAccountId: 'account', resourceVersion: 1,
  status: 'succeeded', actorId: 'member', createdAt: '2026-04-01T00:00:00Z', ...overrides,
});
const analytics = (id, provider = 'instagram') => ({
  taskId: id, provider, accountId: 'account', accountStatus: 'connected', accountCapabilities: [],
  upstreamPostId: 'post', sync: { status: 'ok' }, platformMetrics: {}, history: [],
});
const comment = (id, overrides = {}) => ({
  id, taskId: 'a', provider: 'instagram', replyCount: 0, parentCommentId: null,
  commentedAt: new Date().toISOString(), bodyText: id, ...overrides,
});
const page = (items = [], nextCursor = null) => ({ items, nextCursor });
const batch = (tasks, version = 1) => ({
  batchId, tasks, resourceVersion: version, status: 'succeeded', summary: { total: tasks.length },
});

// Run the actual Vue setup and watchers. Only transport, routing, and presentation dependencies are replaced.
function compile(filename) {
  const source = readFileSync(new URL('../../apps/web/src/views/channels/' + filename, import.meta.url), 'utf8');
  const script = filename.endsWith('.vue')
    ? compileScript(parse(source, { filename }).descriptor, { id: filename }).content
    : source;
  const { outputText } = ts.transpileModule(script, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const run = compileFunction(outputText, ['require', 'exports', 'window'], { filename });
  return modules => {
    const exports = {};
    run(name => modules[name] ?? {}, exports, modules.window);
    return exports;
  };
}
const attemptId = compile('../../utils/attempt-id.ts')({});
const drawerModule = compile('post-engagement-drawer.vue');
const historyModule = compile('use-publish-history.ts');

const queueStore = compile('../../stores/social-publish-queue.ts')({ vue, pinia });
const trayModule = compile('../../components/gainos/social-publish-tray.vue');
const pageModule = compile('publishing-history.vue');
const settingsModule = compile('../settings/channels.vue');
let store;
beforeEach(() => {
  store = pinia.createPinia();
  queueStore.useSocialPublishQueueStore(store).setSessionScope(JSON.stringify(['space', 'member']));
});

function mount(t, component, props) {
  let bindings;
  const subject = {
    ...component,
    setup(input, context) {
      bindings = component.setup(input, context);
      return () => null;
    },
  };
  const app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ render: () => h(subject, { ...props }) });
  app.use(store);
  app.mount({});
  t.after(() => app.unmount());
  return bindings;
}

function modules(api) {
  return {
    vue,
    '#/stores/social-publish-queue': queueStore,
    '#/api/channels': {
      channelsApi: api,
      channelError: error => error.message,
      channelErrorCode: error => error.code,
      isAbortError: error => error.name === 'AbortError',
    },
    '#/locales': { $t: key => key },
    '#/utils/attempt-id': attemptId,
    '@vben/preferences': { preferences: { app: { locale: 'en-US' } } },
    './publish-shared': { summarizePlatformOptions: () => [] },
  };
}

async function drawer(t, api, provider = 'instagram') {
  const props = reactive({
    open: true, isAdmin: true, refreshSignal: 0, task: task('a', { provider }), accountName: 'account',
  });
  const component = drawerModule(modules({
    postAnalytics: async id => analytics(id, provider), postComments: async () => page(),
    ...api,
  })).default;
  const state = mount(t, component, props);
  await setImmediate();
  return { state, props };
}

function history(t, api, query = {}, identity = vue.ref('member')) {
  const { usePublishHistory } = historyModule({
    ...modules(api),
    'vue-router': { useRoute: () => ({ query }), useRouter: () => ({}) },
  });
  return mount(t, { setup: () => usePublishHistory(identity) }, {});
}

test('switching posts clears the comment draft and a delayed write cannot erase a different draft or inject a comment', async t => {
  const pending = Promise.withResolvers();
  const { state, props } = await drawer(t, { createComment: () => pending.promise });
  state.newCommentText.value = 'for A';
  const sending = state.handleCreateComment();
  props.task = task('b');
  await setImmediate();
  const draft = state.newCommentText.value;
  state.newCommentText.value = 'for B';
  pending.resolve({ comment: comment('old') });
  await sending;
  assert.equal(draft, '');
  assert.equal(state.newCommentText.value, 'for B');
  assert.deepEqual(state.comments.value, []);
});

test('close and reopen the same post while refreshing does not apply the previous session snapshot', async t => {
  const pending = Promise.withResolvers();
  const { state, props } = await drawer(t, { refreshPostAnalytics: () => pending.promise });
  const refreshing = state.handleRefresh();
  props.open = false;
  await setImmediate();
  props.open = true;
  await setImmediate();
  pending.resolve({ ...analytics('a'), accountStatus: 'disconnected' });
  await refreshing;
  assert.equal(state.analytics.value.accountStatus, 'connected');
  assert.equal(state.refreshing.value, false);
});

test('X cursor results belong only to their original list and cannot override another tab', async t => {
  const pending = Promise.withResolvers();
  const { state } = await drawer(t, {
    xEngagements: async (_, kind) => ({ kind, data: [{ name: kind }], nextCursor: 'next', hasMore: true }),
    syncXEngagements: () => pending.promise,
  }, 'x');
  const loading = state.handleLoadMoreXEngagements();
  await state.loadXEngagementsCache('quote_posts');
  pending.resolve({ kind: 'liking_users', data: [{ name: 'wrong' }] });
  await loading;
  assert.equal(state.xEngagements.value.kind, 'quote_posts');
  assert.equal(state.loadingMoreXEngagements.value, false);
});

test('refresh signals update cached comments even for X with no upstream synchronization', async t => {
  let reads = 0;
  let upstream = 0;
  const { state, props } = await drawer(t, {
    postComments: async () => page([comment(String(++reads), { provider: 'x' })]),
    xEngagements: async (_, kind) => ({ kind, data: [] }),
    syncCommentReplies: async () => { upstream++; return page(); },
    refreshPostAnalytics: async () => { upstream++; return analytics('a', 'x'); },
  }, 'x');
  props.refreshSignal++;
  await setImmediate();
  assert.equal(state.comments.value[0].id, '2');
  assert.equal(upstream, 0);
});

test('turning hidden replies off drops cached hidden replies and also filters a sync response', async t => {
  const parent = comment('parent', { replyCount: 2 });
  const visible = comment('visible', { parentCommentId: parent.id });
  const hidden = comment('hidden', { parentCommentId: parent.id, isHidden: true });
  const { state } = await drawer(t, {
    postComments: async (_, query) => query.parentCommentId
      ? page(query.includeHidden ? [hidden, visible] : [visible])
      : page([parent]),
    syncCommentReplies: async () => page([hidden, visible]),
  });
  await state.toggleReplies(parent);
  assert.equal(state.repliesByParent.value.parent.length, 2);
  state.includeHidden.value = false;
  await setImmediate();
  assert.ok(!state.repliesByParent.value.parent?.some(item => item.isHidden));
  await state.handleSyncReplies(parent);
  assert.deepEqual(state.repliesByParent.value.parent.map(item => item.id), ['visible']);
});

test('an older comment read cannot remove a just-posted comment', async t => {
  const pending = Promise.withResolvers();
  const own = comment('own');
  let reads = 0;
  const { state } = await drawer(t, {
    postComments: async () => ++reads === 2 ? pending.promise : page([], 'more'),
    createComment: async () => ({ comment: own }),
  });
  const reading = state.loadComments(true, true);
  state.newCommentText.value = 'hello';
  await state.handleCreateComment();
  pending.resolve(page([], 'more'));
  await reading;
  assert.deepEqual(state.comments.value.map(item => item.id), ['own']);
});

test('a newer deletion in the list survives stale batch reads even if its batch version did not change', async t => {
  const original = task('a');
  const deleted = task('a', { deletedAt: '2026-01-01', deleteState: 'deleted', resourceVersion: 2 });
  const state = history(t, {
    batch: async () => batch([original]), history: async () => page([deleted]),
  }, { batchId });
  state.statusFilter.value = 'deleted';
  await state.load();
  await state.loadBatch();
  assert.equal(state.batch.value.tasks[0].deleteState, 'deleted');
});

test('the presence request is abandoned when the filter changes and cannot block the new page', async t => {
  const pending = Promise.withResolvers();
  const signals = [];
  const state = history(t, {
    history: async () => page([task('a')]),
    checkPublishPresence: (_, { signal }) => { signals.push(signal); return pending.promise; },
  });
  const old = state.refreshPresence();
  await setImmediate();
  state.providerFilter.value = 'facebook';
  state.resetAndLoad();
  await setImmediate();
  assert.equal(signals[0].aborted, true);
  assert.equal(state.checkingPresence.value, false);
  pending.resolve({ checked: 1, removed: 1, unknown: 0 });
  assert.equal(await old, null);
});

test('local calendar days use the same time zone as the displayed submission date', async t => {
  let query;
  const state = history(t, { history: async input => { query = input; return page(); } });
  state.fromDate.value = state.toDate.value = '2026-03-08';
  await state.load();
  assert.equal(query.from, new Date('2026-03-08T00:00:00').toISOString());
  assert.equal(query.to, new Date('2026-03-08T23:59:59.999').toISOString());
});

test('same-body retry reuses the idempotency key and a new comment gets a distinct key', async t => {
  const keys = [];
  const { state } = await drawer(t, {
    createComment: async (_, payload, key) => {
      keys.push(key);
      if (keys.length === 1) throw new Error('response lost');
      return { comment: comment('saved-' + keys.length, { bodyText: payload.message }) };
    },
  });
  state.newCommentText.value = 'example';
  await state.handleCreateComment();
  assert.equal(state.newCommentText.value, 'example');
  await state.handleCreateComment();
  assert.equal(state.newCommentText.value, '');
  state.newCommentText.value = 'example';
  await state.handleCreateComment();
  assert.equal(keys.length, 3);
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
});

test('read-only, disconnected and unprivileged paths do not issue operations', async t => {
  const calls = [];
  const parent = comment('parent');
  const { state, props } = await drawer(t, {
    postComments: async () => page([parent]),
    createComment: async () => { calls.push('comment'); return { comment: comment('created') }; },
    sendPrivateReply: async () => { calls.push('private'); return { privateRepliedAt: '2026-01-01' }; },
    actOnComment: async () => { calls.push('hide'); return { comment: parent }; },
    deleteComment: async () => { calls.push('delete'); return { deleted: true }; },
    updateCommentSettings: async () => { calls.push('settings'); return { commentsEnabled: false }; },
    refreshPostAnalytics: async () => { calls.push('refresh'); return analytics('a'); },
    syncCommentReplies: async () => { calls.push('sync'); return page(); },
  });
  props.isAdmin = false;
  await setImmediate();
  await state.handleDeleteComment(parent);
  await state.handleToggleCommentsEnabled(false);
  await state.handleCommentAction(parent, 'hide');
  state.analytics.value = { ...analytics('a'), accountStatus: 'disconnected' };
  state.newCommentText.value = 'blocked';
  await state.handleCreateComment();
  state.analytics.value = analytics('a');
  state.openPrivateReply(parent);
  state.privateReplyMessage.value = 'blocked';
  props.task = task('a', { deleteState: 'deleting' });
  await setImmediate();
  assert.equal(state.privateReplyTarget.value, null);
  await state.submitPrivateReply();
  await state.handleRefresh();
  props.task = task('a', { deleteState: 'deleted_missing', deletedAt: '2026-03-02' });
  await setImmediate();
  state.replyText.value = 'blocked';
  await state.handleSendReply(parent);
  await state.handleSyncReplies(parent);
  await state.handleRefresh();
  assert.deepEqual(calls, []);
  assert.equal(state.comments.value[0].id, 'parent');
});

test('a private reply is scoped to its comment and cannot be sent twice', async t => {
  const parent = comment('parent');
  const pending = Promise.withResolvers();
  const recipients = [];
  const { state } = await drawer(t, {
    postComments: async () => page([parent]),
    sendPrivateReply: (_, recipient) => { recipients.push(recipient); return pending.promise; },
  });
  state.openPrivateReply(parent);
  state.privateReplyMessage.value = 'example';
  const sending = state.submitPrivateReply();
  state.openPrivateReply(comment('other'));
  await state.submitPrivateReply();
  assert.equal(state.privateReplyTarget.value.id, 'parent');
  pending.resolve({ privateRepliedAt: new Date().toISOString() });
  await sending;
  assert.equal(state.canPrivateReply(state.comments.value[0]), false);
  assert.equal(state.canPrivateReply(comment('self', { isOwnComment: true })), false);
  assert.equal(state.canPrivateReply(comment('expired', { commentedAt: new Date(0).toISOString() })), false);
  assert.deepEqual(recipients, ['parent']);
});

test('nested replies use their own cursor, deduplicate overlapping rows and update the parent after deletion', async t => {
  const parent = comment('parent', { replyCount: 2 });
  const reply = comment('reply', { parentCommentId: parent.id });
  const more = comment('more', { parentCommentId: parent.id });
  const { state } = await drawer(t, {
    postComments: async (_, query) => {
      if (!query.parentCommentId) return page([parent]);
      if (query.cursor) {
        assert.equal(query.cursor, 'reply');
        return page([reply, more]);
      }
      return page([reply], 'reply');
    },
    deleteComment: async () => ({ deleted: true }),
  });
  await state.toggleReplies(parent);
  assert.equal(state.replyCursors.value.parent, 'reply');
  await state.loadReplies(parent, 'more');
  assert.equal(state.replyCursors.value.parent, null);
  assert.deepEqual(state.repliesByParent.value.parent.map(item => item.id), ['reply', 'more']);
  await state.handleDeleteComment(more);
  assert.equal(state.comments.value[0].replyCount, 1);
  assert.deepEqual(state.repliesByParent.value.parent.map(item => item.id), ['reply']);
});

test('a cached refresh preserves all visible comment pages and never calls reply synchronization', async t => {
  const all = Array.from({ length: 61 }, (_, index) => comment(String(index), { replyCount: index === 0 ? 1 : 0 }));
  const cursors = [];
  let sync = 0;
  const { state, props } = await drawer(t, {
    postComments: async (_, { cursor, limit, parentCommentId }) => {
      if (parentCommentId) return page();
      cursors.push(cursor);
      const start = cursor ? Number(cursor) + 1 : 0;
      const chunk = all.slice(start, start + limit);
      return page(chunk, start + limit < all.length ? chunk.at(-1).id : null);
    },
    syncCommentReplies: async () => { sync++; return page(); },
  });
  await state.loadComments(false);
  await state.loadComments(false);
  assert.equal(state.comments.value.length, 60);
  state.expandedReplies.value['0'] = true;
  props.refreshSignal++;
  await setImmediate();
  assert.equal(state.comments.value.length, 60);
  assert.equal(new Set(state.comments.value.map(item => item.id)).size, state.comments.value.length);
  assert.deepEqual(cursors, [null, '19', '39', null, '49']);
  assert.equal(sync, 0);
});

test('invalid comment cursors fall back to a new first page and clear loading indicators', async t => {
  let reads = 0;
  const { state } = await drawer(t, {
    postComments: async (_, { cursor }) => {
      if (cursor) throw Object.assign(new Error('expired'), { code: 'COMMENT_CURSOR_INVALID' });
      reads++;
      return page([comment('row-' + reads)], reads === 1 ? 'stale' : null);
    },
  });
  await state.loadComments(false);
  assert.equal(state.comments.value[0].id, 'row-2');
  assert.equal(state.loadingMoreComments.value, false);
  assert.equal(state.commentsNextCursor.value, null);
});

test('history filters restart pagination and an out-of-order page cannot replace the latest counts', async t => {
  const pending = Promise.withResolvers();
  let oldSignal;
  let presenceCalls = 0;
  const state = history(t, {
    checkPublishPresence: async () => { presenceCalls++; return { checked: 0, removed: 0, unknown: 0 }; },
    history: async (query, { signal }) => {
      if (query.cursor) { oldSignal = signal; return pending.promise; }
      if (query.provider === 'linkedin') return { ...page([task('new')]), counts: { all: 1 } };
      return { ...page([task('first')], 'next'), counts: { all: 2 } };
    },
  });
  await state.load();
  state.move(1);
  state.providerFilter.value = 'linkedin';
  state.resetAndLoad();
  pending.resolve({ ...page([task('old')], 'next'), counts: { all: 100 } });
  await setImmediate();
  assert.equal(oldSignal.aborted, true);
  assert.equal(state.page.value, 1);
  assert.equal(state.rows.value[0].taskId, 'new');
  assert.equal(state.counts.value.all, 1);
  assert.equal(state.nextCursor.value, null);
  await state.refreshPresence();
  assert.equal(presenceCalls, 0);
  assert.equal(state.rows.value[0].taskId, 'new');
});

test('a missing last result backs up one page while keeping server counts and active filters', async t => {
  let deleted = false;
  const state = history(t, {
    history: async query => {
      assert.equal(query.mine, true);
      assert.equal(query.groupBy, 'batch');
      const items = query.cursor ? deleted ? [] : [task('last')] : [task('first')];
      return { ...page(items, query.cursor || deleted ? null : 'cursor'), counts: { all: deleted ? 1 : 2 } };
    },
    deletePost: async id => {
      deleted = true;
      return task(id, { resourceVersion: 2, deleteState: 'deleted', deletedAt: '2026-03-02' });
    },
  });
  state.mine.value = true;
  await state.load();
  state.move(1);
  await setImmediate();
  assert.equal(state.page.value, 2);
  await state.deletePost('last');
  assert.equal(state.page.value, 1);
  assert.equal(state.rows.value[0].taskId, 'first');
  assert.equal(state.counts.value.all, 1);
  assert.equal(state.nextCursor.value, null);
});

test('a task action is single-flight and an error remains visible after refreshing batch details', async t => {
  const pending = Promise.withResolvers();
  const target = task('a', { status: 'result_unknown' });
  let calls = 0;
  const state = history(t, {
    batch: async () => batch([target]),
    reconcile: () => { calls++; return pending.promise; },
  }, { batchId });
  const action = state.reconcile('a');
  assert.equal(await state.reconcile('a'), null);
  pending.reject(new Error('still unknown'));
  assert.equal(await action, null);
  assert.equal(calls, 1);
  assert.equal(state.detailError.value, 'still unknown');
  assert.equal(state.batchError.value, '');
  assert.equal(state.actingOn.value, null);
});

test('switching identity drops previous rows, batch details and in-flight writes even if an ID is reused', async t => {
  const identity = vue.ref('first');
  const pending = Promise.withResolvers();
  const state = history(t, {
    history: async () => page([task('a', { actorId: identity.value })]),
    batch: async () => batch([task('a')]),
    withdraw: () => pending.promise,
  }, { batchId }, identity);
  await state.load();
  const withdrawing = state.withdraw('a');
  identity.value = 'second';
  assert.equal(state.batch.value, null);
  assert.deepEqual(state.rows.value, []);
  await state.load();
  pending.resolve(task('a', { status: 'cancelled', resourceVersion: 9 }));
  assert.equal(await withdrawing, null);
  assert.equal(state.rows.value[0].status, 'succeeded');
  assert.equal(state.rows.value[0].actorId, 'second');
});

test('task, metrics and batch version advance independently despite out-of-order responses', async t => {
  let read = 0;
  const state = history(t, {
    history: async () => ++read === 1
      ? page([task('a', { resourceVersion: 3, batchStatus: 'running', batchVersion: 2,
        metricsSummary: { asOf: '2026-01-08T12:00:00Z', viewsCount: 8 }, matchesFilter: false })])
      : page([task('a', { resourceVersion: 2, status: 'queued', batchStatus: 'succeeded', batchVersion: 3,
        metricsSummary: { asOf: '2026-01-08T11:00:00Z', viewsCount: 5 }, matchesFilter: true })]),
  });
  await state.load();
  await state.load();
  const [row] = state.rows.value;
  assert.equal(row.status, 'succeeded');
  assert.equal(row.batchStatus, 'succeeded');
  assert.equal(row.metricsSummary.viewsCount, 8);
  assert.equal(row.matchesFilter, true);
});

test('the second of several same-version events during a read causes one trailing cache read', async t => {
  const pending = Promise.withResolvers();
  let reads = 0;
  const state = history(t, {
    history: async () => page([task('a')]),
    task: async () => ++reads === 1 ? pending.promise : task('a', { metricsSummary: { asOf: '2026-04-04', commentsCount: 5 } }),
  });
  await state.load();
  const event = { resourceType: 'publish_task', resourceId: 'a', version: 1 };
  const original = state.change(event);
  await state.change(event);
  await state.change(event);
  pending.resolve(task('a', { metricsSummary: { asOf: '2026-04-03', commentsCount: 2 } }));
  await original;
  assert.equal(reads, 2);
  assert.equal(state.rows.value[0].metricsSummary.commentsCount, 5);
});

test('X pagination continues during ordinary cache TTL but stops on a refused budget reservation', async t => {
  let attempts = 0;
  const cached = { kind: 'liking_users', data: [], fromCache: true, nextCursor: 'next', nextSyncAllowedAt: new Date(Date.now() + 60000).toISOString() };
  const { state } = await drawer(t, {
    xEngagements: async () => cached,
    syncXEngagements: async (_, kind, cursor) => {
      attempts++;
      assert.equal(kind, cached.kind);
      assert.equal(cursor, cached.nextCursor);
      return cached;
    },
  }, 'x');
  await state.handleLoadMoreXEngagements();
  await state.loadXEngagementsCache('liking_users');
  await state.handleLoadMoreXEngagements();
  assert.equal(attempts, 1);
  assert.ok(state.xBudgetUntil.value > Date.now());
});

test('initial read errors recover on cache refresh and do not mask an unrelated action error', async t => {
  let available = false;
  const { state, props } = await drawer(t, {
    postAnalytics: async () => { if (!available) throw new Error('analytics stale'); return analytics('a'); },
    postComments: async () => { if (!available) throw new Error('comments stale'); return page(); },
  });
  assert.equal(state.analyticsReadError.value, 'analytics stale');
  assert.equal(state.commentsReadError.value, 'comments stale');
  state.commentsError.value = 'could not send';
  available = true;
  props.refreshSignal++;
  await setImmediate();
  assert.equal(state.analyticsReadError.value, '');
  assert.equal(state.commentsReadError.value, '');
  assert.equal(state.commentsError.value, 'could not send');
});

test('an inconsistent response cannot be reported as the selected task deletion', async t => {
  const state = history(t, {
    deletePost: async () => task('other', { deleteState: 'deleted', deletedAt: '2026-01-01' }),
    history: async () => page([task('a')]),
  });
  await state.load();
  assert.equal(await state.deletePost('a'), null);
  assert.ok(state.detailError.value);
  assert.equal(state.rows.value[0].taskId, 'a');
  assert.equal(state.rows.value[0].deleteState, undefined);
});

test('a delayed list cannot undo a newer task event with an equal metrics timestamp', async t => {
  const delayed = Promise.withResolvers();
  const row = count => task('a', { metricsSummary: { asOf: '2026-12-01T00:00:00Z', commentsCount: count } });
  let reads = 0;
  const state = history(t, {
    history: async () => ++reads === 1 ? page([row(1)]) : delayed.promise,
    task: async () => row(2),
  });
  await state.load();
  const old = state.load();
  await state.change({ resourceType: 'publish_task', resourceId: 'a', version: 1 });
  assert.equal(state.rows.value[0].metricsSummary.commentsCount, 2);
  delayed.resolve(page([row(1)]));
  await old;
  assert.equal(state.rows.value[0].metricsSummary.commentsCount, 2);
});

test('events during a slow reply load request exactly one trailing local read', async t => {
  const delayed = Promise.withResolvers();
  const parent = comment('parent', { replyCount: 1 });
  const reply = id => comment(id, { parentCommentId: 'parent' });
  let replies = 0;
  const { state, props } = await drawer(t, {
    postComments: async (_, { parentCommentId }) => !parentCommentId ? page([parent])
      : ++replies === 1 ? delayed.promise : page([reply('new')]),
  });
  const expanding = state.toggleReplies(parent);
  props.refreshSignal++;
  await setImmediate();
  props.refreshSignal++;
  await setImmediate();
  delayed.resolve(page([reply('old')]));
  await expanding;
  await setImmediate();
  assert.equal(replies, 2);
  assert.equal(state.repliesByParent.value.parent[0].id, 'new');
});

test('closing the drawer preserves an unconfirmed comment key only for the same task and payload', async t => {
  const keys = [];
  const { state, props } = await drawer(t, {
    createComment: async (_id, _payload, key) => { keys.push(key); throw new Error('no response'); },
  });
  const submit = async () => {
    state.newCommentText.value = 'same';
    await state.handleCreateComment();
  };
  await submit();
  props.open = false;
  await setImmediate();
  props.open = true;
  await setImmediate();
  await submit();
  props.task = task('b');
  await setImmediate();
  await submit();
  props.task = task('a');
  await setImmediate();
  await submit();
  assert.equal(keys.length, 4);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
  assert.equal(keys[0], keys[3]);
});

test('an unconfirmed deletion permits metrics verification while blocking public and private writes', async t => {
  const { state, props } = await drawer(t, {});
  props.task = task('a', { deleteState: 'delete_failed', deleteErrorCode: 'DELETE_RESULT_UNKNOWN' });
  await setImmediate();
  assert.equal(state.readOnly.value, false);
  assert.equal(state.canInteract.value, false);
  props.task = task('a', { resourceVersion: 2 });
  await setImmediate();
  assert.equal(state.canInteract.value, true);
});

test('failure to allocate an operation key does not lock the drawer or erase the draft', async t => {
  let calls = 0;
  const { state } = await drawer(t, { createComment: async () => { calls++; } });
  t.mock.method(attemptId, 'newAttemptId', () => { throw new Error('device unavailable'); });
  state.newCommentText.value = 'keep this';
  await state.handleCreateComment();
  assert.equal(state.writing.value, false);
  assert.equal(state.newCommentText.value, 'keep this');
  assert.equal(state.commentsError.value, 'gainosChannels.errors.reloadAndRetry');
  assert.equal(calls, 0);
});

test('formal platform post ID is required before showing comment actions and is learned on refresh', async t => {
  let postId = null;
  let writes = 0;
  const { state, props } = await drawer(t, {
    postAnalytics: async id => ({ ...analytics(id), upstreamPostId: postId }),
    createComment: async () => { writes++; return { comment: comment('c') }; },
  });
  state.newCommentText.value = 'keep';
  assert.equal(state.canInteract.value, false);
  await state.handleCreateComment();
  assert.equal(writes, 0);
  assert.equal(state.newCommentText.value, 'keep');
  postId = '123';
  props.refreshSignal++;
  await setImmediate();
  assert.equal(state.canInteract.value, true);
  await state.handleCreateComment();
  assert.equal(writes, 1);
});

// The first tab's user store deliberately stays unchanged throughout the storage events.
function sessionFixture(t, api = {}, navigate = async () => {}) {
  const queue = queueStore.useSocialPublishQueueStore(store);
  const userInfo = { userId: 'member', workspaceId: 'space', roles: ['admin'] };
  const route = reactive({ query: {} });
  const confirms = [];
  const redirects = [];
  const window = Object.assign(new EventTarget(), { location: { assign: href => redirects.push(href) } });
  const deps = modules({ accounts: async () => [], history: async () => page(), ...api });
  let userId = userInfo.userId;
  deps['#/api/channels'].authorizationPath = value => value.url;
  Object.assign(deps, {
    window,
    '@vben/stores': { useUserStore: () => ({ userInfo }) },
    '@vueuse/core': { useMediaQuery: () => vue.ref(false) },
    '#/stores/upload-queue': { useUploadQueueStore: () => ({ items: [] }) },
    '#/api/core/auth': {
      AUTH_SESSION_CHANGING_KEY: 'changing', AUTH_SESSION_SETTLED_KEY: 'settled',
      readChannelSession: async () => ({ userId, workspaceId: 'space', role: 'admin' }),
    },
    '#/feedback': { feedback: {
      confirm: options => { confirms.push(options); return { destroy() {} }; }, message: { success() {}, error() {}, warning() {}, info() {} },
    } },
    'vue-router': {
      useRoute: () => route,
      useRouter: () => ({ replace: async ({ query }) => { route.query = query; await navigate(); } }),
    },
    '#/composables/use-workspace-access': { useWorkspaceAccess: () => ({
      isAdmin: vue.ref(true), loaded: vue.ref(true), ensureLoaded: async () => {},
    }) },
    '#/composables/use-channel-capabilities': { useChannelCapabilities: () => ({
      identity: vue.ref('member'), capabilities: vue.ref({}), maxTargetsOf: () => 1,
      publishing: vue.ref(true), refresh: async () => ({}),
    }) },
    '#/composables/use-channel-refresh': { useChannelRefresh() {}, channelEventBus: { onVisibilityReturn() {} } },
    './publish-shared': { publishProviderFilter: value => value ?? '', platformLabel: value => value },
  });
  deps['./use-publish-history'] = historyModule(deps);
  mount(t, trayModule(deps).default, {});
  function dispatch(key) {
    window.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: 'attempt' }));
  }
  return {
    confirms, queue, redirects, route,
    mountPage: source => mount(t, source(deps).default, {}),
    changing() { dispatch('changing'); assert.equal(queue.sessionChecking, true); },
    async settle(id) {
      userId = id;
      dispatch('settled');
      await setImmediate();
      assert.equal(queue.sessionInvalidated, id !== userInfo.userId);
    },
  };
}

test('verification freezes the open drawer and preserves both drafts and the uncertain send key for the same user', async t => {
  const fixture = sessionFixture(t);
  const calls = [];
  const keys = [];
  const parent = comment('parent');
  const { state, props } = await drawer(t, {
    postComments: async () => { calls.push('read'); return page([parent]); },
    createComment: async (_, __, key) => { keys.push(key); throw new Error('lost'); },
    sendPrivateReply: async () => calls.push('private'),
    deleteComment: async () => calls.push('delete'),
    refreshPostAnalytics: async () => calls.push('refresh'),
  });
  state.newCommentText.value = 'unsent';
  await state.handleCreateComment();
  state.openPrivateReply(parent);
  state.privateReplyMessage.value = 'private';
  fixture.changing();
  props.refreshSignal++;
  await state.handleCreateComment();
  await state.submitPrivateReply();
  await state.handleDeleteComment(parent);
  await state.handleRefresh();
  await setImmediate();
  assert.deepEqual(calls, ['read']);
  assert.equal(keys.length, 1);
  assert.equal(state.canComment.value, false);
  await fixture.settle('member');
  assert.equal(state.newCommentText.value, 'unsent');
  assert.equal(state.privateReplyMessage.value, 'private');
  assert.equal(state.privateReplyTarget.value.id, parent.id);
  await state.handleCreateComment();
  assert.deepEqual(keys, [keys[0], keys[0]]);
  fixture.changing();
  await fixture.settle('other');
  await state.handleCreateComment();
  assert.equal(state.canComment.value, false);
  assert.equal(state.newCommentText.value, '');
  assert.equal(state.privateReplyMessage.value, '');
  assert.equal(state.privateReplyTarget.value, null);
  assert.deepEqual(state.comments.value, []);
  assert.equal(keys.length, 2);
});

test('old history confirmations and an open engagement drawer cannot act after a same-space member switch', async t => {
  const calls = [];
  const queued = task('q', { status: 'queued' });
  const posted = task('a', { provider: 'facebook' });
  const fixture = sessionFixture(t, {
    withdraw: async () => { calls.push('withdraw'); return queued; },
    deletePost: async () => { calls.push('delete'); return posted; },
    history: async () => page([queued, posted]),
    checkPublishPresence: async () => calls.push('check'),
  });
  const state = fixture.mountPage(pageModule);
  await state.history.load();
  state.askWithdraw(queued);
  state.openDrawer(posted);
  state.openDeleteModal(posted);
  fixture.changing();
  await fixture.confirms[0].onOk();
  await state.confirmRemoteDelete();
  await state.refreshManually();
  await fixture.settle('other');
  await fixture.confirms[0].onOk();
  await state.history.load();
  assert.deepEqual(calls, []);
  assert.deepEqual(state.rows.value, []);
  assert.equal(state.engagementOpen.value, false);
  assert.equal(state.deleteTarget.value, null);
});

test('authorization pending router navigation cannot redirect, cancel or restart under another login', async t => {
  const navigation = Promise.withResolvers();
  const calls = [];
  const fixture = sessionFixture(t, {
    start: async () => ({ id: batchId, provider: 'facebook', status: 'authorization_required', url: '/auth' }),
    cancelAttempt: async () => calls.push('cancel'),
    accounts: async () => { calls.push('read'); return []; },
  }, () => navigation.promise);
  const state = fixture.mountPage(settingsModule);
  await setImmediate();
  const start = state.startOAuthRedirect('facebook');
  await setImmediate();
  assert.equal(fixture.route.query.attemptId, batchId);
  fixture.changing();
  navigation.resolve();
  await start;
  state.continueAuthorizationRedirect();
  await state.closeConnectModal(true);
  await fixture.settle('other');
  await state.refresh();
  assert.deepEqual(fixture.redirects, []);
  assert.deepEqual(calls, ['read']);
  assert.equal(state.connection.value, null);
  assert.equal(state.connectModalOpen.value, false);
  assert.equal(fixture.route.query.attemptId, undefined);
});

test('verification stops a bulk unbind between accounts, and old dialogs cannot resume it after invalidation', async t => {
  const pending = Promise.withResolvers();
  const calls = [];
  const accounts = ['one', 'two'].map(id => ({ id, resourceVersion: 1, provider: 'facebook' }));
  const fixture = sessionFixture(t, {
    accounts: async () => accounts,
    unbind: async id => { calls.push(id); return pending.promise; },
  });
  const state = fixture.mountPage(settingsModule);
  await setImmediate();
  state.enterBulkMode();
  state.toggleSelectAllFiltered(true);
  state.bulkAskOpen.value = true;
  state.confirmBulkUnbind();
  fixture.changing();
  pending.resolve({});
  await setImmediate();
  state.ask.value = { action: 'unbind', account: accounts[1] };
  state.confirmAction();
  await fixture.settle('other');
  assert.deepEqual(calls, ['one']);
  assert.deepEqual(state.accounts.value, []);
  assert.equal(state.ask.value, null);
  assert.equal(state.bulkAskOpen.value, false);
});

test('an interrupted selection preserves destinations and the request key when the same member returns', async t => {
  const pending = Promise.withResolvers();
  const calls = [];
  const attempt = { id: batchId, snapshotVersion: 2, provider: 'facebook',
    status: 'destination_selection_required', destinations: [{ id: 'page', availability: 'available' }] };
  const fixture = sessionFixture(t, {
    attempt: async () => attempt,
    select: async (_, __, ___, key) => { calls.push(key); return pending.promise; },
  });
  const state = fixture.mountPage(settingsModule);
  await setImmediate();
  fixture.route.query = { attemptId: batchId };
  await setImmediate();
  state.picked.value = ['page'];
  const selecting = state.select();
  fixture.changing();
  pending.reject(new Error('lost'));
  await selecting;
  await state.select();
  assert.equal(calls.length, 1);
  await fixture.settle('member');
  assert.deepEqual(state.picked.value, ['page']);
  await state.select();
  assert.deepEqual(calls, [calls[0], calls[0]]);
});

test('a late authorization response cannot navigate after the original member resumes', async t => {
  const pending = Promise.withResolvers();
  const keys = [];
  const fixture = sessionFixture(t, {
    start: async (_, key) => { keys.push(key); return pending.promise; },
  });
  const state = fixture.mountPage(settingsModule);
  await setImmediate();
  const start = state.startOAuthRedirect('facebook');
  fixture.changing();
  await fixture.settle('member');
  pending.resolve({ id: batchId, provider: 'facebook', status: 'authorization_required', url: '/auth' });
  await start;
  assert.deepEqual(fixture.redirects, []);
  assert.equal(fixture.route.query.attemptId, undefined);
  await state.startOAuthRedirect('facebook');
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.deepEqual(fixture.redirects, ['/auth']);
});

test('a send whose response fails during the login check keeps its original key on resume', async t => {
  const pending = Promise.withResolvers();
  const fixture = sessionFixture(t);
  const keys = [];
  const { state } = await drawer(t, {
    createComment: async (_, __, key) => {
      keys.push(key);
      if (keys.length === 1) return pending.promise;
      return { comment: comment('saved') };
    },
  });
  state.newCommentText.value = 'keep this';
  const sending = state.handleCreateComment();
  fixture.changing();
  pending.reject(Object.assign(new Error('session check'), { code: 'UNAUTHORIZED' }));
  await sending;
  await fixture.settle('member');
  assert.equal(state.newCommentText.value, 'keep this');
  await state.handleCreateComment();
  assert.deepEqual(keys, [keys[0], keys[0]]);
});
