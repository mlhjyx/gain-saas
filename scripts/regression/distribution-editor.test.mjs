import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compileFunction } from 'node:vm';

import ts from 'typescript';

const web = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const vue = web('vue');
const pinia = web('pinia');
const { compileScript, parse } = web('vue/compiler-sfc');

// Execute production setup functions with real Vue watchers and Pinia state, using in-memory API receipts.
function compile(path) {
  const source = readFileSync(new URL('../../apps/web/src/' + path, import.meta.url), 'utf8');
  const code = path.endsWith('.vue')
    ? compileScript(parse(source, { filename: path }).descriptor, { id: path }).content
    : source;
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const run = compileFunction(outputText, ['require', 'exports', 'window', 'document'], { filename: path });
  return (modules, document) => {
    const result = {};
    run(name => modules[name] ?? {}, result, {
      addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout,
    }, document);
    return result;
  };
}

const attemptId = compile('utils/attempt-id.ts')({});
const queueModule = compile('stores/social-publish-queue.ts');
const reviewedModule = compile('api/reviewed-drafts.ts');
const sharedModule = compile('views/channels/publish-shared.ts');
const editorModule = compile('views/channels/publishing.vue');
const draftsModule = compile('views/channels/publishing-drafts.vue');

const apiError = (status, code) => Object.assign(new Error(code), { response: { status, data: { error: { code } } } });
const account = (id, provider = 'facebook') => ({
  id, provider, displayName: id, connectionStatus: 'connected', healthStatus: 'available', resourceVersion: 1,
});
const draft = (draftId, commonText = draftId, resourceVersion = 1) => ({
  draftId, commonText, resourceVersion, createdBy: 'writer', providers: ['facebook'], assets: [],
  editorState: { targetAccountIds: ['target'], targetAccountSnapshots: {}, mediaOverrideProviders: [] },
});
const job = (id, file) => ({
  idempotencyKey: id, commonText: 'copy ' + id, previewText: id,
  platforms: [{
    accountIds: ['target'], provider: 'facebook', media: file ? [{ file, kind: 'video' }] : [],
    options: { targetCountries: ['UK'] },
  }],
});

function fixture(api) {
  const user = vue.reactive({ userInfo: { userId: 'writer', workspaceId: 'first', roles: ['member'] } });
  const identity = vue.computed(() => user.userInfo ? JSON.stringify(user.userInfo) : '');
  const route = vue.reactive({ path: '/publishing', query: {} });
  const confirms = [];
  const messages = [];
  const videoElements = [];
  const document = {
    createElement() {
      const element = { duration: 10, videoHeight: 400, videoWidth: 400, removeAttribute() {}, load() {} };
      videoElements.push(element);
      return element;
    },
  };
  const channelsApi = {
    accounts: async () => [account('target')],
    publish: async () => ({ batchId: 'batch' }),
    declareAsset: async file => ({ id: file.name, status: 'pending_upload' }),
    uploadAsset: async id => ({ id, status: 'verified' }),
    getAsset: async id => ({ id, status: 'verified' }),
    ...api,
  };
  const modules = {
    vue, pinia,
    '@vben/stores': { useUserStore: () => user },
    '@vben/preferences': { preferences: { app: { locale: 'en-US' } } },
    '#/locales': { $t: key => key },
    '#/utils/attempt-id': attemptId,
    '#/api/channels': {
      channelsApi, channelError: error => error.message,
      channelErrorCode: error => error.response?.data?.error?.code,
      isAbortError: error => error.name === 'AbortError',
      normalizeDraftSearchQuery: text => text.trim(),
    },
    '#/feedback': { feedback: {
      confirm: options => confirms.push(options),
      message: { success: msg => messages.push(msg), warning: msg => messages.push(msg) },
    } },
    'vue-router': {
      useRoute: () => route, useRouter: () => ({ replace: ({ query }) => { route.query = query; } }),
      onBeforeRouteLeave() {},
    },
    '#/composables/use-channel-capabilities': { useChannelCapabilities: () => ({
      identity, capabilities: vue.ref({}), draftsAvailable: vue.ref(true), publishing: vue.ref(true),
      providers: vue.ref([
        { provider: 'facebook', contentTypes: ['text', 'video'], limits: { maxImages: 1 } },
        { provider: 'tiktok', contentTypes: ['video'], limits: {} },
      ]),
      maxTargetsOf: () => 1, refresh: async () => ({}),
    }) },
    '#/composables/use-workspace-access': {
      useWorkspaceAccess: () => ({ isAdmin: vue.ref(false), ensureLoaded: async () => {} }),
    },
    '#/composables/use-channel-refresh': { useChannelRefresh() {} },
  };
  const store = pinia.createPinia();
  const queues = queueModule(modules);
  const queue = queues.useSocialPublishQueueStore(store);
  queue.setSessionScope(identity.value);
  modules['#/stores/social-publish-queue'] = queues;
  modules['#/api/reviewed-drafts'] = reviewedModule(modules);
  modules['./publish-shared'] = sharedModule(modules);

  function mount(t, source = editorModule) {
    let state;
    let stageReviewed;
    const component = source(modules, document).default;
    const app = vue.createRenderer({
      createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {},
    }).createApp({
      setup(props, context) {
        stageReviewed = modules['#/api/reviewed-drafts'].useReviewedDrafts().stageDraft;
        state = component.setup(props, context);
        return () => null;
      },
    });
    app.use(store);
    app.mount({});
    let mounted = true;
    const unmount = () => {
      if (mounted) app.unmount();
      mounted = false;
    };
    t.after(unmount);
    return { state, unmount, stageReviewed };
  }
  return { channelsApi, confirms, messages, mount, queue, route, user, videoElements };
}

test('drafts and background posts read at most one whole file, then publish one asset per shared file', async () => {
  const gate = Promise.withResolvers();
  const calls = [];
  const reads = [];
  const { queue } = fixture({
    publish: async (...args) => { calls.push(args); return { batchId: 'accepted' }; },
  });
  const file = name => {
    const media = new File(['sample'], name, { type: 'video/mp4' });
    media.arrayBuffer = async () => {
      reads.push(name);
      if (name === 'one') await gate.promise;
      return new Uint8Array([1]).buffer;
    };
    return media;
  };
  const first = job('a', file('one'));
  first.platforms.push({ ...first.platforms[0], provider: 'linkedin', accountIds: ['other'] });
  queue.enqueue(first);
  queue.enqueue(job('b', file('two')));
  const draftUpload = queue.uploadMediaOnce(new WeakMap(), { file: file('three'), kind: 'video' }, new AbortController().signal);
  await setImmediate();
  assert.deepEqual(reads, ['one']);
  first.platforms[0].options.targetCountries.push('US');
  gate.resolve();
  assert.equal(await draftUpload, 'three');
  await setImmediate();
  assert.deepEqual(reads, ['one', 'two', 'three']);
  assert.equal(calls.length, 2);
  const sent = calls.find(args => args[4] === 'a');
  assert.deepEqual(sent[2], { facebook: ['one'], linkedin: ['one'] });
  assert.deepEqual(sent[3].facebook.targetCountries, ['UK']);
  assert.equal(queue.acceptedCount, 2);
});

test('a queue scope change cancels both an active read and a waiting upload before declaration', async () => {
  const gate = Promise.withResolvers();
  const started = [];
  const { queue } = fixture({ declareAsset: async () => { started.push('declaration'); } });
  const file = new File(['sample'], 'upload');
  file.arrayBuffer = () => { started.push('read'); return gate.promise; };
  queue.enqueue(job('old', file));
  queue.enqueue(job('waiting', file));
  await setImmediate();
  queue.setSessionScope('new');
  gate.resolve(new ArrayBuffer(1));
  await setImmediate();
  assert.deepEqual(started, ['read']);
  assert.deepEqual(queue.jobs, []);
  queue.invalidateSession();
  assert.throws(() => queue.enqueue(job('stale')), /SESSION_CHANGED/);
  queue.setSessionScope('confirmed');
  queue.enqueue(job('fresh'));
  await setImmediate();
  assert.equal(queue.acceptedCount, 1);
});

test('an ambiguous receipt keeps the original key even after a conflict and cannot be restored as a new post', async () => {
  const calls = [];
  const { queue } = fixture({
    publish: async (...args) => {
      calls.push(args);
      if (calls.length === 1) throw new Error('lost response');
      if (calls.length === 2) throw apiError(409, 'IDEMPOTENCY_CONFLICT');
      return { batchId: 'accepted-on-first-request' };
    },
  });
  const post = job('key');
  queue.enqueue(post);
  queue.enqueue(post);
  await setImmediate();
  assert.equal(queue.jobs[0].receiptUnknown, true);
  assert.equal(queue.requestRecovery('key'), null);
  queue.retry('key');
  queue.retry('key');
  await setImmediate();
  assert.equal(queue.jobs[0].receiptUnknown, true);
  assert.equal(queue.needsUnloadGuard, true);
  queue.retry('key');
  await setImmediate();
  assert.deepEqual(calls.map(args => args[4]), ['key', 'key', 'key']);
  assert.deepEqual(calls[2], calls[0]);
  assert.equal(queue.jobs[0].batchId, 'accepted-on-first-request');
  assert.equal(queue.needsUnloadGuard, false);
});

test('an upload retry reads the previous result before reusing or replacing its declaration', async () => {
  for (const status of ['verified', 'rejected', 'pending_upload', 'uploaded', 'unavailable']) {
    let declarations = 0;
    const puts = [];
    const { queue } = fixture({
      declareAsset: async () => ({ id: String(++declarations) }),
      getAsset: async id => {
        if (status === 'unavailable') throw apiError(503, 'CHANNEL_STORAGE_UNAVAILABLE');
        return { id, status };
      },
      uploadAsset: async id => {
        puts.push(id);
        if (puts.length === 1) throw new Error('upload interrupted');
        return { id, status: 'verified' };
      },
    });
    const media = { file: new File(['content'], 'draft.jpg'), kind: 'image' };
    const cache = new WeakMap();
    const signal = new AbortController().signal;
    await assert.rejects(queue.uploadMediaOnce(cache, media, signal), /interrupted/);
    const retry = queue.uploadMediaOnce(cache, media, signal);
    if (status === 'uploaded' || status === 'unavailable') {
      await assert.rejects(retry);
    } else {
      assert.equal(await retry, status === 'rejected' ? '2' : '1');
    }
    assert.deepEqual(puts, status === 'rejected' ? ['1', '2'] : status === 'pending_upload' ? ['1', '1'] : ['1']);
    assert.equal(declarations, status === 'rejected' ? 2 : 1);
  }
});

test('removing a video while metadata is pending cannot restore deleted shared or platform media', async t => {
  const { mount, videoElements } = fixture({});
  const { state } = mount(t);
  await state.refresh();
  const file = new File(['sample'], 'video.mp4', { type: 'video/mp4' });
  const reading = state.handleSharedFiles([file]);
  state.removeSharedMediaAt(0);
  videoElements[0].onloadedmetadata();
  await reading;
  assert.deepEqual(state.sharedMedia.value, []);
  assert.equal(state.sharedProbing.value, false);
  state.selectForm('facebook', 'facebook_video');
  const panel = state.panels.value[0];
  const platformReading = state.chooseVideo(panel, panel.currentForm, file);
  state.removePlatformMedia('facebook', 0);
  videoElements[1].onloadedmetadata();
  await platformReading;
  assert.deepEqual(state.mediaOverrides.value.facebook, []);
  assert.equal(state.probing.value.facebook, false);
});

test('oversized shared video is rejected before metadata or hash reads, retaining the previous attachment', async t => {
  const { mount, videoElements } = fixture({});
  const { state } = mount(t);
  await state.refresh();
  await state.handleSharedFiles([new File(['image'], 'image.jpg', { type: 'image/jpeg' })]);
  await state.handleSharedFiles([{ type: 'video/mp4', size: 100_000_001 }]);
  assert.equal(state.sharedMedia.value[0]?.fileName, 'image.jpg');
  assert.equal(state.sharedMediaError.value, 'gainosChannels.publishing.mediaSizeUnsupported');
  assert.equal(videoElements.length, 0);
});

test('a manual deselection survives refresh, and a disabled draft form cannot fall back to a text post', async t => {
  const { mount } = fixture({});
  const { state } = mount(t);
  await state.refresh();
  assert.deepEqual(state.selected.value, ['target']);
  state.toggleAccount('target');
  await state.refresh();
  assert.deepEqual(state.selected.value, []);
  const saved = draft('saved');
  saved.editorState.selectedForms = { facebook: 'facebook_images' };
  state.applyDraftToComposer(saved, 'edit');
  assert.equal(state.panels.value[0].currentForm, null);
  assert.equal(state.canReview.value, false);
  state.selectForm('facebook', 'facebook_text');
  assert.equal(state.canReview.value, true);
});

test('a saved visibility cannot silently become the setting for a different TikTok account', async t => {
  const { mount } = fixture({
    accounts: async () => [account('a', 'tiktok'), account('b', 'tiktok')],
    tiktokSettings: async () => ({ privacyLevelOptions: ['SELF_ONLY', 'PUBLIC_TO_EVERYONE'] }),
  });
  const { state } = mount(t);
  await state.refresh();
  state.toggleAccount('a');
  await setImmediate();
  state.setOption('tiktok', 'privacyLevel', 'SELF_ONLY');
  assert.equal(state.optionsFor('tiktok').privacyLevel, 'SELF_ONLY');
  state.toggleAccount('a');
  state.toggleAccount('b');
  await setImmediate();
  assert.equal(state.optionsFor('tiktok').privacyLevel, '');
});

test('a late create replay cannot replace local content or silently adopt another author’s new version', async t => {
  const keys = [];
  const advanced = draft('saved', 'newer text', 2);
  const { mount } = fixture({ drafts: {
    create: async (_, key) => {
      keys.push(key);
      if (keys.length === 1) throw new Error('lost receipt');
      return advanced;
    },
    get: async () => advanced,
  } });
  const { state } = mount(t);
  await state.refresh();
  state.text.value = 'my local text';
  await state.executeSaveDraft('create');
  await state.executeSaveDraft('create');
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(state.activeDraft.value, null);
  assert.equal(state.text.value, 'my local text');
  assert.equal(state.isDirty.value, true);
  assert.equal(state.draftConflictOpen.value, true);
  state.handleReloadLatestDraft();
  await setImmediate();
  assert.equal(state.text.value, 'newer text');
  assert.equal(state.activeDraft.value.resourceVersion, 2);
  assert.equal(state.isDirty.value, false);
});

test('opening another draft during a save waits for the save and does not leave the editor locked', async t => {
  const saved = Promise.withResolvers();
  const imports = [];
  const { mount, route } = fixture({ drafts: {
    create: async () => saved.promise,
    get: async id => { imports.push(id); return draft(id); },
  } });
  const { state } = mount(t);
  await state.refresh();
  state.text.value = 'one';
  const save = state.executeSaveDraft('create');
  route.query = { draftId: 'two', mode: 'edit' };
  await setImmediate();
  assert.deepEqual(imports, []);
  saved.resolve(draft('one'));
  await save;
  await setImmediate();
  assert.deepEqual(imports, ['two']);
  assert.equal(state.text.value, 'two');
  assert.equal(state.editorLocked.value, false);
});

test('leaving while the draft is uploading stops its subsequent writes, independently of the background queue', async t => {
  const started = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  let writes = 0;
  const { mount, queue } = fixture({
    uploadAsset: async (id, _file, options) => {
      started.resolve(options.signal);
      await receipt.promise;
      return { id, status: 'verified' };
    },
    drafts: { create: async () => { writes++; return draft('unexpected'); } },
  });
  const { state, unmount } = mount(t);
  await state.refresh();
  await state.handleSharedFiles([new File(['image'], 'photo.jpg', { type: 'image/jpeg' })]);
  const save = state.executeSaveDraft('create');
  const signal = await started.promise;
  queue.enqueue(job('separate'));
  unmount();
  assert.equal(signal.aborted, true);
  receipt.resolve();
  await save;
  await setImmediate();
  assert.equal(writes, 0);
  assert.equal(queue.acceptedCount, 1);
});

test('a stale editor prompt cannot replace or save a new identity’s work', async t => {
  let writes = 0;
  const { mount, confirms, user } = fixture({
    drafts: { create: async () => { writes++; return draft('unexpected'); } },
  });
  const { state } = mount(t);
  await state.refresh();
  state.applyDraftToComposer(draft('original'), 'send');
  state.text.value = 'edited';
  state.handleSaveDraftClick();
  state.handleStartBlankComposer();
  assert.equal(confirms.length, 2);
  user.userInfo.workspaceId = 'second';
  await state.refresh();
  state.text.value = 'other space';
  for (const confirmation of confirms) await confirmation.onOk();
  assert.equal(writes, 0);
  assert.equal(state.text.value, 'other space');
});

test('an explicit failure can restore after a busy editor unlocks and a discarded recovery never applies', async t => {
  const { mount, queue } = fixture({ publish: async () => { throw apiError(422, 'PUBLISH_FORM_NOT_RELEASED'); } });
  const { state } = mount(t);
  await state.refresh();
  queue.enqueue(job('one'));
  await setImmediate();
  state.savingDraft.value = true;
  queue.requestRecovery('one');
  await setImmediate();
  assert.equal(state.text.value, '');
  state.savingDraft.value = false;
  await setImmediate();
  assert.equal(state.text.value, 'copy one');
  const request = queue.requestRecovery('one');
  queue.dismiss('one', true);
  assert.equal(queue.consumeRecovery(request.seq), null);
});

test('draft lists and delayed delete receipts belong to one session, including during a second deletion', async t => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let current = 'first';
  const { mount, user, messages, queue } = fixture({
    drafts: {
      list: async () => ({ items: [draft(current)], nextCursor: null, total: 1 }),
      remove: async id => id === 'first' ? first.promise : second.promise,
    },
  });
  const { state } = mount(t, draftsModule);
  await setImmediate();
  state.searchInput.value = 'first workspace search';
  state.askDelete(state.drafts.value[0]);
  const oldRequest = state.confirmDelete();
  current = 'second';
  user.userInfo.workspaceId = current;
  assert.deepEqual(state.drafts.value, []);
  assert.equal(state.searchInput.value, '');
  assert.equal(state.deleteTarget.value, null);
  await setImmediate();
  state.askDelete(state.drafts.value[0]);
  const newRequest = state.confirmDelete();
  first.resolve({ deleted: true });
  await oldRequest;
  assert.equal(state.deleteBusy.value, true);
  assert.equal(state.deleteTarget.value.draftId, 'second');
  assert.deepEqual(messages, []);
  second.resolve({ deleted: true });
  await newRequest;
  assert.equal(state.totalCount.value, 0);
  assert.deepEqual(messages, ['gainosChannels.drafts.deletedToast']);
  await state.refreshAll();
  queue.invalidateSession();
  assert.deepEqual(state.drafts.value, []);
  assert.equal(state.accountsKnown.value, false);
});

test('new account metadata invalidates a pending publish confirmation even when the ID is unchanged', async t => {
  let writes = 0;
  let version = 1;
  const { mount } = fixture({
    accounts: async () => [{ ...account('target'), resourceVersion: version, displayName: 'page ' + version }],
    publish: async () => { writes++; return { batchId: 'new' }; },
  });
  const { state } = mount(t);
  await state.refresh();
  state.text.value = 'unchanged';
  state.review();
  version++;
  await state.refresh();
  state.confirmPublish();
  assert.equal(writes, 0);
  assert.equal(state.actionError.value, 'gainosChannels.publishing.reviewInvalid');
  assert.equal(state.text.value, 'unchanged');
  state.review();
  state.confirmPublish();
  state.confirmPublish();
  assert.equal(writes, 1);
});

test('an invalid replacement keeps the previous attachment and does not add unrelated platforms to the draft', async t => {
  const { mount, videoElements } = fixture({});
  const { state } = mount(t);
  await state.refresh();
  await state.handleSharedFiles([new File(['photo'], 'photo.jpg', { type: 'image/jpeg' })]);
  const invalid = state.handleSharedFiles([new File(['invalid'], 'bad.mp4', { type: 'video/mp4' })]);
  videoElements[0].onerror();
  await invalid;
  assert.equal(state.sharedMedia.value[0]?.fileName, 'photo.jpg');
  const valid = state.handleSharedFiles([new File(['sample'], 'good.mp4', { type: 'video/mp4' })]);
  videoElements[1].onloadedmetadata();
  await valid;
  assert.deepEqual(state.buildDraftEditorState().selectedForms, { facebook: 'facebook_video' });
});

test('a verified file survives a failed draft save and is reused on the subsequent publish', async t => {
  let puts = 0;
  const submitted = Promise.withResolvers();
  const { mount } = fixture({
    uploadAsset: async id => { puts++; return { id, status: 'verified' }; },
    drafts: { create: async () => { throw apiError(503, 'CHANNEL_STORAGE_UNAVAILABLE'); } },
    publish: async (...args) => { submitted.resolve(args); return { batchId: 'one' }; },
  });
  const { state } = mount(t);
  await state.refresh();
  state.text.value = 'local';
  const file = new File(['content'], 'draft-file.jpg', { type: 'image/jpeg' });
  await state.handleSharedFiles([file]);
  await state.executeSaveDraft('create');
  assert.equal(state.isDirty.value, true);
  state.providers.value[0].contentTypes.push('photos');
  state.selectForm('facebook', 'facebook_photos');
  assert.equal(state.canReview.value, true);
  state.review();
  state.confirmPublish();
  const request = await submitted.promise;
  assert.deepEqual(request[2].facebook, ['draft-file.jpg']);
  assert.equal(puts, 1);
});

test('a version conflict preserves local edits and can explicitly save a copy without overwriting the source', async t => {
  const updates = [];
  const copies = [];
  const { mount, confirms } = fixture({ drafts: {
    update: async (id, payload) => {
      updates.push({ id, payload });
      throw apiError(409, 'PUBLISH_DRAFT_VERSION_CONFLICT');
    },
    create: async payload => {
      copies.push(payload);
      return draft('copy-' + copies.length, payload.commonText);
    },
  } });
  const { state } = mount(t);
  await state.refresh();
  const source = draft('team', 'original', 4);
  state.applyDraftToComposer(source, 'edit');
  state.text.value = 'my changes';
  state.handleSaveDraftClick();
  await setImmediate();
  assert.equal(updates[0].id, 'team');
  assert.equal(updates[0].payload.expectedResourceVersion, 4);
  assert.equal(state.draftConflictOpen.value, true);
  assert.equal(state.text.value, 'my changes');
  assert.equal(state.isDirty.value, true);
  state.handleSaveAsNewDraft();
  await setImmediate();
  assert.equal(copies[0].commonText, 'my changes');
  assert.equal(state.activeDraft.value.draftId, 'copy-1');
  assert.equal(state.isDirty.value, false);
  state.applyDraftToComposer(source, 'send');
  state.text.value = 'send copy';
  state.handleSaveDraftClick();
  assert.equal(copies.length, 1);
  await confirms[0].onOk();
  assert.equal(copies[1].commonText, 'send copy');
  assert.equal(updates.length, 1);
});

test('delayed account and list reads cannot populate a new workspace even when the transport ignores cancellation', async t => {
  const oldAccounts = Promise.withResolvers();
  const oldList = Promise.withResolvers();
  const page = id => ({ items: [draft(id)], total: 1, nextCursor: null });
  let switched = false;
  const { mount, user } = fixture({
    accounts: async () => switched ? [account('new-account')] : oldAccounts.promise,
    drafts: { list: async () => switched ? page('new') : oldList.promise },
  });
  const { state } = mount(t, draftsModule);
  await setImmediate();
  switched = true;
  user.userInfo.workspaceId = 'second';
  await setImmediate();
  oldList.resolve(page('old'));
  oldAccounts.resolve([account('old-account')]);
  await setImmediate();
  assert.deepEqual(state.drafts.value.map(row => row.draftId), ['new']);
  assert.deepEqual(state.accounts.value.map(row => row.id), ['new-account']);
});

test('sign-in checks freeze rather than discard a draft, abort its save and replay the same request after resuming', async t => {
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  const sent = [];
  const { mount, queue } = fixture({ drafts: {
    create: async (payload, key, options) => {
      sent.push({ payload, key });
      if (sent.length === 1) {
        started.resolve(options?.signal);
        return first.promise;
      }
      return draft('saved', payload.commonText);
    },
  } });
  const { state } = mount(t);
  await state.refresh();
  state.text.value = 'unsaved';
  await state.handleSharedFiles([new File(['sample'], 'photo.jpg', { type: 'image/jpeg' })]);
  const save = state.executeSaveDraft('create');
  const signal = await started.promise;
  const attachment = state.sharedMedia.value[0];
  queue.suspendSession();
  assert.equal(state.text.value, 'unsaved');
  assert.equal(state.sharedMedia.value[0], attachment);
  assert.equal(signal.aborted, true);
  assert.equal(state.canSaveDraft.value, false);
  assert.equal(state.editorLocked.value, true);
  state.handleStartBlankComposer();
  await state.executeSaveDraft('create');
  assert.equal(sent.length, 1);
  queue.resumeSession();
  await setImmediate();
  first.resolve(draft('late'));
  await save;
  assert.equal(state.activeDraft.value, null);
  assert.equal(state.canSaveDraft.value, true);
  await state.executeSaveDraft('create');
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(state.activeDraft.value.draftId, 'saved');
  queue.invalidateSession();
  assert.equal(state.text.value, '');
  assert.deepEqual(state.sharedMedia.value, []);
});

test('sign-in checks retain interrupted jobs and an ambiguous publish retry never substitutes a new asset', async () => {
  const publishing = Promise.withResolvers();
  const uploading = Promise.withResolvers();
  const firstRequest = Promise.withResolvers();
  const secondUpload = Promise.withResolvers();
  const requests = [];
  const probes = [];
  const { queue } = fixture({
    getAsset: async id => { probes.push(id); return { id, status: 'rejected' }; },
    uploadAsset: async (id, _file, { signal }) => {
      if (id === 'two') {
        uploading.resolve(signal);
        await secondUpload.promise;
      }
      return { id, status: 'verified' };
    },
    publish: async (...args) => {
      requests.push(args);
      if (requests.length === 1) {
        publishing.resolve();
        return firstRequest.promise;
      }
      return { batchId: 'one' };
    },
  });
  queue.enqueue(job('first', new File(['sample'], 'one')));
  await publishing.promise;
  queue.enqueue(job('second', new File(['sample'], 'two')));
  const signal = await uploading.promise;
  queue.suspendSession();
  assert.equal(queue.failedCount, 2);
  assert.equal(signal.aborted, true);
  const submitted = queue.jobs.find(item => item.id === 'first');
  assert.equal(submitted.receiptUnknown, true);
  assert.equal(submitted.platforms[0].media[0].file.name, 'one');
  assert.equal(queue.requestRecovery('first'), null);
  assert.equal(queue.requestRecovery('second'), null);
  assert.throws(() => queue.enqueue(job('blocked')), /SESSION_CHANGED/);
  queue.retry('first');
  queue.dismiss('first', true);
  assert.equal(requests.length, 1);
  assert.equal(queue.jobs.length, 2);
  queue.resumeSession();
  secondUpload.resolve();
  firstRequest.resolve({ batchId: 'late' });
  await setImmediate();
  assert.equal(submitted.stage, 'failed');
  queue.retry('first');
  await setImmediate();
  assert.deepEqual(requests[1], requests[0]);
  assert.deepEqual(probes, []);
  assert.equal(submitted.stage, 'accepted');
  assert.equal(queue.failedCount, 1);
});

test('sign-in checks cancel draft reads and a pending deletion without clearing the search or visible list', async t => {
  const reading = Promise.withResolvers();
  const deletion = Promise.withResolvers();
  let deleteSignal;
  let readSignal;
  let deletes = 0;
  const { mount, queue } = fixture({ drafts: {
    list: async () => ({ items: [draft('visible')], nextCursor: null, total: 1 }),
    get: async (_, options) => { readSignal = options.signal; return reading.promise; },
    remove: async (_id, _version, options) => {
      deleteSignal = options?.signal;
      deletes++;
      return deletion.promise;
    },
  } });
  const { state } = mount(t, draftsModule);
  const { state: editor } = mount(t);
  await editor.refresh();
  await setImmediate();
  state.searchInput.value = 'retain';
  state.askDelete(state.drafts.value[0]);
  const remove = state.confirmDelete();
  editor.text.value = 'still here';
  const load = editor.loadDraftById('late', 'edit');
  queue.suspendSession();
  assert.equal(state.searchInput.value, 'retain');
  assert.equal(state.drafts.value.length, 1);
  assert.equal(deleteSignal.aborted, true);
  assert.equal(readSignal.aborted, true);
  state.askDelete(state.drafts.value[0]);
  await state.confirmDelete();
  assert.equal(deletes, 1);
  queue.resumeSession();
  reading.resolve(draft('late'));
  deletion.resolve({ deleted: true });
  await Promise.all([remove, load]);
  await setImmediate();
  assert.equal(editor.text.value, 'still here');
  assert.equal(state.drafts.value.length, 1);
  assert.equal(state.deleteBusy.value, false);
});

test('conflict, lost copy receipt, and another version conflict still reuse the original copy key', async t => {
  const requests = [];
  const { mount } = fixture({ drafts: {
    update: async () => { throw apiError(409, 'PUBLISH_DRAFT_VERSION_CONFLICT'); },
    create: async (payload, key) => {
      requests.push({ payload, key });
      if (requests.length === 1) throw new Error('lost receipt');
      return draft('copy', payload.commonText);
    },
  } });
  const { state } = mount(t);
  await state.refresh();
  state.applyDraftToComposer(draft('old', 'original', 1), 'edit');
  state.text.value = 'edited';
  for (let attempt = 0; attempt < 2; attempt++) {
    state.handleSaveDraftClick();
    await setImmediate();
    assert.equal(state.draftConflictOpen.value, true);
    state.handleSaveAsNewDraft();
    await setImmediate();
  }
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(state.activeDraft.value.draftId, 'copy');
});

test('a display-name refresh between two create attempts preserves the entire original payload', async t => {
  let label = 'first label';
  const requests = [];
  const { mount } = fixture({
    accounts: async () => [{ ...account('target'), displayName: label }],
    drafts: {
      create: async (payload, key) => {
        requests.push({ payload: structuredClone(payload), key });
        if (requests.length === 1) throw new Error('lost first response');
        return draft('one', payload.commonText);
      },
    },
  });
  const { state } = mount(t);
  await state.refresh();
  state.text.value = 'same content';
  await state.executeSaveDraft('create');
  label = 'new label';
  await state.refresh();
  await state.executeSaveDraft('create');
  assert.equal(requests[0].payload.editorState.targetAccountSnapshots.target.displayName, 'first label');
  assert.deepEqual(requests[1], requests[0]);
});

test('an unreadable or too-short platform replacement never falls back to the shared video', async t => {
  const { mount, videoElements } = fixture({});
  const { state } = mount(t);
  await state.refresh();
  const file = name => new File(['video'], name, { type: 'video/mp4' });
  const shared = state.handleSharedFiles([file('shared.mp4')]);
  videoElements.at(-1).onloadedmetadata();
  await shared;
  const choose = name => {
    const panel = state.panels.value[0];
    return state.chooseVideo(panel, panel.currentForm, file(name));
  };
  const first = choose('private.mp4');
  videoElements.at(-1).onloadedmetadata();
  await first;
  const bad = choose('unreadable.mp4');
  videoElements.at(-1).onerror();
  await bad;
  assert.equal(state.panels.value[0].media[0]?.fileName, 'private.mp4');
  const short = choose('short.mp4');
  videoElements.at(-1).duration = 1;
  videoElements.at(-1).onloadedmetadata();
  await short;
  assert.equal(state.panels.value[0].media[0]?.fileName, 'private.mp4');
  assert.equal(state.sharedMedia.value[0].fileName, 'shared.mp4');
});

test('two overlapping bad shared-video replacements preserve the last usable image in either completion order', async t => {
  for (const order of [[0, 1], [1, 0]]) {
    const { mount, videoElements } = fixture({});
    const { state } = mount(t);
    await state.refresh();
    await state.handleSharedFiles([new File(['photo'], 'original.jpg', { type: 'image/jpeg' })]);
    const original = state.sharedMedia.value[0];
    const pending = ['a', 'b'].map(name => state.handleSharedFiles([new File(['video'], name, { type: 'video/mp4' })]));
    for (const index of order) {
      videoElements[index].onerror();
      await pending[index];
    }
    assert.equal(state.sharedMedia.value[0], original);
    assert.equal(state.sharedProbing.value, false);
  }
});

test('verified files reclaimed after a failed draft save are revalidated and restored from local media', async t => {
  let declarations = 0;
  const requests = [];
  const probes = [];
  const { mount } = fixture({
    declareAsset: async () => ({ id: String(++declarations) }),
    getAsset: async id => { probes.push(id); throw apiError(404, 'CHANNEL_RESOURCE_NOT_FOUND'); },
    drafts: {
      create: async payload => {
        requests.push(payload.assets[0].assetId);
        if (requests.length === 1) throw apiError(503, 'CHANNEL_STORAGE_UNAVAILABLE');
        if (payload.assets[0].assetId === '1') throw apiError(422, 'ASSET_VALIDATION_FAILED');
        return draft('restored');
      },
    },
  });
  const { state } = mount(t);
  await state.refresh();
  await state.handleSharedFiles([new File(['image'], 'photo.jpg', { type: 'image/jpeg' })]);
  await state.executeSaveDraft('create');
  await state.executeSaveDraft('create');
  assert.deepEqual(probes, ['1']);
  assert.deepEqual(requests, ['1', '2']);
  assert.equal(state.activeDraft.value?.draftId, 'restored');
});

test('a failed identity check can stay paused, while a different identity drops the old request and its materials', async t => {
  const receipt = Promise.withResolvers();
  let publishes = 0;
  const { mount, queue } = fixture({
    publish: async () => { publishes++; return receipt.promise; },
  });
  const { state } = mount(t);
  await state.refresh();
  state.text.value = 'private edit';
  await state.handleSharedFiles([new File(['image'], 'local.jpg', { type: 'image/jpeg' })]);
  queue.enqueue(job('submitted'));
  queue.suspendSession();
  queue.suspendSession();
  await setImmediate();
  assert.equal(queue.jobs[0].receiptUnknown, true);
  assert.equal(queue.needsUnloadGuard, true);
  assert.equal(state.text.value, 'private edit');
  assert.equal(state.sharedMedia.value[0].fileName, 'local.jpg');
  queue.invalidateSession();
  queue.resumeSession();
  receipt.resolve({ batchId: 'late' });
  await setImmediate();
  assert.equal(queue.sessionInvalidated, true);
  assert.equal(queue.sessionReady, false);
  assert.equal(queue.jobs.length, 0);
  assert.equal(state.text.value, '');
  assert.deepEqual(state.sharedMedia.value, []);
  assert.equal(publishes, 1);
});

test('a lost submission response replays the original media without a second upload or asset-status read', async () => {
  const sent = [];
  let probes = 0;
  let puts = 0;
  const received = Promise.withResolvers();
  const { queue } = fixture({
    getAsset: async id => { probes++; return { id, status: 'deleted' }; },
    uploadAsset: async id => { puts++; return { id, status: 'verified' }; },
    publish: async (...args) => {
      sent.push(args);
      if (sent.length === 1) {
        received.resolve();
        throw new Error('response lost');
      }
      return { batchId: 'original' };
    },
  });
  queue.enqueue(job('immutable', new File(['local'], 'original-asset')));
  await received.promise;
  await setImmediate();
  assert.equal(queue.jobs[0].receiptUnknown, true);
  queue.retry('immutable');
  await setImmediate();
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(queue.jobs[0].batchId, 'original');
  assert.equal(puts, 1);
  assert.equal(probes, 0);
});

test('a same-identity refresh can prune an unavailable target without duplicating an unacknowledged draft', async t => {
  for (const withText of [true, false]) {
    let available = true;
    const stored = new Map();
    const sent = [];
    const { mount, queue } = fixture({
      accounts: async () => [{ ...account('target'), healthStatus: available ? 'available' : 'unavailable' }],
      drafts: {
        create: async (payload, key) => {
          sent.push({ payload, key });
          const row = stored.get(key) ?? { ...draft('draft-' + stored.size, payload.commonText), editorState: payload.editorState };
          stored.set(key, row);
          if (sent.length === 1) throw new Error('lost acknowledgement');
          return row;
        },
      },
    });
    const { state } = mount(t);
    await state.refresh();
    if (withText) state.text.value = 'same work';
    await state.executeSaveDraft('create');
    queue.suspendSession();
    available = false;
    queue.resumeSession();
    await setImmediate();
    assert.equal(state.selectedAccounts.value.length, 0);
    assert.equal(state.canReview.value, false);
    assert.equal(state.canSaveDraft.value, true);
    await state.executeSaveDraft('create');
    assert.equal(stored.size, 1);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0]);
    assert.deepEqual(sent[1].payload.editorState.targetAccountIds, ['target']);
    assert.equal(state.selectedAccounts.value.length, 0);
  }
});

test('a real text or target edit after an ambiguous create receives a fresh key and current payload', async t => {
  for (const editingText of [true, false]) {
    let available = true;
    const sent = [];
    const { mount } = fixture({
      accounts: async () => available ? [account('target')] : [account('other')],
      drafts: {
        create: async (payload, key) => {
          sent.push({ payload, key });
          if (sent.length === 1) throw new Error('lost response');
          return draft('new', payload.commonText);
        },
      },
    });
    const { state } = mount(t);
    await state.refresh();
    state.text.value = 'before';
    await state.executeSaveDraft('create');
    available = false;
    await state.refresh();
    if (editingText) state.text.value = 'after';
    else state.toggleAccount('other');
    await state.executeSaveDraft('create');
    assert.equal(sent.length, 2);
    assert.notEqual(sent[1].key, sent[0].key);
    assert.deepEqual(sent[1].payload.editorState.targetAccountIds, editingText ? [] : ['other']);
    assert.equal(sent[1].payload.commonText, editingText ? 'after' : 'before');
  }
});

test('account changes during an upload preserve the original target and TikTok setting for a lost draft receipt', async t => {
  let available = true;
  const uploading = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sent = [];
  const { mount } = fixture({
    accounts: async () => available ? [account('target', 'tiktok')] : [],
    tiktokSettings: async () => ({ privacyLevelOptions: ['SELF_ONLY'] }),
    uploadAsset: async id => {
      uploading.resolve();
      await release.promise;
      return { id, status: 'verified' };
    },
    drafts: {
      create: async (payload, key) => {
        sent.push({ payload, key });
        if (sent.length === 1) throw new Error('receipt lost');
        return draft('saved', payload.commonText);
      },
    },
  });
  const { state } = mount(t);
  await state.refresh();
  state.text.value = 'unchanged';
  state.setOption('tiktok', 'privacyLevel', 'SELF_ONLY');
  await state.handleSharedFiles([new File(['photo'], 'original.jpg', { type: 'image/jpeg' })]);
  const save = state.executeSaveDraft('create');
  await uploading.promise;
  available = false;
  await state.refresh();
  release.resolve();
  await save;
  await state.executeSaveDraft('create');
  assert.equal(state.selectedAccounts.value.length, 0);
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(sent[1].payload.editorState.providerOptions.tiktok.privacyLevel, 'SELF_ONLY');
});

test('only shared video durations rejected by all applicable platforms preserve the existing image', async t => {
  for (const minSeconds of [3, 1]) {
    const { mount, videoElements } = fixture({});
    const { state } = mount(t);
    await state.refresh();
    state.providers.value[0].limits.minVideoDurationSec = minSeconds;
    await state.handleSharedFiles([new File(['photo'], 'photo.jpg', { type: 'image/jpeg' })]);
    const next = state.handleSharedFiles([new File(['video'], 'short.mp4', { type: 'video/mp4' })]);
    videoElements[0].duration = 1;
    videoElements[0].onloadedmetadata();
    await next;
    assert.equal(state.sharedMedia.value[0]?.fileName, minSeconds === 1 ? 'short.mp4' : 'photo.jpg');
    assert.equal(state.sharedMediaError.value, minSeconds === 1 ? '' : 'gainosChannels.publishing.videoDurationOutOfRange');
  }
});

test('pruning a reviewed post unlinks live publishing evidence while its pending save still replays the original association', async t => {
  let enabled = true;
  const attempts = [];
  const { mount } = fixture({
    accounts: async () => enabled ? [account('target')] : [],
    drafts: { create: async (payload, key) => {
      attempts.push({ key, payload });
      if (attempts.length === 1) throw new Error('lost acknowledgement');
      return { ...draft('existing', payload.commonText), editorState: payload.editorState };
    } },
  });
  const { state, stageReviewed } = mount(t);
  await state.refresh();
  stageReviewed({ purpose: 'social', id: 'evidence', text: 'reviewed', companyId: 'example', versions: ['v1'] });
  state.reviewed.choose('evidence');
  assert.equal(state.reviewed.evidenceDraftId.value, 'evidence');
  await state.executeSaveDraft('create');
  enabled = false;
  await state.refresh();
  assert.equal(state.reviewed.evidenceDraftId.value, undefined);
  assert.equal(state.canReview.value, false);
  await state.executeSaveDraft('create');
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal(attempts[1].payload.editorState.evidenceDraftId, 'evidence');
  assert.equal(state.reviewed.evidenceDraftId.value, undefined);
});

test('a shared short video can replace an image when one of two selected platforms accepts its duration', async t => {
  const { mount, videoElements } = fixture({
    accounts: async () => [account('facebook'), account('tiktok', 'tiktok')],
    tiktokSettings: async () => ({ privacyLevelOptions: ['SELF_ONLY'] }),
  });
  const { state } = mount(t);
  await state.refresh();
  state.selectAllAvailable();
  state.providers.value.find(item => item.provider === 'tiktok').limits.minVideoDurationSec = 1;
  await state.handleSharedFiles([new File(['image'], 'original.jpg', { type: 'image/jpeg' })]);
  const reading = state.handleSharedFiles([new File(['video'], 'one-second.mp4', { type: 'video/mp4' })]);
  videoElements[0].duration = 1;
  videoElements[0].onloadedmetadata();
  await reading;
  assert.equal(state.sharedMedia.value[0].fileName, 'one-second.mp4');
  assert.equal(state.sharedMediaError.value, '');
  assert.equal(state.panels.value.find(panel => panel.provider === 'facebook').problem, 'gainosChannels.publishing.videoDurationOutOfRange');
  assert.equal(state.panels.value.find(panel => panel.provider === 'tiktok').problem, '');
  assert.equal(state.canReview.value, false);
});
