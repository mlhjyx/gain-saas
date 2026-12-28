import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { accountPlatform } from '../../apps/server/dist/channels/accounts/account-platforms.js';
import { ChannelAccountsService } from '../../apps/server/dist/channels/accounts/channel-accounts.service.js';
import { ChannelAuthorizationCleanup } from '../../apps/server/dist/channels/accounts/channel-authorization-cleanup.service.js';
import { ChannelConnectionsRepository } from '../../apps/server/dist/channels/accounts/channel-connections.repository.js';
import {
  linkedinOrganizationId, UploadPostAccountClient, UploadPostAccountError,
} from '../../apps/server/dist/channels/accounts/upload-post-account-client.js';

const username = 'gainos_0123456789abcdef';
const pages = [{ id: 'urn:li:organization:123', name: 'Acme' }, { id: '456', name: 'Bravo' }];
const actor = { workspaceId: randomUUID(), userId: randomUUID(), jti: randomUUID() };
const attemptId = randomUUID();
const choice = randomUUID();

function fixture() {
  const calls = [];
  const state = {
    start: {
      success: true, platform: 'linkedin', state: 'one-time',
      authorize_url: 'https://www.linkedin.com/oauth/v2/authorization?response_type=code&state=one-time',
    },
    pages: { success: true, pages, selected_page_id: null },
    social: { linkedin: { username: 'member', reauth_required: false }, facebook: { id: 'existing' } },
  };
  const provider = new UploadPostAccountClient({
    apiKey: 'synthetic', baseUrl: 'https://provider.invalid', returnUrl: 'https://app.invalid/connected',
    async fetch(url, { method, body }) {
      calls.push({ method, path: url.pathname + url.search, body: body && JSON.parse(body) });
      switch (url.pathname) {
        case '/api/uploadposts/users/' + username:
          return Response.json({ success: true, profile: { username, social_accounts: state.social } });
        case '/api/uploadposts/users/linkedin-page':
          return Response.json(state.pages);
        case '/api/uploadposts/oauth/linkedin/start':
          return Response.json(state.start);
        case '/api/uploadposts/users/generate-jwt':
          if (calls.at(-1).body.preserve_settings && calls.at(-1).body.redirect_url) {
            return Response.json({ error_code: 'preserve_settings_conflict' }, { status: 400 });
          }
          return Response.json({ access_url: 'https://app.upload-post.com/connect' });
        case '/api/uploadposts/users/social':
          return Response.json({ success: true });
        default:
          throw new Error('Unexpected Upload-Post request');
      }
    },
  });
  return { provider, state, calls };
}

test('LinkedIn: authorization is limited to LinkedIn and preserves shared settings', async () => {
  const { provider, calls } = fixture();
  assert.equal(accountPlatform('linkedin').requiresDestination, true);
  assert.equal(accountPlatform('linkedin').capabilityVersion, 'linkedin-publish-v1');
  const url = await provider.authorizationUrl(username, attemptId, 'linkedin');
  assert.equal(new URL(url).hostname, 'www.linkedin.com');
  assert.deepEqual(calls, [{
    method: 'POST', path: '/api/uploadposts/oauth/linkedin/start',
    body: { profile: username, redirect_url: 'https://app.invalid/connected?attemptId=' + attemptId },
  }]);
  await assert.rejects(provider.directAccount(username, 'linkedin'), UploadPostAccountError);
});

test('LinkedIn: reject malformed, cross-platform and inconsistent OAuth destinations without fallback', async () => {
  const { provider, calls, state } = fixture();
  const valid = state.start;
  for (const patch of [
    { success: false }, { platform: 'facebook' }, { state: '' }, { state: 'different' }, { authorize_url: null },
    ...['http://www.linkedin.com/oauth/v2/authorization', 'https://www.linkedin.com.attacker.invalid/oauth/v2/authorization',
      'https://user@www.linkedin.com/oauth/v2/authorization', 'https://www.linkedin.com:8443/oauth/v2/authorization',
      'https://www.linkedin.com/feed'].map(base => ({ authorize_url: base + '?state=one-time' })),
    { authorize_url: valid.authorize_url + '&state=other' }, { authorize_url: valid.authorize_url + '#fragment' },
  ]) {
    state.start = { ...valid, ...patch };
    await assert.rejects(provider.authorizationUrl(username, attemptId, 'linkedin'), UploadPostAccountError);
  }
  assert.ok(calls.every(c => c.path === '/api/uploadposts/oauth/linkedin/start'));
});

test('Other platforms retain hosted authorization and the current connection return URL', async () => {
  const { provider, calls } = fixture();
  for (const platform of ['facebook', 'instagram', 'x', 'tiktok']) {
    assert.equal(await provider.authorizationUrl(username, attemptId, platform), 'https://app.upload-post.com/connect');
    assert.deepEqual(calls.at(-1), {
      method: 'POST', path: '/api/uploadposts/users/generate-jwt',
      body: { username, redirect_url: 'https://app.invalid/connected?attemptId=' + attemptId, platforms: [platform], show_calendar: false },
    });
  }
});

test('LinkedIn: discover only administered organizations and honor a changed pin without mutating it', async () => {
  const { provider, state, calls } = fixture();
  assert.deepEqual(await provider.destinationCandidates(username, 'linkedin'), {
    kind: 'connected',
    destinations: [{ destinationRef: '123', displayName: 'Acme' }, { destinationRef: '456', displayName: 'Bravo' }],
  });
  assert.equal(calls[1].path, '/api/uploadposts/users/linkedin-page?profile_username=' + username);
  state.pages.selected_page_id = 'urn:li:organization:456';
  assert.equal(await provider.isLinkedInPageAvailable(username, '123'), false);
  assert.equal(await provider.isLinkedInPageAvailable(username, '456'), true);
  state.pages.selected_page_id = 789;
  assert.equal(await provider.isLinkedInPageAvailable(username, '456'), false);
  state.pages.selected_page_id = null;
  state.social.linkedin.reauth_required = true;
  assert.equal(await provider.isLinkedInPageAvailable(username, '123'), false);
  delete state.social.linkedin;
  assert.equal(await provider.isLinkedInPageAvailable(username, '123'), false);
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('LinkedIn: missing pin, ambiguous ids, personal accounts and unknown targets fail closed', async () => {
  const { provider, state } = fixture();
  for (const invalid of ['personal', 'me', 'urn:li:person:123', '0123', -1, 0, Number.MAX_SAFE_INTEGER + 1, null]) {
    assert.equal(linkedinOrganizationId(invalid), undefined);
    assert.equal(await provider.isLinkedInPageAvailable(username, invalid), false);
  }
  for (const overrides of [
    { selected_page_id: undefined }, { selected_page_id: 'me' }, { success: false },
    { pages: [{ id: 'personal', name: 'Member' }] }, { pages: [...pages, { id: 123, name: 'Duplicate' }] },
  ]) {
    state.pages = { success: true, selected_page_id: null, pages, ...overrides };
    await assert.rejects(provider.isLinkedInPageAvailable(username, '123'), UploadPostAccountError);
  }
});

test('LinkedIn: single-page selection rechecks the frozen candidate after a pin change', async () => {
  const { provider, state, calls } = fixture();
  const attempt = {
    provider: 'linkedin', status: 'authorization_required', current: true, recoverable: true, profile_ready: true,
    id: attemptId, authorization_id: randomUUID(), authorization_status: 'pending', upstream_profile_username: username,
  };
  let candidate;
  const connections = new ChannelConnectionsRepository();
  connections.requireAttempt = async () => attempt;
  connections.saveSnapshot = async (_client, _actor, _current, candidates) => {
    candidate = { ...candidates[0], id: choice };
    return Object.assign(attempt, { snapshot_version: '1', status: 'destination_selection_required' });
  };
  connections.candidates = async () => [{ id: choice, displayName: 'Acme', availability: 'available' }];
  const db = {
    async query(sql) {
      if (sql.includes('FROM channels.platform_flags')) return { rows: [{ enabled: true }] };
      if (sql.includes('FROM channels.idempotency_records')) return { rows: [] };
      if (sql.includes('FROM channels.platform_authorization_destination_candidates')) return { rows: [candidate] };
      throw new Error('Unexpected write');
    },
  };
  const service = new ChannelAccountsService(
    { write: (_actor, _provider, callback) => callback(db) }, connections, {}, {},
    { encryptSecret: () => ({ ciphertext: 'sealed' }) }, {},
    { uploadPost: { fingerprintKey: Buffer.alloc(32, 1).toString('base64') } }, provider, {},
  );
  const snapshot = await service.attempt(actor, attemptId, true);
  assert.equal(snapshot.destinations[0].displayName, 'Acme');
  state.pages.selected_page_id = '456';
  for (const ids of [[choice], [choice, randomUUID()]]) {
    await assert.rejects(service.select(actor, attemptId, { snapshotVersion: 1, destinationIds: ids }, randomUUID()),
      (e) => e.getResponse().error.code === 'CONNECTION_OPTIONS_INVALID');
  }
  assert.equal(calls.length, 4);
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('LinkedIn: cleanup disconnects only LinkedIn on a shared profile', async () => {
  const { provider, calls } = fixture();
  const cleanup = new ChannelAuthorizationCleanup({}, provider);
  let explicitUnbind = false;
  cleanup.claim = async () => ({
    provider: 'linkedin', upstream_profile_username: username, delete_profile: false, disconnect_platform: explicitUnbind,
  });
  let completed = false;
  cleanup.finish = async () => { completed = true; };
  await cleanup.runOne();
  assert.equal(completed, true);
  assert.equal(calls.length, 0, 'An expired attempt must not disconnect an existing account');
  explicitUnbind = true;
  completed = false;
  await cleanup.runOne();
  assert.equal(completed, true);
  assert.deepEqual(calls, [{
    method: 'DELETE', path: '/api/uploadposts/users/social',
    body: { profile_username: username, social_platform: 'linkedin' },
  }]);
});

test('LinkedIn: disabled platform and stale reauthorization cannot activate a replacement account', async () => {
  const { provider, calls, state } = fixture();
  const attempt = {
    id: attemptId, provider: 'linkedin', current: true, recoverable: true, status: 'authorization_required',
    profile_ready: true, upstream_profile_username: username, authorization_id: randomUUID(),
    authorization_status: 'action_required', reauthorize_account_id: randomUUID(),
  };
  const account = { authorization_id: randomUUID() };
  let enabled = false;
  const db = { async query() { return { rows: [{ enabled }] }; } };
  const verifications = [];
  const service = new ChannelAccountsService(
    { write: (_actor, _provider, callback) => callback(db) },
    { requireAttempt: async () => attempt, markConnected: async () => { attempt.status = 'connected'; }, profileShared: async () => true },
    {
      reauthorizable: async () => account,
      recordReauthorization: async (_db, _actor, _account, verified) => { verifications.push(verified); return account; },
    },
    {}, {}, {}, { uploadPost: { fingerprintKey: Buffer.alloc(32, 1).toString('base64') } }, provider, {},
  );
  await assert.rejects(service.authorize(actor, attemptId),
    (e) => e.getResponse().error.code === 'CHANNEL_PLATFORM_DISABLED');
  assert.equal(calls.length, 0);
  enabled = true;
  await assert.rejects(service.attempt(actor, attemptId, true), (e) => e.getResponse().error.code === 'CONNECTION_OPTIONS_EXPIRED');
  assert.deepEqual(verifications, []);
  account.authorization_id = attempt.authorization_id;
  account.account_fingerprint = service.fingerprint('linkedin', '123');
  state.pages.selected_page_id = '456';
  await service.attempt(actor, attemptId, true);
  state.pages.selected_page_id = '123';
  const reconnected = await service.attempt(actor, attemptId, true);
  assert.deepEqual(verifications, [false, true]);
  assert.equal(reconnected.status, 'connected');
  assert.equal(reconnected.profileShared, true);
  assert.ok(calls.every(({ method }) => method === 'GET'));
});

test('LinkedIn: a missing shared profile permits cleanup, but ambiguous disconnects remain pending', async () => {
  for (const [deletion, lookup, cleared, missing] of [[404, 404, true, true], [404, 404, false], [404, 200, false], [404, 503, false], [403, 404, false]]) {
    const calls = [];
    const provider = new UploadPostAccountClient({
      apiKey: 'synthetic', baseUrl: 'https://provider.invalid',
      async fetch(url, { method }) {
        calls.push([method, url.pathname]);
        return method === 'DELETE'
          ? new Response(null, { status: deletion })
          : Response.json(missing ? { success: false, message: 'Profile not found' }
            : { success: true, profile: { username, social_accounts: { linkedin: { username: 'active' } } } }, { status: lookup });
      },
    });
    if (cleared) await provider.disconnectLinkedIn(username);
    else await assert.rejects(provider.disconnectLinkedIn(username), UploadPostAccountError);
    assert.deepEqual(calls, [
      ['DELETE', '/api/uploadposts/users/social'],
      ...(deletion === 404 ? [['GET', '/api/uploadposts/users/' + username]] : []),
    ]);
  }
});
