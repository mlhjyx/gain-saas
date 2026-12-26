import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PublishResultService } from '../../apps/server/dist/channels/publishing/publish-result.service.js';
import { ChannelCapabilitiesService } from '../../apps/server/dist/channels/channel-capabilities.service.js';
import {
  linkedinPublishDefinition as linkedin, normalizePublishBatch, p0PublishBatchPolicy, publishBatchRequestHash,
} from '../../apps/server/dist/channels/publishing/publish-batch-policy.js';
import { normalizePublishDraftInput } from '../../apps/server/dist/channels/publishing/publish-draft.policy.js';

const code = expected => error => error.getResponse().error.code === expected;
const text = { text: 'Company news', contentType: 'text', options: {}, assets: [], linksReleased: false };
const photo = { kind: 'image', mimeType: 'image/jpeg', byteLength: 5_000_000 };
const video = { kind: 'video', mimeType: 'video/mp4', byteLength: 100_000_000, durationMs: 120_000 };

test('LinkedIn-only workspace exposes only enabled forms and has no implicit release', async t => {
  const prior = process.env.CHANNEL_PUBLISH_FORMS;
  t.after(() => {
    if (prior === undefined) delete process.env.CHANNEL_PUBLISH_FORMS;
    else process.env.CHANNEL_PUBLISH_FORMS = prior;
  });
  delete process.env.CHANNEL_PUBLISH_FORMS;
  assert.throws(() => linkedin.prepare(text), code('PUBLISH_FORM_NOT_RELEASED'));
  assert.equal(linkedin.validate(text).options.form, 'linkedin_text');
  process.env.CHANNEL_PUBLISH_FORMS = 'linkedin_images,linkedin_video';
  const service = new ChannelCapabilitiesService({
    enabledProviders: async () => ['linkedin'], facebookMultiPageEnabled: async () => true,
    hasPublishHistory: async () => false, publishDraftsStatus: async () => ({ ready: true, hasDrafts: false }),
    personalWhatsAppStatus: async () => ({ enabled: false }),
  });
  const { publishing } = await service.getCapabilities({ workspaceId: randomUUID(), userId: randomUUID() });
  assert.deepEqual(publishing.providers.map(item => item.provider), ['linkedin']);
  const [cap] = publishing.providers;
  assert.deepEqual(cap.contentTypes, ['photos', 'video']);
  assert.equal(cap.limits.maxImages, 4);
  assert.equal(cap.limits.maxTargets, 1);
  assert.equal(cap.limits.linksSupported, false);
  assert.throws(() => linkedin.prepare(text), code('PUBLISH_FORM_NOT_RELEASED'));
  assert.deepEqual(linkedin.prepare({ ...text, contentType: 'photos', assets: Array(4).fill(photo) }).options, { form: 'linkedin_images' });
  assert.deepEqual(linkedin.prepare({ ...text, contentType: 'video', assets: [video] }).options, { form: 'linkedin_video' });
});

test('LinkedIn validates the final per-platform text and media without silent trimming or fallback', () => {
  const validate = change => linkedin.validate({ ...text, ...change });
  assert.equal(validate({ options: { text: '🔧'.repeat(3000) } }).text, '🔧'.repeat(3000));
  assert.throws(() => validate({ text: 'a'.repeat(3001) }), code('PLATFORM_CONSTRAINT_REJECTED'));
  assert.throws(() => validate({ options: { text: 'https://example.com' } }), code('PUBLISH_LINKS_NOT_RELEASED'));
  assert.throws(() => validate({ options: { form: 'linkedin_video' } }), code('PUBLISH_FORM_MEDIA_MISMATCH'));
  for (const assets of [[], Array(5).fill(photo), [{ ...photo, byteLength: 5_000_001 }],
    [{ ...photo, mimeType: 'image/webp' }], [photo, video]]) {
    assert.throws(() => validate({ contentType: 'photos', assets }));
  }
  assert.throws(() => validate({ contentType: 'photos', assets: [photo], text: ' ' }), code('PLATFORM_CONSTRAINT_REJECTED'));
  assert.throws(() => validate({ contentType: 'video', assets: [{ ...video, durationMs: 2999 }] }), code('PUBLISH_VIDEO_DURATION_INVALID'));
  for (const invalid of [{ target_linkedin_page_id: 'personal' }, { form: 'facebook_text' }, { text: 123 }]) {
    assert.throws(() => linkedin.normalizeOptions(invalid), code('PLATFORM_CONSTRAINT_REJECTED'));
  }
});

test('Mixed drafts and idempotency keep the LinkedIn override separate from Facebook', () => {
  const targetAccountIds = [randomUUID(), randomUUID()];
  const forms = { linkedin: 'linkedin_images', facebook: 'facebook_text' };
  const draft = normalizePublishDraftInput({ commonText: 'Common', editorState: {
    targetAccountIds, selectedForms: forms, customText: { linkedin: 'Page only' }, providerOptions: { linkedin: {} },
  } });
  assert.deepEqual(draft.providers, ['facebook', 'linkedin']);
  assert.deepEqual(draft.editorState.selectedForms, forms);
  const asset = randomUUID();
  const batch = value => normalizePublishBatch({
    targetAccountIds, content: { text: draft.commonText, assetIds: [] },
    platformAssetIds: { linkedin: [asset], facebook: [] },
    platformOptions: { linkedin: { form: forms.linkedin, text: value }, facebook: { form: forms.facebook } },
  }, p0PublishBatchPolicy);
  const first = batch(draft.editorState.customText.linkedin);
  assert.equal(first.content.text, 'Common');
  assert.equal(first.platformOptions.linkedin.text, 'Page only');
  assert.deepEqual(first.platformAssetIds.linkedin, [asset]);
  assert.notEqual(publishBatchRequestHash(first), publishBatchRequestHash(batch('Different')));
});

test('History checks count only supported tasks in LinkedIn-only and mixed views', async () => {
  const actor = { workspaceId: randomUUID(), userId: randomUUID() };
  const li = { taskId: randomUUID(), status: 'succeeded', provider: 'linkedin' };
  const fb = { ...li, taskId: randomUUID(), provider: 'facebook' };
  const items = [li];
  const requests = [];
  const service = new PublishResultService({ list: async () => ({ items }) }, {}, {}, null, null, null, {
    checkPresence: async (_, ids) => {
      requests.push(ids);
      return { checked: ids.length, removed: 0, unknown: 0 };
    },
  });
  for (const query of [{ provider: 'linkedin' }, {}, { accountId: randomUUID() }]) {
    assert.deepEqual(await service.checkPresence(actor, query), { checked: 0, removed: 0, unknown: 0 });
  }
  items.push(fb, { ...fb, taskId: randomUUID(), deletedAt: new Date() }, { ...fb, taskId: randomUUID(), status: 'failed' });
  assert.deepEqual(await service.checkPresence(actor, {}), { checked: 1, removed: 0, unknown: 0 });
  assert.deepEqual(requests, [[fb.taskId]]);
});
