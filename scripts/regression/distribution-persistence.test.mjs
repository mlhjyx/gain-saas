import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { ChannelAssetService } from '../../apps/server/dist/channels/assets/channel-asset.service.js';
import { PublishDraftService } from '../../apps/server/dist/channels/publishing/publish-draft.service.js';
import { normalizePublishDraftInput } from '../../apps/server/dist/channels/publishing/publish-draft.policy.js';

const actor = { workspaceId: randomUUID(), userId: randomUUID() };
const { workspaceId } = actor;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const headers = { length: String(png.length), mimeType: 'image/png' };
const sha256Hex = createHash('sha256').update(png).digest('hex');
const hasCode = (code) => (error) => error.getResponse().error.code === code;

function assetFixture() {
  const row = {
    workspace_id: workspaceId, id: randomUUID(), object_id: randomUUID(), kind: 'image',
    declared_mime_type: headers.mimeType, declared_size: headers.length, sha256: sha256Hex,
    actual_size: null, actual_mime_type: null, actual_sha256: null, duration_ms: null,
    width: null, height: null, resource_version: '1', status: 'pending_upload', cleanup_required: false,
  };
  const caller = new AbortController();
  const repo = { find: async () => ({ ...row }) };
  const storage = { configured: true };
  const service = new ChannelAssetService(repo, storage);
  const upload = (source = Readable.from(png)) => service.upload(workspaceId, row.id, source, headers, caller.signal);
  return { caller, repo, row, service, storage, upload };
}

test('Two uploads finish in parallel and the losing caller disconnects before replay', async () => {
  const { caller, repo, row, upload } = assetFixture();
  repo.claim = async () => {
    row.status = 'verified';
    caller.abort();
    return undefined;
  };
  await assert.rejects(upload(), hasCode('ASSET_STATE_INVALID'));
  assert.equal(row.status, 'verified');
});

test('Disconnect during claim starts no object write and releases the claim for cleanup', async () => {
  const { caller, repo, row, storage, upload } = assetFixture();
  const claim = randomUUID();
  repo.claim = async () => {
    caller.abort();
    return { ...row, status: 'uploaded', upload_claim_id: claim };
  };
  let writes = 0;
  storage.put = async () => { writes++; };
  let rejected;
  repo.markRejected = async (...args) => { rejected = args; };
  await assert.rejects(upload(), hasCode('ASSET_STATE_INVALID'));
  assert.deepEqual(rejected, [workspaceId, row.id, claim, true]);
  assert.equal(writes, 0);
});

test('Verified replay checks the bytes and never reports success for an object reclaimed mid-stream', async () => {
  const { row, upload } = assetFixture();
  row.status = 'verified';
  const replay = await upload();
  assert.equal(replay.id, row.id);
  assert.equal(replay.status, 'verified');
  await assert.rejects(upload(Readable.from(Buffer.alloc(png.length))), hasCode('ASSET_VALIDATION_FAILED'));
  const racing = Readable.from((async function* () {
    yield png.subarray(0, 10);
    row.status = 'deleted';
    yield png.subarray(10);
  })());
  await assert.rejects(upload(racing), hasCode('CHANNEL_RESOURCE_NOT_FOUND'));
});

test('Lost response from verification reconciles the committed object and avoids a second write', async () => {
  const { row, repo, storage, upload } = assetFixture();
  let writes = 0;
  repo.claim = async () => ({ ...row, status: 'uploaded', upload_claim_id: randomUUID() });
  storage.put = async (_workspace, _object, body) => { writes++; for await (const chunk of body) assert.deepEqual(chunk, png); };
  storage.read = async () => ({ body: Readable.from(png), reportedSize: png.length });
  repo.markVerified = async () => {
    row.status = 'verified';
    row.resource_version = '3';
    throw new Error('Lost database acknowledgement');
  };
  repo.markRejected = async () => {};
  const verified = await upload();
  assert.equal(verified.status, 'verified');
  assert.deepEqual(await upload(), verified);
  assert.equal(writes, 1);
});

test('Malformed editor state and invalid evidence references do not silently replace saved draft settings', async () => {
  const service = new PublishDraftService({ isReady: async () => true }, {
    run: () => assert.fail('invalid draft reached a write transaction'),
  }, {});
  for (const editorState of [[], 'invalid', { evidenceDraftId: 'bad\u0000id' }, { evidenceDraftId: '\ud800' }]) {
    await assert.rejects(service.update(actor, randomUUID(), {
      editorState, commonText: 'Preserve editor settings', expectedResourceVersion: 1,
    }), hasCode('DRAFT_VALIDATION_FAILED'));
  }
});

test('Cloud drafts replay only the same normalized create request and reject stale edits and removals', async () => {
  const draftId = randomUUID();
  const assetId = randomUUID();
  const body = { commonText: 'Cafe\u0301', assets: [{ assetId, scope: 'shared', position: 0 }] };
  const key = randomUUID();
  let saved;
  let created = 0;
  const repo = {
    isReady: async () => true,
    findByIdempotencyKey: async (_ws, hash) => saved?.keyHash === hash ? saved : null,
    lockVerifiedAssets: async () => new Set([assetId]),
    loadWorkspaceAccountSnapshots: async () => new Map(),
    create: async (_client, _ws, { draft, keyHash, requestHash }) => {
      created++;
      saved = { draft: { ...draft, draftId, resourceVersion: 1 }, keyHash, requestHash };
      return saved.draft;
    },
    lockDraftForUpdate: async () => ({ created_by: actor.userId, resource_version: '2' }),
  };
  const service = new PublishDraftService(repo, { run: (_, fn) => fn({}, { publishing_enabled: true }) }, {});
  const first = await service.create(actor, body, key);
  assert.equal(first.replayed, false);
  const retry = await service.create(actor, { ...body, commonText: 'Café' }, key);
  assert.equal(retry.replayed, true);
  assert.equal(retry.draft.draftId, draftId);
  await assert.rejects(service.create(actor, { ...body, commonText: 'different' }, key), hasCode('IDEMPOTENCY_CONFLICT'));
  assert.equal(created, 1);
  await assert.rejects(service.update(actor, draftId, { ...body, expectedResourceVersion: 1 }), hasCode('PUBLISH_DRAFT_VERSION_CONFLICT'));
  await assert.rejects(service.remove(actor, draftId, '1'), hasCode('PUBLISH_DRAFT_VERSION_CONFLICT'));
});

test('Truncating a cloud asset name never saves half an emoji', () => {
  const draft = normalizePublishDraftInput({
    assets: [{ assetId: randomUUID(), position: 0, scope: 'shared', fileName: 'a'.repeat(254) + '📷.png' }],
  });
  assert.ok(draft.assets[0].fileName.isWellFormed());
});

test('A partial draft video without storage Content-Length never advertises full object length', async () => {
  const service = new PublishDraftService({
    findPreviewAsset: async () => ({ objectId: randomUUID(), byteLength: 1024, mimeType: 'video/mp4' }),
  }, {}, {
    readRange: async () => ({ body: Readable.from(Buffer.alloc(2)), partial: true, contentRange: 'bytes 0-1/1024' }),
  });
  const preview = await service.openAssetPreview(workspaceId, randomUUID(), randomUUID(), 'bytes=0-1', new AbortController().signal);
  assert.equal(preview.partial, true);
  assert.equal(preview.contentLength, undefined);
  preview.body.destroy();
});
