import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { compileFunction } from 'node:vm';
import { test } from 'node:test';

import ts from 'typescript';
import { encryptPii, parsePiiKeyring } from '../../apps/server/dist/shared/pii-crypto.js';
import { accountFingerprint, destinationPurpose } from '../../apps/server/dist/channels/accounts/channel-account.models.js';
import { UploadPostAccountClient, UploadPostAccountError } from '../../apps/server/dist/channels/accounts/upload-post-account-client.js';
import { UploadPostBindingSync } from '../../apps/server/dist/channels/accounts/upload-post-binding-sync.js';
import { ChannelAuthorizationCleanup } from '../../apps/server/dist/channels/accounts/channel-authorization-cleanup.service.js';
import { PublishExecutionRegistry } from '../../apps/server/dist/channels/publishing/publish-execution.registry.js';
import { UploadPostEngagementClient } from '../../apps/server/dist/channels/engagement/upload-post-engagement.client.js';
import { PostEngagementSyncWorker } from '../../apps/server/dist/channels/engagement/post-engagement-sync.worker.js';
import { PostAnalyticsService } from '../../apps/server/dist/channels/engagement/post-analytics.service.js';
import { UploadPostWebhookService } from '../../apps/server/dist/channels/engagement/upload-post-webhook.service.js';
import { normalizePostAnalyticsResponse, normalizeUnifiedComments } from '../../apps/server/dist/channels/engagement/post-metrics.normalizer.js';
import { classifyAnalyticsPresence, resolveMetricsPostIdentity, temporaryTikTokId } from '../../apps/server/dist/channels/engagement/post-presence.js';

const workspaceId = randomUUID();
const requestId = randomUUID();
const profile = 'gainos_synthetic_1234';
const actor = { userId: randomUUID(), workspaceId };
const fakeKey = Buffer.alloc(32, 7);
const config = { uploadPost: { baseUrl: 'https://mock.invalid', apiKey: 'fixture', fingerprintKey: fakeKey.toString('base64'), xDailyReadSoftLimitUsd: 1 } };
const missing = () => Response.json({ success: false, message: 'Profile not found' }, { status: 404 });
const directory = social => Response.json({ success: true, profile: { username: profile, social_accounts: social } });
const accounts = fetch => new UploadPostAccountClient({ ...config.uploadPost, fetch });
const engagements = fetch => new UploadPostEngagementClient(config.uploadPost.baseUrl, 'fixture', fetch);
const envelope = body => ({ status: 200, body, rateLimit: { limit: null, remaining: null, resetAt: null, retryAfterSec: null } });
const publication = provider => ({ provider, conflict: false, linkPostId: null, facebookPageId: provider === 'facebook' ? '123' : null });
const taskId = randomUUID();
const targetFor = provider => ({
  workspaceId, taskId, provider, channelAccountId: randomUUID(), upstreamProfileUsername: profile,
  accountStatus: 'connected', isDeleted: false, accountCapabilities: [], publishedAt: new Date(),
  facebookPageId: provider === 'facebook' ? '123' : null, upstreamRequestId: requestId,
  upstreamPostId: provider === 'facebook' ? '123_456' : '456', bindingRevision: 'current', publication: publication(provider),
  commentsCursor: null, fbInsightsCachedAt: null, xEngagementsJson: null, xEngagementsCachedAt: null,
});

test('full cleanup verifies failed or ambiguous provider acknowledgements before releasing local mappings', async () => {
  for (const [deletion, lookup, ok] of [
    [() => Response.json({ success: true }), null, true],
    [() => Response.json({ success: false }), null, false],
    [() => Response.json({ success: true, error_code: 'failed' }), null, false],
    [missing, missing, true],
    [missing, () => Response.json({ message: 'Route not found' }, { status: 404 }), false],
    [missing, () => directory({ instagram: { id: '13' } }), false],
  ]) {
    let done = false;
    const calls = [];
    const provider = accounts(async (_, { method }) => {
      calls.push(method);
      return method === 'DELETE' ? deletion() : lookup();
    });
    const cleanup = new ChannelAuthorizationCleanup({ query: async () => ({}) }, provider);
    cleanup.claim = async () => ({ workspace_id: workspaceId, delete_profile: true, upstream_profile_username: profile });
    cleanup.finish = async () => { done = true; };
    if (ok) await cleanup.runOne();
    else await assert.rejects(cleanup.runOne(), UploadPostAccountError);
    assert.equal(done, ok);
    assert.deepEqual(calls, lookup ? ['DELETE', 'GET'] : ['DELETE']);
  }
});

test('cleanup for a verified missing profile never touches a recreated external account', async () => {
  const cleanup = new ChannelAuthorizationCleanup({ query: async () => ({}) }, accounts(() => assert.fail('no provider request')));
  cleanup.claim = async () => ({ workspace_id: workspaceId, delete_profile: true, missing_profile: true });
  cleanup.finish = async () => undefined;
  assert.equal(await cleanup.runOne(), true);
});

test('explicit failure with leftover profile data cannot complete authorization or LinkedIn preflight', async () => {
  const provider = accounts(async () => Response.json({ success: false, profile: {
    username: profile, social_accounts: { x: { id: '7' }, facebook: { id: '8' }, linkedin: { id: '9' } },
  } }));
  await assert.rejects(provider.directAccount(profile, 'x'), UploadPostAccountError);
  await assert.rejects(provider.destinationCandidates(profile, 'facebook', undefined, true), UploadPostAccountError);
  await assert.rejects(provider.isLinkedInPageAvailable(profile, '123'), UploadPostAccountError);
  for (const reply of [() => directory({ linkedin: { reauth_required: 'true' } }),
    () => Response.json({ message: 'route missing' }, { status: 404 })]) {
    await assert.rejects(accounts(reply).isLinkedInPageAvailable(profile, '123'), UploadPostAccountError);
  }
  assert.equal(await accounts(missing).isLinkedInPageAvailable(profile, '123'), false);
});

test('numeric native IDs take precedence over names and a same-name replacement cannot receive a queued post', async () => {
  let id = 111;
  const provider = accounts(async () => directory({ instagram: { id, username: 'same_name' } }));
  const first = await provider.directAccount(profile, 'instagram');
  assert.equal(first.accountRef, '111');
  const legacyKey = '61'.repeat(32);
  const registry = new PublishExecutionRegistry({ ...config, publishingCrypto: { legacyKey } });
  registry.accountClient = provider;
  const work = { workspaceId, provider: 'instagram', frozenTarget: {
    upstreamProfileUsername: profile, destinationRefCiphertext: encryptPii(parsePiiKeyring(null, legacyKey), workspaceId,
      JSON.stringify({ provider: 'instagram', destinationRef: first.accountRef }), destinationPurpose('instagram')),
  } };
  await registry.verifyFrozenTarget(work, new AbortController().signal);
  id = 222;
  await assert.rejects(registry.verifyFrozenTarget(work), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  id = Number.MAX_SAFE_INTEGER + 1;
  await assert.rejects(registry.verifyFrozenTarget(work), { code: 'UPSTREAM_UNAVAILABLE' });
});

test('Facebook page reads honor numeric pins, reject absent pin information and notice a changed selection', async () => {
  let pin = 123;
  const client = accounts(async (url) => url.pathname.endsWith('facebook-page')
    ? Response.json({ success: true, selected_page_id: pin, pages: [{ id: 123, name: 'A' }, { id: 456, name: 'B' }] })
    : directory({ facebook: { id: 'fb' } }));
  const inspect = async () => (await client.inspectBindings(profile, ['facebook'])).get('facebook');
  assert.deepEqual((await inspect()).accountRefs, ['123']);
  pin = 456;
  assert.deepEqual((await inspect()).accountRefs, ['456']);
  pin = undefined;
  assert.equal(await inspect(), 'unknown');
  pin = null;
  assert.deepEqual((await inspect()).accountRefs, ['123', '456']);
});

test('capability reads distinguish authoritative disconnection, missing capability data, invalid profiles and caches', async () => {
  for (const [read, expected, scopes] of [
    [missing, 'profile_missing', null],
    [() => directory({}), 'disconnected', null],
    [() => directory({ tiktok: { reauth_required: true } }), 'reauth_required', null],
    [() => directory({ tiktok: { id: 123 } }), { accountRefs: ['123'] }, null],
    [() => directory({ tiktok: { id: '123', capabilities: [] } }), { accountRefs: ['123'] }, []],
    [() => directory({ tiktok: { id: '123', capabilities: ['comments'] } }), { accountRefs: ['123'] }, ['comments']],
    [() => Response.json({ success: true, profile: { username: 'wrong', social_accounts: {} } }), 'unknown', null],
    [() => Response.json({ success: true, profile: { username: profile, social_accounts: {} } }, { headers: { age: '5' } }), 'unknown', null],
    [() => Response.json({}, { status: 401 }), 'unknown', null],
  ]) {
    const result = await engagements(read).getProfileCapabilities(profile, 'tiktok');
    assert.deepEqual(result.binding, expected);
    assert.deepEqual(result.capabilities, scopes);
  }
});

test('unverified capability reads use the auto-call budget and leave room for a later account', async () => {
  const sync = new UploadPostBindingSync(null, config);
  const candidates = [0, 1, 2].map(n => ({
    workspace_id: workspaceId, id: randomUUID(), username: profile + n, provider: 'tiktok',
    account_fingerprint: accountFingerprint(fakeKey, 'tiktok', '123'), fingerprint_key_version: 1,
  }));
  const calls = [], checked = [];
  const worker = new PostEngagementSyncWorker({
    listTikTokAccountsNeedingCapabilityCheck: async (n, skip) => candidates.filter(row => !skip.includes(row.id)).slice(0, n),
    applyTikTokCapabilityCheck: async (_ws, row, _sync, verdict) => {
      if (verdict !== 'matched') return null;
      checked.push(row.id);
      return [];
    },
  }, {}, { getProfileCapabilities: async name => {
    calls.push(name);
    if (name.endsWith('0')) throw new Error('network');
    return { status: 200, binding: name.endsWith('1') ? 'unknown' : { accountRefs: ['123'] }, capabilities: ['comments'] };
  } }, sync, {});
  await worker.refreshTikTokCapabilities();
  await worker.refreshTikTokCapabilities();
  assert.deepEqual(checked, [candidates[2].id]);
  assert.equal(calls.length, 3);
  assert.equal(worker.callTimestamps.length, 3);
});

test('a TikTok upload handle becomes a post only on live matching request, profile and native ID evidence', () => {
  const target = { provider: 'tiktok', requestId, profile, publishedAt: new Date(Date.now() - 60_000), publication: publication('tiktok'),
    canConfirmPostId: true, syncPostId: null, publishedPostId: null };
  const entry = { success: true, platform_post_id: '456', post_metrics_source: 'platform_api', post_metrics: { views: 2 } };
  const good = { success: true, post: { request_id: requestId, profile_username: profile }, platforms: { tiktok: entry } };
  assert.equal(temporaryTikTokId('tiktok', 'v_pub_url~v2.123456'), true);
  const resolved = resolveMetricsPostIdentity(envelope(good), target);
  assert.equal(resolved.postId, '456');
  assert.equal(resolved.confirmedPostId, true);
  for (const res of [
    { ...envelope(good), fromCache: true }, envelope({ ...good, from_snapshot: true }),
    envelope({ ...good, post: { request_id: requestId } }), envelope({ ...good, post: { request_id: 'other', profile_username: profile } }),
    envelope({ ...good, user: 'elsewhere' }), envelope({ ...good, platforms: { tiktok: { ...entry, post_metrics_source: 'cache' } } }),
    envelope({ ...good, platforms: { tiktok: { ...entry, platform_post_id: 'v_pub_file~v2.123456' } } }),
  ]) assert.equal(resolveMetricsPostIdentity(res, target), null);
});

test('only an explicit deletion of this exact post can mark a historical record missing', () => {
  const target = { provider: 'x', profile, postId: '456', publication: publication('x') };
  const body = { platform: 'x', user: profile, post_id: '456', success: false, error_code: 'post_deleted' };
  assert.equal(classifyAnalyticsPresence(target, { status: 410, body }).kind, 'removed');
  for (const patch of [{ error_code: 'not_found' }, { user: 'other' }, { post_id: '789' }, { deleted: false }, { from_snapshot: true }]) {
    assert.equal(classifyAnalyticsPresence(target, { status: 404, body: { ...body, ...patch } }).kind, 'unknown');
  }
});

test('missing comment counts and moderation flags stay distinct from explicit zero and false', () => {
  for (const provider of ['facebook', 'instagram', 'tiktok', 'x']) {
    const [sparse] = normalizeUnifiedComments(provider, [{ id: '4', message: 'body', text: 'body' }]);
    assert.equal(sparse.isHidden, null);
    assert.equal(sparse.isPinned, null);
    assert.equal(sparse.likeCount, null);
    assert.equal(sparse.replyCount, null);
    const [zero] = normalizeUnifiedComments(provider, [{ id: '4', hidden: false, like_count: 0, comment_count: 0, reply_count: 0 }]);
    assert.equal(zero.isHidden, false);
    assert.equal(zero.likeCount, 0);
    assert.equal(zero.replyCount, 0);
  }
});

test('metrics errors cannot masquerade as fresh empty snapshots', () => {
  const entry = { success: true, platform_post_id: '456', post_metrics: { views: 0 } };
  for (const patch of [{ post_metrics: {} }, { error_type: 'failed' }, { success: false }, { deleted: true },
    { pending: true }, { post_metrics_error: 'source temporarily unavailable' }]) {
    assert.equal(normalizePostAnalyticsResponse('tiktok', { platforms: { tiktok: { ...entry, ...patch } } }), null);
  }
  assert.equal(normalizePostAnalyticsResponse('tiktok', { platforms: { tiktok: entry } }).core.viewsCount, 0);
});

test('two distinct events for comments on the same version refresh the post twice and a duplicate does not', () => {
  const source = readFileSync(new URL('../../apps/web/src/composables/use-channel-refresh.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  let publish, unmount;
  const changes = [];
  const bus = { registerVisibilityTask: () => ({ stop() {} }), subscribe: (_type, fn) => { publish = fn; return () => {}; } };
  const result = {};
  compileFunction(outputText, ['require', 'exports'])(name => name === 'vue'
    ? { watch() {}, onMounted: fn => fn(), onUnmounted: fn => { unmount = fn; } }
    : { createRealtimeEventBus: () => bus }, result);
  result.useChannelRefresh(() => {}, event => changes.push(event));
  const data = { resourceType: 'publish_task', resourceId: taskId, version: 7, status: 'succeeded' };
  for (const id of ['event1', 'event2', 'event2']) publish({ id, data });
  publish({ id: 'old', data: { ...data, version: 6 } });
  assert.equal(changes.length, 2);
  unmount();
});

test('a contradictory profile creation response is checked by name without creating another profile', async () => {
  const calls = [];
  const client = accounts(async (_url, init) => {
    calls.push(init.method);
    return init.method === 'POST'
      ? Response.json({ success: true, profile: { username: 'other' } }, { status: 201 })
      : directory({});
  });
  assert.equal(await client.createProfile(profile), 'existing');
  assert.deepEqual(calls, ['POST', 'GET']);
  const confirmed = accounts(async () => Response.json({ success: true, profile: { username: profile } }, { status: 201 }));
  assert.equal(await confirmed.createProfile(profile), 'created');
});

test('cached account absence does not disconnect, and a failed pin change is not reported as success', async () => {
  const cached = accounts(async () => Response.json({ success: false, message: 'Profile not found' },
    { status: 404, headers: { Age: '9' } }));
  await assert.rejects(cached.inspectBindings(profile, ['facebook']), UploadPostAccountError);
  const failed = accounts(async () => Response.json({ success: false }));
  await assert.rejects(failed.clearFacebookPage(profile), UploadPostAccountError);
});

function statsFixture(provider, receipt, targetPatch = {}) {
  const target = { ...targetFor(provider), ...targetPatch };
  const saved = [], external = [];
  let current = target;
  const repo = {
    async getSyncTarget() { return current; },
    async getTaskAnalytics() { return { taskId, provider, status: 'succeeded', contentType: 'text' }; },
    async saveFacebookInsightsCache() { saved.push('fb'); },
    async saveXEngagementsCache() { saved.push('x'); },
    async reserveQuota() { return true; }, async settleQuota() {},
  };
  const fetch = async () => { external.push(1); return receipt(); };
  const service = new PostAnalyticsService(repo, { getFacebookInsights: fetch, getXEngagements: fetch,
    listComments: fetch, searchRecentXReplies: fetch },
    config, undefined, { run: async (_, operation) => operation({}) });
  return { target, saved, external, service, switch: () => { current = { ...current, bindingRevision: 'changed' }; },
    run: () => provider === 'facebook' ? service.syncFacebookInsights(actor, taskId)
      : service.syncXEngagements(actor, taskId, 'liking_users') };
}

for (const provider of ['facebook', 'x']) {
  test(provider + ' engagement cache cannot be refreshed under a disconnected or replaced binding', async () => {
    const good = envelope({ success: true, data: provider === 'x' ? [{ id: '55' }] : [{ name: 'post_media_view', values: [{ value: 3 }] }] });
    const offline = statsFixture(provider, () => good, { accountStatus: 'disconnected' });
    await assert.rejects(offline.run(), error => error.getResponse().error.code === 'ACCOUNT_NOT_CONNECTED');
    assert.deepEqual(offline.external, []);
    const changed = statsFixture(provider, () => { changed.switch(); return good; });
    await assert.rejects(changed.run());
    assert.deepEqual(changed.saved, []);
    const ok = statsFixture(provider, () => good);
    await ok.run();
    assert.equal(ok.saved.length, 1);
  });

  test(provider + ' engagement failures cannot become successful empty or foreign cached pages', async () => {
    const data = provider === 'x' ? [{ id: '88' }] : [{ name: 'post_media_view', values: [{ value: 9 }] }];
    for (const res of [envelope({ success: false, data }), envelope({ success: true }), envelope({ error_code: 'bad', data }),
      envelope({ success: true, post_id: '88', data }), { ...envelope({ success: true, data }), fromCache: true }]) {
      const f = statsFixture(provider, () => res);
      await assert.rejects(f.run());
      assert.equal(f.saved.length, 0);
    }
  });

  test(provider + ' failed, cached or wrong-target comment snapshots do not advance the cursor', async () => {
    const data = provider === 'x' ? { data: [{ id: '888' }] } : { comments: [{ id: '123_999' }] };
    for (const res of [envelope({ ...data, success: false }), envelope({ ...data, post_id: '999' }),
      { ...envelope(data), fromCache: true }, envelope({ ...data, profile_username: 'other' })]) {
      const f = statsFixture(provider, () => res);
      const result = await f.service.fetchCommentsPageFromUpstream(f.target);
      assert.equal(result.kind, 'error');
    }
  });
}

test('a reply whose parent differs from the requested comment cannot be attributed to it', async () => {
  const f = statsFixture('facebook', () => envelope({
    success: true, comments: [{ id: '123_88', message: 'other thread', parent: { id: '123_99' } }],
  }));
  assert.deepEqual(await f.service.fetchRepliesPages(f.target, '123_77'), []);
});

test('a cached or contradictory 404 never releases a profile or disconnects a current account', async () => {
  for (const patch of [{ from_snapshot: true }, { served_from: 'snapshot' }, { error_code: 'UNAVAILABLE' },
    { profile_username: 'other' }, { fromCache: true }, { pending: true }]) {
    const client = accounts(async () => Response.json({ success: false, message: 'Profile not found', ...patch }, { status: 404 }));
    await assert.rejects(client.inspectBindings(profile, ['instagram']), UploadPostAccountError);
    await assert.rejects(client.deleteProfile(profile), UploadPostAccountError);
  }
});

test('Facebook and LinkedIn snapshots never grant a publish destination', async () => {
  for (const provider of ['facebook', 'linkedin']) {
    for (const patch of [{ from_snapshot: true }, { served_from: 'snapshot' }, { profile_username: 'other' }]) {
      const client = accounts(async url => url.pathname.endsWith('-page')
        ? Response.json({ success: true, selected_page_id: '123', pages: [{ id: '123', name: 'Page' }], ...patch })
        : directory({ [provider]: { id: '123' } }));
      assert.equal((await client.inspectBindings(profile, [provider])).get(provider), 'unknown');
      await assert.rejects(client.destinationCandidates(profile, provider, undefined, true), UploadPostAccountError);
    }
  }
});

test('cached, past and contradictory metrics are not fresh evidence of platform identity', () => {
  const target = { provider: 'tiktok', requestId, profile, publishedAt: new Date(Date.now() - 60_000), publication: publication('tiktok'),
    canConfirmPostId: true, syncPostId: null, publishedPostId: null };
  const entry = { success: true, platform_post_id: '456', post_metrics_source: 'platform_api', post_metrics: { views: 2 } };
  const good = { success: true, post: { request_id: requestId, profile_username: profile }, platforms: { tiktok: entry } };
  for (const patch of [{ fromSnapshot: true }, { from_cache: true }, { fromCache: true }, { asOf: 'invalid' },
    { as_of: new Date(Date.now() + 86_400_000).toISOString() },
    { post: { ...good.post, deleted: true } }, { post: { ...good.post, from_snapshot: true } },
    { platforms: { tiktok: { ...entry, post: { id: '456', pending: true } } } }]) {
    assert.equal(resolveMetricsPostIdentity(envelope({ ...good, ...patch }), target), null);
  }
  const old = new Date(Date.now() - 86_400_000);
  const mixed = { ...good, as_of: old.toISOString(), platforms: { tiktok: { ...entry, as_of: new Date().toISOString() } } };
  assert.equal(normalizePostAnalyticsResponse('tiktok', mixed).asOf.getTime(), old.getTime());
});

test('a cached engagement envelope, nested removal, or different original request cannot refresh the read model', async () => {
  for (const provider of ['facebook', 'x']) {
    const data = provider === 'x' ? [{ id: '88' }] : [{ name: 'post_media_view', values: [{ value: 1 }] }];
    for (const patch of [{ fromCache: true }, { from_cache: true }, { post: { deleted: true } }, { request_id: 'other' }]) {
      const f = statsFixture(provider, () => envelope({ success: true, data, ...patch }));
      await assert.rejects(f.run());
      assert.equal(f.saved.length, 0);
    }
  }
});

test('webhooks with conflicting post or request identifiers, or invalid measurement times, never project', async () => {
  const target = targetFor('facebook');
  const writes = [];
  const hooks = new UploadPostWebhookService({
    findTaskByUpstreamPost: async () => target, getSyncTarget: async () => target,
    applyWebhookAnalytics: async row => { writes.push(row); return 'processed'; },
    applyWebhookComment: async row => { writes.push(row); return 'processed'; },
  }, config, null);
  const shared = { platform: 'facebook', profile_username: profile, request_id: requestId, post: { id: '123_456' } };
  const metrics = { ...shared, platform_post_id: '123_456', metrics: { likes: 2 } };
  for (const patch of [{ as_of: 'invalid' }, { post: { id: '999' } }, { request_id: 'another' }, { fromCache: true }]) {
    assert.equal((await hooks.handlePostAnalyticsUpdated('facebook', { ...metrics, ...patch }, randomUUID())).status, 'ignored');
  }
  const reply = { ...shared, comment: { id: '123_77', text: 'synthetic' } };
  for (const patch of [{ request_id: 'other' }, { comment: { ...reply.comment, post_id: '123_789' } }]) {
    assert.equal((await hooks.handleCommentReceived('facebook', { ...reply, ...patch }, randomUUID())).status, 'ignored');
  }
  assert.equal(writes.length, 0);
  assert.equal((await hooks.handlePostAnalyticsUpdated('facebook', metrics, randomUUID())).status, 'processed');
  assert.equal((await hooks.handleCommentReceived('facebook', reply, randomUUID())).status, 'processed');
  assert.deepEqual(writes.map(row => row.upstreamRequestId), [requestId, requestId]);
});

test('a legacy TikTok upload handle cannot be immediately reclaimed as a due comment task', async () => {
  const target = { ...targetFor('tiktok'), upstreamPostId: null, syncStatePostId: null, leaseToken: randomUUID(),
    temporaryPostId: 'v_pub_file~v2.123456' };
  const marks = [];
  const service = new PostAnalyticsService({
    markSyncFailure: async row => marks.push(row),
    releaseLease: async () => assert.fail('release alone would immediately re-queue the temporary handle'),
  }, {}, config);
  assert.equal((await service.syncTaskComments(target)).ok, false);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].nextRetryAt, null);
  assert.equal(marks[0].leaseToken, target.leaseToken);
});

test('stale engagement snapshots, wrong-post comments and conflicting per-item request IDs are rejected', async () => {
  for (const platform of ['facebook', 'x']) {
    const f = statsFixture(platform, () => envelope({ success: true, as_of: new Date(Date.now() - 86_400_000).toISOString(),
      data: platform === 'x' ? [{ id: '76' }] : [{ name: 'post_media_view', values: [{ value: 1 }] }] }));
    await assert.rejects(f.run());
    assert.equal(f.saved.length, 0);
  }
  for (const patch of [{ post_id: '123_888' }, { request_id: 'other' }, { post: { id: '123_999' } },
    { profile_username: 'wrong' }, { from_cache: true }, { as_of: 'n/a' }]) {
    const f = statsFixture('facebook', () => envelope({
      post_id: '123_456', comments: [{ id: '123_33', is_hidden: false, ...patch }],
    }));
    assert.equal((await f.service.fetchCommentsPageFromUpstream(f.target)).kind, 'error');
  }
});

test('a measurement predating publication cannot confirm an upload handle, even with the right request ID', async () => {
  const body = { success: true, post: { request_id: requestId, profile_username: profile },
    platforms: { tiktok: { success: true, platform_post_id: '456', post_metrics_source: 'platform_api', post_metrics: { views: 2 } } } };
  const target = { ...targetFor('tiktok'), upstreamPostId: null, publishedPostId: null, syncStatePostId: null,
    temporaryPostId: 'v_pub_file~test', canConfirmPostId: true, publishedAt: new Date(Date.now() - 60_000) };
  const api = { getPostAnalyticsByRequestId: async () => envelope({ ...body, as_of: new Date(Date.now() - 86_400_000).toISOString() }) };
  const service = new PostAnalyticsService({}, api, config);
  assert.equal((await service.fetchMetricsFromUpstream(target)).kind, 'error');
  api.getPostAnalyticsByRequestId = async () => envelope(body);
  assert.equal((await service.fetchMetricsFromUpstream(target)).confirmedPostId, true);
});

test('webhook delivery time never overwrites the nested measurement time', async () => {
  const target = { ...targetFor('facebook'), publishedAt: new Date(Date.now() - 7200_000) };
  const old = new Date(Date.now() - 3600_000);
  let projected;
  const hooks = new UploadPostWebhookService({
    findTaskByUpstreamPost: async () => target, getSyncTarget: async () => target,
    applyWebhookAnalytics: async row => { projected = row; return 'processed'; },
  }, config, null);
  await hooks.handlePostAnalyticsUpdated('facebook', {
    post: { id: '123_456', as_of: old.toISOString() }, platform_post_id: '123_456', profile_username: profile,
    request_id: requestId, created_at: new Date().toISOString(), metrics: { likes: 1 },
  }, randomUUID());
  assert.equal(projected.asOf.getTime(), old.getTime());
});

test('only the Web module subscribes to channel events, once per connection, and disposal stops delivery', async t => {
  const require = createRequire(import.meta.url);
  const { ChannelsModule } = require('../../apps/server/dist/channels/channels.module.js');
  const { ChannelEventsModule } = require('../../apps/server/dist/channels/events/channel-events.module.js');
  const { ChannelEventSubscriber } = require('../../apps/server/dist/channels/events/channel-event-subscriber.service.js');
  const { channelEventTopic } = require('../../apps/server/dist/channels/events/channel-event.js');
  const publisher = require('../../apps/server/dist/channels/events/channel-event-publisher.service.js');
  const connection = new EventEmitter();
  const subscribed = [];
  const received = [];
  let stopped = false;
  connection.subscribe = async topic => { subscribed.push(topic); return 1; };
  connection.disconnect = () => { stopped = true; };
  t.mock.method(publisher, 'channelRedisConnection', () => connection);
  const subscriber = new ChannelEventSubscriber({ redisUrl: 'fixture' }, {
    publishChannel: (...args) => received.push(args),
  });
  try {
    const channelProviders = Reflect.getMetadata('providers', ChannelEventsModule);
    assert.deepEqual(channelProviders.map(p => p.name).sort(), ['ChannelChanges', 'ChannelEventPublisher']);
    assert.equal(Reflect.getMetadata('providers', ChannelsModule).filter(p => p === ChannelEventSubscriber).length, 1);
    assert.equal(subscribed.length, 0);
    const change = { resourceId: taskId, resourceType: 'publish_task', version: 3, status: 'succeeded' };
    for (const round of [1, 2]) {
      connection.emit('ready');
      await nextTurn();
      assert.equal(subscribed.length, round);
      const eventId = randomUUID();
      const raw = JSON.stringify({ ...change, workspaceId, eventId });
      connection.emit('message', 'unrelated', raw);
      connection.emit('message', channelEventTopic, '{}');
      connection.emit('message', channelEventTopic, raw);
      assert.equal(received.length, round);
      assert.deepEqual(received.at(-1), [workspaceId, eventId, change]);
      connection.emit('close');
    }
    assert.deepEqual(subscribed, [channelEventTopic, channelEventTopic]);
  } finally { subscriber.onModuleDestroy(); }
  assert.equal(stopped, true);
  assert.equal(connection.listenerCount('ready') + connection.listenerCount('message'), 0);
});

test('a rejected subscription is retried while connected and a reconnect supersedes the old retry', async t => {
  const require = createRequire(import.meta.url);
  const { ChannelEventSubscriber } = require('../../apps/server/dist/channels/events/channel-event-subscriber.service.js');
  const publisher = require('../../apps/server/dist/channels/events/channel-event-publisher.service.js');
  const connection = new EventEmitter();
  t.mock.timers.enable({ apis: ['setInterval'] });
  let count = 0;
  connection.subscribe = async () => {
    ++count;
    if (count !== 2) throw new Error('temporary unavailability');
    return 1;
  };
  connection.disconnect = () => {};
  t.mock.method(publisher, 'channelRedisConnection', () => connection);
  const sub = new ChannelEventSubscriber({ redisUrl: 'fixture' }, {});
  try {
    connection.emit('ready');
    await nextTurn();
    assert.equal(count, 1);
    t.mock.timers.tick(30_000);
    await nextTurn();
    assert.equal(count, 2);
    connection.emit('close');
    connection.emit('ready');
    await nextTurn();
    assert.equal(count, 3);
    connection.emit('close');
    t.mock.timers.tick(30_000);
    await nextTurn();
    assert.equal(count, 3);
    connection.emit('ready');
    await nextTurn();
    assert.equal(count, 4);
  } finally { sub.onModuleDestroy(); }
  t.mock.timers.tick(30_000);
  await nextTurn();
  assert.equal(count, 4);
});
