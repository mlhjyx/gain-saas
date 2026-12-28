import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { decryptPii, encryptPii, parsePiiKeyring } from '../../apps/server/dist/shared/pii-crypto.js';
import { destinationPurpose } from '../../apps/server/dist/channels/accounts/channel-account.models.js';
import { LinkedInPublishExecution, linkedinPublishRoute } from '../../apps/server/dist/channels/publishing/linkedin-publish.execution.js';
import { PublishExecutionRegistry } from '../../apps/server/dist/channels/publishing/publish-execution.registry.js';
import { publicResultUrl } from '../../apps/server/dist/channels/publishing/publish-result-view.js';
import { UploadPostPublishClient } from '../../apps/server/dist/channels/publishing/upload-post-publish-client.js';
import { PublishWorker } from '../../apps/server/dist/channels/publishing/publish-worker.service.js';

const legacyKey = 'a4'.repeat(32);
const keys = parsePiiKeyring(null, legacyKey);
const workspaceId = randomUUID();
const profile = 'gainos_test_publish_001';
const requestId = randomUUID();
const signal = new AbortController().signal;
const postUrl = 'https://www.linkedin.com/feed/update/urn:li:activity:987654321/';
const success = {
  platform: 'linkedin', target_linkedin_page_id: 'urn:li:organization:1234',
  success: true, post_id: 'urn:li:share:67890', post_url: postUrl,
};

function frozenTarget(destinationRef = '1234') {
  const provider = 'linkedin';
  return {
    authorizationId: randomUUID(),
    upstreamProfileUsername: profile,
    destinationRefCiphertext: encryptPii(keys, workspaceId,
      JSON.stringify({ provider, destinationRef }), destinationPurpose(provider)),
  };
}

const work = {
  ...linkedinPublishRoute,
  workspaceId, accountId: randomUUID(), taskId: randomUUID(), attemptId: requestId, remainingMs: 30_000,
  frozenTarget: frozenTarget(), contentType: 'text', body: 'Product launch', platformOptions: { form: 'linkedin_text' },
};

test('LinkedIn worker checks the pinned company before committing the submission, even without a return URL', async t => {
  const calls = [];
  let selectedPage = '9999';
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(init.method + ' ' + url.pathname);
    if (url.pathname.endsWith('/' + profile)) {
      return Response.json({ success: true, profile: { username: profile, social_accounts: { linkedin: { id: 'member' } } } });
    }
    if (url.pathname.endsWith('/linkedin-page')) {
      assert.equal(url.searchParams.get('profile_username'), profile);
      return Response.json({ success: true, selected_page_id: selectedPage, pages: [{ id: '1234', name: 'Example' }] });
    }
    assert.equal(url.pathname, '/api/upload_text');
    assert.equal(init.headers['Idempotency-Key'], requestId);
    assert.equal(init.body.get('request_id'), requestId);
    assert.deepEqual(init.body.getAll('platform[]'), ['linkedin']);
    assert.equal(init.body.get('user'), profile);
    assert.equal(init.body.get('title'), work.body);
    assert.equal(init.body.get('target_linkedin_page_id'), '1234');
    return Response.json({ request_id: requestId, status: 'completed', results: [success] });
  });
  const registry = new PublishExecutionRegistry({
    publishingCrypto: { legacyKey }, uploadPost: { apiKey: 'test-only', baseUrl: 'https://mock.invalid' },
  });
  assert.ok(registry.find(work));
  const worker = new PublishWorker(
    { verify: async () => {} },
    {
      recoverNextExpired: async () => null, claimNext: async () => work, assets: async () => [],
      startPreparingMedia: async () => true, isPublishQuotaPaused: async () => false,
      finishUnsubmitted: async (_, disposition, code) => calls.push([disposition, code]),
      finishSubmitted: async (_, outcome) => calls.push(outcome.kind),
    },
    registry, { configured: true },
    { markStarted: async () => {
      calls.push('mark');
      return { status: 'accepted', value: { upstreamRequestId: requestId } };
    } },
    { task() {} }, { submissionDatabaseConfigured: true, worker: { heartbeatMs: 30_000 } },
  );
  const reads = ['GET /api/uploadposts/users/' + profile, 'GET /api/uploadposts/users/linkedin-page'];
  await worker.tick('test', signal);
  assert.deepEqual(calls, [...reads, ['action_required', 'ACCOUNT_REAUTH_REQUIRED']]);
  calls.length = 0;
  selectedPage = null;
  await worker.tick('test', signal);
  assert.deepEqual(calls, [...reads, 'mark', 'POST /api/upload_text', 'succeeded']);
});

test('LinkedIn never submits a personal alias or a mismatched destination and does not retry a post on failed preflight', async () => {
  const execution = new LinkedInPublishExecution({}, keys, { isLinkedInPageAvailable: async () => { throw Error(); } });
  for (const id of ['personal', 'me', 'member', '', 'urn:li:person:1234']) {
    assert.throws(() => execution.prepare({ ...work, frozenTarget: frozenTarget(id) }, []), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  }
  assert.throws(() => execution.prepare({ ...work, workspaceId: randomUUID() }, []), { code: 'ACCOUNT_REAUTH_REQUIRED' });
  await assert.rejects(execution.preflight(work, signal), { disposition: 'retryable' });
  assert.equal((await execution.prepare(work, []).submit(randomUUID(), signal)).kind, 'result_unknown');
  assert.throws(() => execution.validate({ ...work, body: 'https://example.org' }, []));
  assert.throws(() => execution.validate({ ...work, platformOptions: { text: 'override' } }, []));
});

test('LinkedIn keeps all photo/video commentary, order and the explicit company page', async () => {
  const images = [1, 2, 3, 4].map(n => ({ mimeType: 'image/png', bytes: Buffer.from([n]) }));
  const video = { mimeType: 'video/mp4', byteLength: 1024, durationMs: 4000 };
  const body = '档'.repeat(500);
  for (const [form, type, method, expected] of [
    ['linkedin_images', 'photos', 'submitPhotos', images], ['linkedin_video', 'video', 'submitVideo', video],
  ]) {
    const task = { ...work, contentType: type, platformOptions: { form }, body };
    const execution = new LinkedInPublishExecution({
      async [method](id, fields, media) {
        assert.equal(id, requestId);
        assert.deepEqual(media, expected);
        assert.equal(fields.target_linkedin_page_id, '1234');
        assert.equal(fields.linkedin_description, body);
        assert.equal(fields.title, undefined);
        assert.equal(fields['platform[]'], 'linkedin');
        return { status: 200, body: { results: { linkedin: success } } };
      },
    }, keys, {});
    const assets = (type === 'photos' ? images : [video]).map((item, i) => ({
      objectId: randomUUID(), role: type === 'photos' ? 'image' : 'video', order: i + 1, sha256Hex: 'b'.repeat(64),
      mimeType: item.mimeType, byteLength: item.byteLength ?? item.bytes.length, durationMs: item.durationMs,
    }));
    execution.validate(task, assets);
    assert.throws(() => execution.validate(task, [{ ...assets[0], order: 2 }]));
    const prepared = type === 'photos' ? execution.prepare(task, images) : execution.prepare(task, [], video);
    const result = await prepared.submit(requestId, signal);
    assert.equal(result.kind, 'succeeded');
    assert.equal(result.publicUrl, postUrl);
    assert.equal(decryptPii(keys, workspaceId, result.referenceCiphertext, 'channels:publishing:result'), 'linkedin:' + success.post_id);
  }
});

test('LinkedIn reconciliation uses only the frozen target and original request; ambiguous or cross-page receipts stay unknown', async () => {
  async function inspect(rows, extra = {}) {
    const execution = new LinkedInPublishExecution({
      linkedinHistory: async () => ({ status: 200, body: { history: [] } }),
      status: async id => {
        assert.equal(id, requestId);
        return { status: 200, body: { request_id: id, status: 'completed', results: rows, ...extra } };
      },
    }, keys, {});
    return execution.inspectResult({ workspaceId, requestId, frozenTarget: work.frozenTarget }, signal);
  }
  assert.equal((await inspect([success])).kind, 'succeeded');
  assert.equal((await inspect([success], { status: 'processing' })).kind, 'pending');
  assert.equal((await inspect([success], { request_id: randomUUID() })).kind, 'result_unknown');
  assert.equal((await inspect([success], { target_linkedin_page_id: 456 })).kind, 'result_unknown');
  assert.equal((await inspect([success, success])).kind, 'result_unknown');
  assert.equal((await inspect([{ platform: 'linkedin', skipped: true }])).kind, 'action_required');
  for (const patch of [
    { target_linkedin_page_id: 'personal' }, { target_linkedin_page_id: '456' },
    { target_linkedin_page_id: undefined }, { profile_username: 'different' },
    { status: 'draft' }, { post_id: undefined, post_url: 'https://example.org' },
  ]) assert.equal((await inspect([{ ...success, ...patch }])).kind, 'result_unknown');
  const withoutUrl = await inspect([{ ...success, post_url: 'https://www.linkedin.com.evil.invalid/feed/update/urn:li:activity:1/' }]);
  assert.equal(withoutUrl.kind, 'succeeded');
  assert.equal(withoutUrl.publicUrl, null);
  assert.equal(publicResultUrl('linkedin', 'https://www.linkedin.com/in/member'), null);
  assert.equal(publicResultUrl('linkedin', postUrl + '?session=bad'), null);
});

test('LinkedIn resolves a missing company ID only from a unique history row for this exact submission and post', async t => {
  const execution = new LinkedInPublishExecution(new UploadPostPublishClient('https://mock.invalid', 'test-only'), keys, {});
  const row = {
    request_id: requestId, profile_username: profile, platform: 'linkedin', success: true,
    target_linkedin_page_id: 1234, platform_post_id: success.post_id, post_url: postUrl,
  };
  let history;
  let pageId;
  let lookupCount = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(url.searchParams.get('request_id'), requestId);
    if (url.pathname === '/api/uploadposts/status') {
      return Response.json({
        request_id: requestId, status: 'completed',
        results: [{
          platform: 'linkedin', success: true, platform_post_id: success.post_id,
          post_url: postUrl, target_linkedin_page_id: pageId,
        }],
      });
    }
    assert.equal(url.pathname, '/api/uploadposts/history');
    assert.equal(url.searchParams.get('platform'), 'linkedin');
    assert.equal(url.searchParams.get('profile_username'), profile);
    assert.equal(url.searchParams.get('limit'), '2');
    lookupCount++;
    return Response.json(history);
  });
  async function inspect(rows, total = rows.length) {
    history = { history: rows, total };
    return execution.inspectResult({ workspaceId, requestId, frozenTarget: work.frozenTarget }, signal);
  }
  assert.equal((await inspect([row])).kind, 'succeeded');
  assert.equal((await inspect([row, row])).kind, 'result_unknown');
  assert.equal((await inspect([row], 2)).kind, 'result_unknown');
  for (const patch of [
    { request_id: randomUUID() }, { profile_username: 'other' }, { target_linkedin_page_id: 'personal' },
    { target_linkedin_page_id: 4321 }, { platform: 'facebook' }, { platform_post_id: 'unrelated' },
    { post_url: 'https://www.linkedin.com/feed/update/urn:li:share:987/' }, { success: false },
  ]) assert.equal((await inspect([{ ...row, ...patch }])).kind, 'result_unknown');
  pageId = 'personal';
  lookupCount = 0;
  assert.equal((await inspect([row])).kind, 'result_unknown');
  assert.equal(lookupCount, 0);
});
