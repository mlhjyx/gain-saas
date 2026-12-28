import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { accountFingerprint } from '../../apps/server/dist/channels/accounts/channel-account.models.js';
import { ChannelAccountsController } from '../../apps/server/dist/channels/accounts/channel-accounts.controller.js';
import { ChannelAccountsService } from '../../apps/server/dist/channels/accounts/channel-accounts.service.js';
import { UploadPostAccountClient } from '../../apps/server/dist/channels/accounts/upload-post-account-client.js';
import { UploadPostBindingSync } from '../../apps/server/dist/channels/accounts/upload-post-binding-sync.js';

const key = Buffer.alloc(32, 4);
const config = { uploadPost: { fingerprintKey: key.toString('base64') } };
const username = 'gainos_' + 'a'.repeat(32);
const actor = { workspaceId: randomUUID(), userId: randomUUID() };

function target(provider, ref, profile = username) {
  return {
    username: profile, provider, id: randomUUID(), profile_id: randomUUID(), authorization_id: randomUUID(),
    status: 'connected', resource_version: '2', authorization_version: '3',
    account_fingerprint: accountFingerprint(key, provider, ref), fingerprint_key_version: 1,
  };
}

function fixture(read) {
  const calls = [];
  const provider = new UploadPostAccountClient({
    baseUrl: 'https://provider.invalid', apiKey: 'synthetic',
    async fetch(url, options) {
      calls.push([options.method, url.pathname, url.searchParams.get('profile_username')]);
      return read(url);
    },
  });
  return { calls, sync: new UploadPostBindingSync(provider, config) };
}

const profile = social => Response.json({ success: true, profile: { username, social_accounts: social } });

test('one shared profile is verified once, by platform and by stable account instead of display name', async () => {
  const { sync, calls } = fixture(() => profile({
    x: { username: 'active', handle: 'alias' }, tiktok: null, instagram: { username: 'other' },
  }));
  const result = await sync.inspect([target('x', 'active'), target('facebook', 'page'),
    target('tiktok', 'id'), target('instagram', 'alias'), target('linkedin', '123')]);
  assert.deepEqual(result.map(x => x.verdict), ['matched', 'disconnected', 'disconnected', 'target_changed', 'disconnected']);
  assert.deepEqual(calls, [['GET', '/api/uploadposts/users/' + username, null]]);
});

test('a proxy 404, expired API key, throttle, bad payload or transient failure never disconnects an account', async () => {
  const t = target('instagram', 'a');
  for (const [read, expected] of [
    [() => Response.json({ success: false, message: 'Profile not found' }, { status: 404 }), 'profile_missing'],
    [() => Response.json({ success: false, message: 'Profile not found (Upload-Post account: redacted)' }, { status: 404 }), 'profile_missing'],
    [() => Response.json({ success: false, error_code: 'PROFILE_NOT_FOUND' }, { status: 404 }), 'profile_missing'],
    [() => profile({ instagram: '' }), 'disconnected'],
    [() => profile({ instagram: { username: 'a', reauth_required: true } }), 'reauth_required'],
    [() => profile({ instagram: {} }), 'unknown'],
    [() => profile({ instagram: { username: 'a', reauth_required: 'true' } }), 'unknown'],
    [() => Response.json({ success: false, profile: { username, social_accounts: {} } }), 'unknown'],
    [() => Response.json({ success: true, profile: { username: 'other', social_accounts: {} } }), 'unknown'],
    [() => Response.json({ success: true, profile: { username } }), 'unknown'],
    [() => Response.json({ success: false, message: 'Route not found' }, { status: 404 }), 'unknown'],
    [() => new Response('not found', { status: 404 }), 'unknown'],
    ...[401, 403, 429, 502].map(status => [() => new Response('', { status }), 'unknown']),
    [() => { throw new Error('offline'); }, 'unknown'],
  ]) {
    const { sync } = fixture(read);
    const observations = await sync.inspect([t]);
    assert.equal(observations[0].verdict, expected);
    if (expected === 'unknown') {
      const report = await sync.apply({ query: () => assert.fail('must not write') }, actor.workspaceId, actor.userId, observations);
      assert.deepEqual(report.unverifiedAccountIds, [t.id]);
    }
  }
});

test('Page access and pinning are checked for this profile only and never change a pin', async () => {
  const { sync, calls } = fixture(url => {
    if (url.pathname.endsWith('-page')) return Response.json({
      success: true, selected_page_id: '123', pages: [{ id: '123', name: 'A' }, { id: '456', name: 'B' }],
    });
    return profile({ facebook: { display_name: 'F' }, linkedin: { username: 'member' } });
  });
  const result = await sync.inspect([target('facebook', '123'), target('facebook', '456'), target('linkedin', '123')]);
  assert.deepEqual(result.map(x => x.verdict), ['matched', 'target_changed', 'matched']);
  assert.deepEqual(calls, [['GET', '/api/uploadposts/users/' + username, null],
    ['GET', '/api/uploadposts/users/facebook-page', username], ['GET', '/api/uploadposts/users/linkedin-page', username]]);
});

test('failed Page reads leave the other platform usable and successful checks cannot restore authorization', async () => {
  const { sync } = fixture(url => url.pathname.endsWith('-page')
    ? new Response('', { status: 404 })
    : profile({ facebook: { username: 'F' }, x: { username: 'a' } }));
  const current = { ...target('x', 'a'), status: 'disconnected' };
  const results = await sync.inspect([target('facebook', '123'), current]);
  assert.deepEqual(results.map(x => x.verdict), ['unknown', 'matched']);
  const result = await sync.apply({ query: () => assert.fail('no automatic recovery') }, actor.workspaceId, actor.userId, results);
  assert.equal(result.affected.length, 0);
});

test('membership and admin rights are checked again after the provider call and before writing', async () => {
  const { sync, calls } = fixture(() => profile({}));
  let checked = 0;
  const access = {
    write: (who, platform, work) => {
      assert.equal(who, actor);
      if (++checked === 2) throw new Error('ADMIN_REQUIRED');
      return work({ query: async () => ({ rows: [target('x', 'a')] }) });
    },
  };
  const service = new ChannelAccountsService(access, null, null, null, null, null, config, null, null, sync);
  const controller = new ChannelAccountsController(service);
  await assert.rejects(controller.sync({ tenant: actor, get: () => 'cross-site' }), e => e.getStatus() === 403);
  assert.equal(checked, 0);
  await assert.rejects(controller.sync({ tenant: actor, get: () => undefined }), /ADMIN_REQUIRED/);
  assert.equal(checked, 2);
  assert.equal(calls.length, 1);
});
