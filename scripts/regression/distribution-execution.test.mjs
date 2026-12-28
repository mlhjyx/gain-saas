import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { decryptPii, encryptPii, parsePiiKeyring } from '../../apps/server/dist/shared/pii-crypto.js';
import { destinationPurpose } from '../../apps/server/dist/channels/accounts/channel-account.models.js';
import { PUBLISH_FORM_CONTENT_TYPES } from '../../apps/server/dist/channels/publishing/publish-batch-policy.js';
import { PublishExecutionRegistry } from '../../apps/server/dist/channels/publishing/publish-execution.registry.js';
import { PublishResultRepository } from '../../apps/server/dist/channels/publishing/publish-result.repository.js';
import { classifyUnpublishResponse, PublishResultService } from '../../apps/server/dist/channels/publishing/publish-result.service.js';
import { PublishWorker } from '../../apps/server/dist/channels/publishing/publish-worker.service.js';
import { PublishingSubmissionService } from '../../apps/server/dist/channels/submission/publishing-submission.service.js';
import { WorkspaceSubmissionGate } from '../../apps/server/dist/channels/submission/workspace-submission-gate.js';

const legacyKey = '72'.repeat(32);
const keys = parsePiiKeyring(null, legacyKey);
const workspaceId = randomUUID();
const actorId = randomUUID();
const requestId = randomUUID();
const profile = 'gainos_test_publishing';
const signal = new AbortController().signal;
const registry = new PublishExecutionRegistry({
  publishingCrypto: { legacyKey }, uploadPost: { apiKey: 'test-only', baseUrl: 'https://mock.invalid' },
});
const posts = {
  facebook: { facebook_page_id: '123', platform_post_id: '123_456', post_url: 'https://facebook.com/123/posts/456' },
  x: { platform_post_id: '456', post_url: 'https://x.com/test/status/456' },
  instagram: { platform_post_id: '456', post_url: 'https://instagram.com/p/abcde/' },
  tiktok: { platform_post_id: '456', post_url: 'https://www.tiktok.com/@test/video/456' },
  linkedin: { target_linkedin_page_id: '123', platform_post_id: 'urn:li:share:456' },
};

function workFor(provider) {
  const route = registry.routes().find(item => item.provider === provider);
  assert.ok(route);
  return {
    ...route, workspaceId, actorId, accountId: randomUUID(), taskId: randomUUID(), attemptId: requestId,
    createdAt: new Date('2026-01-10T00:00:00Z'), workerId: 'test', accountLeaseId: randomUUID(),
    body: 'New collection', remainingMs: 30_000, platformOptions: {}, contentType: 'text',
    frozenTarget: {
      authorizationId: randomUUID(), upstreamProfileUsername: profile,
      destinationRefCiphertext: encryptPii(keys, workspaceId,
        JSON.stringify({ provider, destinationRef: '123' }), destinationPurpose(provider)),
    },
  };
}

function inspectWith(t, provider) {
  const work = workFor(provider);
  const execution = registry.find(work);
  let reply;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.pathname, '/api/uploadposts/status');
    assert.equal(init.method, 'GET');
    assert.equal(url.searchParams.get('request_id'), requestId);
    return reply;
  });
  return (entry = {}, envelope = {}, status = 200) => {
    const row = { platform: provider, success: true, ...posts[provider], ...entry };
    reply = Response.json({ request_id: requestId, status: 'completed', results: [row], ...envelope }, { status });
    return execution.inspectResult({ workspaceId, requestId, frozenTarget: work.frozenTarget }, signal);
  };
}

test('Every supported form preserves the target, original request and selected media on immediate completion', async () => {
  const forms = Object.entries(PUBLISH_FORM_CONTENT_TYPES);
  assert.equal(forms.length, 13);
  for (const [form, contentType] of forms) {
    const provider = form.split('_')[0];
    const options = provider === 'tiktok' ? { form, privacyLevel: 'SELF_ONLY', disableComment: true } : { form };
    const work = { ...workFor(provider), contentType, platformOptions: options };
    const image = { mimeType: 'image/jpeg', bytes: Buffer.alloc(1024), width: 1080, height: 1080 };
    const video = { mimeType: 'video/mp4', byteLength: 1024, durationMs: 15_000, width: 1080, height: 1920 };
    const assets = contentType === 'text' ? [] : [{
      objectId: randomUUID(), order: 1, sha256Hex: 'b'.repeat(64), byteLength: 1024,
      ...(contentType === 'video' ? { ...video, role: 'video' } : { ...image, role: 'image' }),
    }];
    const method = contentType === 'video' ? 'submitVideo' :
      contentType === 'photos' && provider !== 'facebook' ? 'submitPhotos' : 'submit';
    let postsSent = 0;
    const client = {
      status: async () => assert.fail('a complete response needs no additional status request'),
      [method]: async (id, fields, media) => {
        postsSent++;
        assert.equal(id, work.attemptId);
        assert.equal(fields.user, profile);
        assert.equal(fields['platform[]'], provider);
        assert.equal(fields.async_upload, 'true');
        assert.equal(fields.linkedin_description ?? fields.title, work.body);
        if (provider === 'facebook') assert.equal(fields.facebook_page_id, '123');
        if (provider === 'linkedin') assert.equal(fields.target_linkedin_page_id, '123');
        if (provider === 'tiktok') {
          assert.equal(fields.privacy_level, 'SELF_ONLY');
          assert.equal(fields.disable_comment, 'true');
          assert.equal(fields.disable_inbox_fallback, 'true');
          if (contentType === 'photos') assert.equal(fields.disable_duet, undefined);
        }
        const expected = contentType === 'text' ? undefined : contentType === 'video' ? video : image;
        assert.equal(Array.isArray(media) ? media[0] : media, expected);
        const result = { success: true, ...posts[provider] };
        return { status: 200, body: { request_id: id, status: 'completed', results: { [provider]: result } } };
      },
    };
    const Executor = registry.find(work).constructor;
    const execution = new Executor(client, keys, {});
    execution.validate(work, assets);
    const prepared = execution.prepare(work, contentType === 'photos' ? [image] : [], contentType === 'video' ? video : undefined);
    assert.equal((await prepared.submit(randomUUID(), signal)).kind, 'result_unknown', form);
    assert.equal((await prepared.submit(requestId, signal)).kind, 'succeeded', form);
    assert.equal(postsSent, 1, form);
  }
});

for (const provider of Object.keys(posts)) {
  test(provider + ' confirms only a final receipt for the frozen profile and original request', async t => {
    const inspect = inspectWith(t, provider);
    assert.equal((await inspect()).kind, 'succeeded');
    assert.equal((await inspect({}, { status: 'processing' })).kind, 'pending');
    for (const [entry, body] of [
      [{ request_id: randomUUID() }], [{ profile_username: 'different' }], [{}, { profile_username: 'different' }],
      [{}, { request_id: randomUUID() }], [{}, { success: false }], [{ status: 'failed' }], [{ error_code: 'rejected' }],
      [{}, { results: [{ platform: provider, success: true, ...posts[provider] }, { platform: 'other' }] }],
      [{ success: false, status: 'retryable' }], [{ success: undefined }, { published: true }],
    ]) assert.equal((await inspect(entry, body)).kind, 'result_unknown', JSON.stringify([entry, body]));
    for (const status of [401, 404, 429]) assert.equal((await inspect({}, {}, status)).kind, 'result_unknown');
  });
}

test('TikTok lookup failures are not publish refusals, and delayed IDs stay eligible for original-request sync', async t => {
  const inspect = inspectWith(t, 'tiktok');
  assert.equal((await inspect({}, { status: 'not_found' }, 404)).kind, 'result_unknown');
  assert.equal((await inspect({ fallback_to_inbox: true })).errorCode, 'TIKTOK_INBOX_FALLBACK_REJECTED');
  const result = await inspect({ platform_post_id: 'v_pub_file~123', post_url: null });
  assert.equal(result.kind, 'succeeded');
  assert.equal(result.publicUrl, null);
  assert.equal(decryptPii(keys, workspaceId, result.referenceCiphertext, 'channels:publishing:result'), 'tiktok:' + requestId);
});

test('Native post references agree with the link and the selected Facebook Page', async t => {
  for (const [provider, patch] of [
    ['facebook', { platform_post_id: '789_456' }], ['facebook', { post_url: 'https://facebook.com/789/posts/456' }],
    ['x', { post_id: '789' }], ['x', { post_url: 'https://x.com/test/status/789' }],
    ['x', { post_url: null, post_link: 'https://x.com/test/status/789' }],
    ['tiktok', { platform_post_id: '789' }], ['instagram', { media_id: '789' }],
  ]) {
    const inspect = inspectWith(t, provider);
    assert.equal((await inspect(patch)).kind, 'result_unknown', JSON.stringify(patch));
    t.mock.restoreAll();
  }
});

test('Grouped history only checks matching published targets on the selected page', async () => {
  const matches = { taskId: randomUUID(), provider: 'facebook', status: 'succeeded', matchesFilter: true };
  const items = [matches, { ...matches, provider: 'x', taskId: randomUUID(), matchesFilter: false }];
  const calls = [];
  const results = new PublishResultService({ list: async () => ({ items }) }, {}, {}, null, null, null, {
    checkPresence: async (_, ids) => { calls.push(ids); return { checked: ids.length, removed: 0, unknown: 0 }; },
  });
  await results.checkPresence({ workspaceId, userId: actorId }, { groupBy: 'batch', provider: 'facebook' });
  assert.deepEqual(calls, [[matches.taskId]]);
});

test('A paused or reinstated author cannot submit an older job, including one without evidence', async () => {
  const work = workFor('x');
  const calls = [];
  const main = {
    workspace: { findUnique: async () => ({ status: 'ACTIVE' }) }, $executeRaw: async () => {},
    $queryRaw: async (sql, ...args) => {
      calls.push(['authority', args.includes(actorId), args.includes(work.createdAt), /FOR SHARE OF m,u,w/.test(sql.join(''))]);
      return [{ valid: false }];
    },
  };
  const db = { transaction: async () => {
    calls.push('unexpected channel transaction');
    return { status: 'denied', reason: 'publishing_disabled' };
  } };
  const gate = new WorkspaceSubmissionGate({ withWorkspace: async (_, callback) => callback(main) }, db);
  const worker = new PublishWorker(
    { verify: async () => {} },
    {
      recoverNextExpired: async () => {}, claimNext: async () => work,
      assets: async () => [], startPreparingMedia: async () => true, isPublishQuotaPaused: async () => false,
      finishUnsubmitted: async (_, state, reason) => calls.push([state, reason]),
    },
    { find: route => registry.find(route), routes: () => registry.routes(), verifyFrozenTarget: async () => {} },
    { configured: true }, new PublishingSubmissionService(gate, db), { task: () => {} },
    { submissionDatabaseConfigured: true, worker: { heartbeatMs: 20_000 } },
  );
  await worker.tick('test', signal);
  assert.deepEqual(calls, [['authority', true, true, true], ['action_required', 'PUBLISH_ACTOR_REAUTH_REQUIRED']]);
});

test('A lost response after the submission marker never requeues a post', async () => {
  const work = workFor('x');
  const calls = [];
  const repository = {
    recoverNextExpired: async () => {}, claimNext: async () => work, assets: async () => [],
    startPreparingMedia: async () => true, isPublishQuotaPaused: async () => false,
    finishUnsubmitted: async () => assert.fail('a marked task cannot be retried'),
    finishSubmitted: async (_, outcome) => calls.push(outcome.kind),
  };
  const execution = {
    validate: () => {},
    prepare: () => ({ submit: async id => { calls.push(id); throw new Error('response lost'); } }),
  };
  const worker = new PublishWorker(
    { verify: async () => {} }, repository, {
      find: () => execution, routes: () => registry.routes(),
      verifyFrozenTarget: async () => calls.push('profile verified'),
    }, { configured: true },
    { markStarted: async () => {
      calls.push('marker');
      return { status: 'granted', value: { upstreamRequestId: requestId } };
    } },
    { task: () => {} }, { submissionDatabaseConfigured: true, worker: { heartbeatMs: 20_000 } },
  );
  await worker.tick('test', signal);
  assert.deepEqual(calls, ['profile verified', 'marker', requestId, 'result_unknown']);
});

test('A failed remote delete notifies other sessions after both committed transitions', async () => {
  const id = randomUUID();
  let state;
  const updates = [];
  const results = new PublishResultService({
    beginDeleteTask: async () => {
      state = 'deleting';
      return { kind: 'ready', target: { provider: 'x', profileUsername: profile, upstreamPostId: '456', deletingVersion: 9 } };
    },
    failDeleteTask: async (_, space, task, error, version) => {
      assert.deepEqual([space, task, error, version], [workspaceId, id, 'UPSTREAM_UNAVAILABLE', 9]);
      state = 'delete_failed';
      return true;
    },
  }, { run: async (_, write) => write({}, { actorRole: 'member' }) }, {}, {
    unpublishPost: async () => ({ status: 404, body: { success: false } }),
  }, null, null, null, { task: (space, task) => updates.push([space, task, state]) });
  await assert.rejects(results.deletePost({ workspaceId, userId: actorId }, id),
    error => error.getResponse().error.code === 'UPSTREAM_UNAVAILABLE');
  assert.deepEqual(updates, [[workspaceId, id, 'deleting'], [workspaceId, id, 'delete_failed']]);
});

test('Delete uses the original profile and verified submission, even if sync metadata changes', async () => {
  const row = {
    id: randomUUID(), actor_id: actorId, provider: 'x', status: 'succeeded', delete_state: null,
    frozen_target: workFor('x').frozenTarget, mapped_profile: profile,
    upstream_request_id: requestId, sync_request_id: requestId, upstream_post_id: '456',
    result_reference_ciphertext: encryptPii(keys, workspaceId, 'x:456', 'channels:publishing:result'),
    result_public_url: posts.x.post_url,
  };
  const repository = new PublishResultRepository({ hasMigration: async () => true }, { requireKeyring: () => keys });
  let writes = 0;
  const attempt = patch => repository.beginDeleteTask({
    query: async sql => {
      if (sql.includes('FOR UPDATE OF task')) return { rows: [{ ...row, ...patch }] };
      assert.match(sql, /SET delete_state = 'deleting'/);
      writes++;
      return { rows: [{ resource_version: '9' }] };
    },
  }, workspaceId, row.id, actorId, false);
  for (const patch of [{ mapped_profile: 'other' }, { upstream_request_id: null }, { sync_request_id: randomUUID() }]) {
    await assert.rejects(attempt(patch), error => error.getResponse().error.code === 'DELETE_IDENTITY_CHANGED');
  }
  assert.equal(writes, 0);
  assert.equal((await attempt({})).target.upstreamPostId, '456');
  assert.equal(writes, 1);
});

for (const [provider, entry, envelope] of [
  ['x', { platform_post_id: undefined }, { post_url: 'https://x.com/test/status/789' }],
  ['instagram', {}, { post_url: 'https://instagram.com/p/other/' }],
  ['linkedin', { post_url: 'https://www.linkedin.com/feed/update/urn:li:share:789/' }, {}],
  ['tiktok', { publish_id: 'v_inbox_file~12345' }, {}],
]) {
  test(provider + ' treats a conflicting link or inbox handle as unconfirmed', async t => {
    const inspect = inspectWith(t, provider);
    assert.equal((await inspect(entry, envelope)).kind, 'result_unknown');
    assert.equal((await inspect()).kind, 'succeeded');
  });
}

test('LinkedIn history must agree on post identity within the row and across receipts', async t => {
  const work = workFor('linkedin');
  const execution = registry.find(work);
  const row = {
    ...posts.linkedin, platform: 'linkedin', success: true, request_id: requestId, profile_username: profile,
  };
  let patch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, 'GET');
    if (url.pathname.endsWith('/status')) return Response.json({
      request_id: requestId, status: 'completed', results: [{ ...row, target_linkedin_page_id: undefined }],
    });
    assert.equal(url.pathname, '/api/uploadposts/history');
    return Response.json({ history: [{ ...row, ...patch }], total: 1 });
  });
  const inspect = () => execution.inspectResult({ workspaceId, requestId, frozenTarget: work.frozenTarget }, signal);
  for (patch of [{ post_id: 'urn:li:share:789' }, { post_url: 'https://www.linkedin.com/feed/update/urn:li:share:789/' }]) {
    assert.equal((await inspect()).kind, 'result_unknown');
  }
  patch = { post_id: row.platform_post_id, post_url: 'https://www.linkedin.com/feed/update/urn:li:share:456/' };
  assert.equal((await inspect()).kind, 'succeeded');
});

for (const patch of [
  { pending: true }, { error_type: 'failed', error_message: 'Publish failed' }, { deleted: true },
  { success: false, status: 'processing' },
]) {
  test('Contradictory X receipt stays unknown with ' + JSON.stringify(patch), async t => {
    const inspect = inspectWith(t, 'x');
    assert.equal((await inspect(patch)).kind, 'result_unknown');
    assert.equal((await inspect({}, patch)).kind, 'result_unknown');
  });
}

test('An apparent deletion with a retry hint does not become a definitive refusal', () => {
  for (const [status, data] of [
    [503, { error_code: 'x_rate_limited' }], [200, { success: true, reauth_required: true }],
    [429, { deleted: true }], [403, { pending: true }],
  ]) {
    const result = classifyUnpublishResponse(status, data);
    assert.equal(result.kind, 'failed');
    assert.equal(result.code, 'UPSTREAM_UNAVAILABLE');
  }
  assert.equal(classifyUnpublishResponse(429, { success: false }).code, 'UPSTREAM_RATE_LIMITED');
  assert.equal(classifyUnpublishResponse(200, { success: true }).kind, 'deleted');
});

function deletionFixture(send) {
  const row = {
    id: randomUUID(), actor_id: actorId, provider: 'x', status: 'succeeded', delete_state: null,
    frozen_target: workFor('x').frozenTarget, mapped_profile: profile, upstream_request_id: requestId,
    result_reference_ciphertext: encryptPii(keys, workspaceId, 'x:456', 'channels:publishing:result'),
    result_public_url: posts.x.post_url,
  };
  let writes = 0;
  const client = {
    query: async (sql, values) => {
      if (sql.includes('FOR UPDATE OF task')) return { rows: [{ ...row }] };
      if (sql.includes("SET delete_state = 'deleting'")) {
        row.delete_state = 'deleting';
        return { rows: [{ resource_version: '9' }] };
      }
      assert.match(sql, /SET delete_state = 'delete_failed'/);
      row.delete_state = 'delete_failed';
      row.delete_error_code = values[2];
      return { rowCount: 1 };
    },
  };
  const repository = new PublishResultRepository({ hasMigration: async () => true }, { requireKeyring: () => keys });
  const service = new PublishResultService(repository, { run: async (_, op) => op(client, { actorRole: 'member' }) },
    {}, { unpublishPost: async () => { writes++; return send(); } });
  const remove = () => service.deletePost({ workspaceId, userId: actorId }, row.id);
  const code = async () => {
    try { await remove(); return 'unexpected success'; } catch (error) { return error.getResponse().error.code; }
  };
  return { row, code, get writes() { return writes; } };
}

test('Unconfirmed deletion and stale in-flight deletion cannot replay a write', async () => {
  const fixture = deletionFixture(() => { throw new Error('response lost after write'); });
  const { row, code } = fixture;
  const results = [await code(), await code()];
  for (const legacy of ['UPSTREAM_UNAVAILABLE', 'UPSTREAM_RESPONSE_TOO_LARGE']) {
    row.delete_error_code = legacy;
    results.push(await code());
  }
  Object.assign(row, {
    delete_state: 'deleting', delete_error_code: null, delete_interrupted: true, updated_at: new Date(Date.now() - 60_000),
  });
  results.push(await code());
  assert.equal(fixture.writes, 1);
  assert.deepEqual(results, Array(5).fill('DELETE_RESULT_UNKNOWN'));
  assert.equal(row.delete_state, 'deleting');
});

for (const [status, body] of [
  [202, { status: 'processing', reauth_required: true }],
  [200, { status: 'deleted', error_code: 'x_rate_limited' }],
  [202, { success: false, error_code: 'facebook_rate_limited' }],
  [403, { status: 'pending', error_code: 'x_reauth_required' }],
  [429, { message: 'Post deleted successfully' }],
  [401, { status: 'completed', success: false }],
  [403, { accepted: true, success: false }],
  [429, { deletedAt: '2026-12-25T12:00:00Z', success: false }],
  [403, { inProgress: true, success: false }],
]) {
  test('No second delete after ambiguous HTTP ' + status + ' ' + JSON.stringify(body), async () => {
    const fixture = deletionFixture(() => ({ status, body }));
    const errors = [await fixture.code(), await fixture.code()];
    assert.equal(fixture.writes, 1);
    assert.deepEqual(errors, ['DELETE_RESULT_UNKNOWN', 'DELETE_RESULT_UNKNOWN']);
  });
}

test('Definitive delete refusal does not block a new manual request', async () => {
  const fixture = deletionFixture(() => ({ status: 403, body: { success: false } }));
  assert.equal(await fixture.code(), 'UPSTREAM_ACTION_FORBIDDEN');
  assert.equal(await fixture.code(), 'UPSTREAM_ACTION_FORBIDDEN');
  assert.equal(fixture.writes, 2);
});

for (const patch of [
  { request_id: randomUUID() }, { profile_username: 'other' }, { target_linkedin_page_id: '999' },
  { pending: true }, { deleted: true }, { error_type: 'failed', error_message: 'Publish failed' },
]) {
  test('A matching LinkedIn history row cannot override envelope ' + Object.keys(patch)[0], async () => {
    const work = workFor('linkedin');
    const Executor = registry.find(work).constructor;
    const row = { ...posts.linkedin, platform: 'linkedin', success: true, request_id: requestId, profile_username: profile };
    let envelope = {};
    const checker = new Executor({
      status: async () => ({ status: 200, body: {
        request_id: requestId, status: 'completed', results: [{ ...row, target_linkedin_page_id: undefined }],
      } }),
      linkedinHistory: async () => ({ status: 200, body: { history: [row], total: 1, ...envelope } }),
    }, keys, {});
    const inspect = () => checker.inspectResult({ workspaceId, requestId, frozenTarget: work.frozenTarget }, signal);
    assert.equal((await inspect()).kind, 'succeeded');
    envelope = patch;
    assert.equal((await inspect()).kind, 'result_unknown');
  });
}

for (const provider of Object.keys(posts)) {
  test(provider + ' interprets native IDs and permalinks consistently regardless of field or level', async t => {
    const inspect = inspectWith(t, provider);
    const id = posts[provider].platform_post_id;
    const link = posts[provider].post_url ?? 'https://www.linkedin.com/feed/update/urn:li:share:456/';
    const ids = ['platform_post_id', 'post_id', 'platformPostId', 'postId'];
    if (provider === 'instagram') ids.push('media_id', 'mediaId');
    for (const attr of ids) {
      const result = await inspect({ platform_post_id: undefined, post_url: link }, { [attr]: id });
      assert.equal(result.kind, 'succeeded', attr);
      assert.equal(decryptPii(keys, workspaceId, result.referenceCiphertext, 'channels:publishing:result'), provider + ':' + id);
      assert.equal((await inspect({}, { [attr]: '789' })).kind, 'result_unknown', attr);
    }
    for (const attr of ['url', 'post_url', 'post_link', 'permalink_url', 'permalink', 'postUrl', 'permalinkUrl', 'postLink']) {
      for (const outer of [true, false]) {
        const field = { [attr]: link };
        const entry = { post_url: undefined, ...(outer ? {} : field) };
        const envelope = outer ? field : {};
        const result = await inspect(entry, envelope);
        assert.equal(result.kind, 'succeeded', attr);
        assert.equal(result.publicUrl, link, attr);
        assert.equal((await inspect({ ...entry, success: false }, envelope)).kind, 'result_unknown', attr);
        assert.equal((await inspect({ ...entry, success: false, platform_post_id: undefined }, envelope)).kind,
          'result_unknown', attr);
      }
    }
    assert.equal((await inspect({ success: false, post_url: undefined })).kind, 'result_unknown');
    assert.equal((await inspect({ success: false, platform_post_id: undefined, post_url: undefined })).kind, 'failed');
  });

  test(provider + ' rejects conflicting outcome signals on either level of a successful response', async t => {
    const inspect = inspectWith(t, provider);
    for (const conflict of [
      { errorMessage: 'Failed' }, { errorCode: 'failure' }, { errorType: 'failed' }, { failed: true },
      { inProgress: true }, { deletedAt: '2026-12-25T12:00:00Z' }, { skipped: true }, { reauth_required: true },
    ]) {
      assert.equal((await inspect(conflict)).kind, 'result_unknown', JSON.stringify(conflict));
      assert.equal((await inspect({}, conflict)).kind, 'result_unknown', JSON.stringify(conflict));
    }
    assert.equal((await inspect({ pending: false, deleted: false, errors: [] })).kind, 'succeeded');
  });
}

test('unpublish checks every public URL alias and conflicting completion flag', () => {
  const target = { provider: 'x', profile, postId: '456' };
  const adjudicate = row => classifyUnpublishResponse(200, { success: true, ...row }, undefined, target);
  for (const key of ['post_link', 'postLink', 'post_url', 'postUrl', 'url', 'permalink_url', 'permalinkUrl', 'permalink']) {
    assert.equal(adjudicate({ [key]: 'https://x.com/test/status/789' }).code, 'DELETE_IDENTITY_CHANGED', key);
    assert.equal(adjudicate({ [key]: 'https://x.com/test/status/456' }).kind, 'deleted', key);
  }
  for (const key of ['removed', 'unpublished', 'completed', 'succeeded', 'deleted', 'ok']) {
    assert.equal(adjudicate({ [key]: false }).kind, 'failed', key);
    assert.equal(adjudicate({ [key]: true }).kind, 'deleted', key);
  }
  assert.equal(adjudicate({ message: 'Post deleted successfully' }).kind, 'deleted');
  assert.equal(adjudicate({ result: { deleted: false } }).kind, 'failed');
  assert.equal(classifyUnpublishResponse(403, { success: false, result: { success: true } }).code, 'UPSTREAM_UNAVAILABLE');
});

test('LinkedIn history matches equivalent public URLs while rejecting a different post', async () => {
  const work = workFor('linkedin');
  const Executor = registry.find(work).constructor;
  const row = { ...posts.linkedin, platform: 'linkedin', success: true, request_id: requestId, profile_username: profile };
  const path = '/feed/update/urn:li:share:456';
  let postUrl = 'https://www.linkedin.com' + path;
  const checker = new Executor({
    status: async () => ({ status: 200, body: {
      request_id: requestId, status: 'completed', results: [{
        ...row, target_linkedin_page_id: undefined, post_url: 'https://www.linkedin.com' + path + '/',
      }],
    } }),
    linkedinHistory: async () => ({ status: 200, body: { history: [{ ...row, post_url: postUrl }], total: 1 } }),
  }, keys, {});
  const check = () => checker.inspectResult({ workspaceId, requestId, frozenTarget: work.frozenTarget }, signal);
  assert.equal((await check()).kind, 'succeeded');
  postUrl = 'https://linkedin.com' + path + '/';
  assert.equal((await check()).kind, 'succeeded');
  postUrl = 'https://linkedin.com/feed/update/urn:li:share:789/';
  assert.equal((await check()).kind, 'result_unknown');
});
