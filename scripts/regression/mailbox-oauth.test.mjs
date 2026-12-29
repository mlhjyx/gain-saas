import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { OutreachOAuthController } from '../../apps/server/dist/outreach/outreach-oauth.controller.js';
import { OutreachOAuthService } from '../../apps/server/dist/outreach/outreach-oauth.service.js';
import { PiiCryptoService } from '../../apps/server/dist/shared/pii-crypto.service.js';
import { AdminGuard } from '../../apps/server/dist/tenant/admin.guard.js';
import { TenantGuard } from '../../apps/server/dist/tenant/tenant.guard.js';

const require = createRequire(import.meta.url);
const ownership = require('../../apps/server/dist/outreach/mailbox-ownership.js');
const workspaceId = randomUUID();
const userId = randomUUID();
const mailboxId = randomUUID();
const address = 'employee@example.invalid';
const redirectUri = 'https://app.example.invalid/api/outreach/oauth/google/callback';
const expiredBundle = { authMode: 'oauth_google', username: address, refreshToken: 'synthetic-refresh' };
const denies = (code) => (error) => error?.getResponse?.().error?.code === code;

function fixture(t) {
  const now = Date.now();
  const config = {
    NODE_ENV: 'test',
    OUTREACH_MAILBOX_OWNERSHIP_ENABLED: true,
    OUTREACH_OAUTH_GOOGLE_CLIENT_ID: 'fixture-client',
    OUTREACH_OAUTH_GOOGLE_CLIENT_SECRET: 'fixture-secret',
    OUTREACH_OAUTH_GOOGLE_REDIRECT_URI: redirectUri,
    PII_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  };
  const tenant = {
    workspaceId,
    userId,
    role: 'member',
    identityOnly: true,
    jti: randomUUID(),
    exp: Math.floor((now + 1_200_000) / 1000),
  };
  const mailbox = {
    id: mailboxId,
    workspaceId,
    address,
    ownerUserId: userId,
    kind: 'personal',
    state: 'ACTIVE',
    ownershipVersion: 4,
    ownershipSince: new Date(now - 60_000),
    credentialsCiphertext: 'fixture-ciphertext',
    authMode: 'oauth_google',
    imapLeaseToken: 'fixture-lease',
    imapLeaseUntil: new Date(now + 60_000),
  };
  const audit = [];
  const calls = { exchanges: 0, refreshes: 0, managerChecks: [], runtimeChecks: [], writes: [] };
  const controls = { sessionRevoked: false, employmentActive: true, duringExchange() {}, duringRefresh() {} };
  let inTx = false;
  const database = {
    async withWorkspace(scope, work) {
      assert.equal(scope, workspaceId);
      assert.equal(inTx, false);
      inTx = true;
      try {
        return await work(database);
      } finally {
        inTx = false;
      }
    },
    outreachMailbox: {
      async findFirst({ where }) {
        assert.deepEqual(where, { id: mailboxId, workspaceId });
        return { ...mailbox };
      },
      async update({ where, data }) {
        assert.equal(inTx, true);
        assert.deepEqual(where, { id: mailboxId });
        calls.writes.push(data);
        const { ownershipVersion, ...patch } = data;
        Object.assign(mailbox, patch);
        mailbox.ownershipVersion += ownershipVersion?.increment ?? 0;
        return { ...mailbox };
      },
      async updateMany({ where, data }) {
        assert.equal(inTx, true);
        assert.equal(where.workspaceId, workspaceId);
        assert.equal(where.id, mailboxId);
        if (where.credentialsCiphertext !== mailbox.credentialsCiphertext) return { count: 0 };
        calls.writes.push(data);
        Object.assign(mailbox, data);
        return { count: 1 };
      },
    },
  };
  // These tests exercise OAuth's calls to the shared authority checks. The
  // membership, session locks and mailbox rules have separate coverage.
  function refuse() {
    throw { getResponse: () => ({ error: { code: 'FIXTURE_AUTHORITY_CHANGED' } }) };
  }
  t.mock.method(ownership, 'requireMailboxManager', async (tx, actor, id, check) => {
    assert.equal(tx, database);
    assert.equal(inTx, true);
    assert.equal(id, mailboxId);
    assert.equal(actor.workspaceId, workspaceId);
    assert.ok(check.issuedAt instanceof Date);
    calls.managerChecks.push(check);
    if (controls.sessionRevoked || !controls.employmentActive || mailbox.state === 'RETIRED') refuse();
    if (check.personal) {
      if (mailbox.kind !== 'personal' || mailbox.ownerUserId !== actor.userId) refuse();
    } else if (mailbox.kind === 'personal' || actor.identityOnly || actor.role !== 'admin') {
      refuse();
    }
    if (check.expectedVersion !== undefined && check.expectedVersion !== mailbox.ownershipVersion) refuse();
    return { ...mailbox };
  });
  t.mock.method(ownership, 'requireMailboxRuntime', async (tx, scope, id, version, lockForWrite = false) => {
    assert.equal(tx, database);
    assert.equal(inTx, true);
    assert.equal(scope, workspaceId);
    assert.equal(id, mailboxId);
    calls.runtimeChecks.push({ version, lockForWrite });
    if (!controls.employmentActive || mailbox.state !== 'ACTIVE') refuse();
    if (version !== undefined && version !== mailbox.ownershipVersion) refuse();
    return { ...mailbox };
  });
  const provider = {
    async exchangeCode(input) {
      assert.equal(inTx, false);
      assert.equal(input.provider, 'google');
      assert.equal(input.redirectUri, redirectUri);
      calls.exchanges++;
      controls.duringExchange();
      return { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', email: address };
    },
    async refreshToken(input) {
      assert.equal(inTx, false);
      assert.equal(input.refreshToken, expiredBundle.refreshToken);
      calls.refreshes++;
      controls.duringRefresh();
      return { accessToken: 'synthetic-renewed' };
    },
  };
  const crypto = new PiiCryptoService(config);
  const createService = () =>
    new OutreachOAuthService(
      database,
      {
        async record(entry) {
          audit.push(entry);
        },
      },
      crypto,
      config,
      provider,
    );
  const oauth = createService();
  const controller = new OutreachOAuthController(oauth);
  return {
    config,
    tenant,
    mailbox,
    calls,
    controls,
    createService,
    audit,
    async start(actor = tenant, personal = true) {
      const { data } = personal
        ? await controller.startPersonal({ tenant: actor }, mailboxId, 'google')
        : await controller.start({ tenant: actor }, mailboxId, 'google');
      const url = new URL(data.authorizeUrl);
      assert.equal(url.searchParams.get('login_hint'), address);
      assert.equal(url.searchParams.get('redirect_uri'), redirectUri);
      return url.searchParams.get('state');
    },
    finish: (state, actor = tenant) => controller.callback({ tenant: actor }, 'google', 'code', state),
    refresh: (snapshot) =>
      oauth.refreshOAuthCredentialsIfNeeded(workspaceId, mailboxId, expiredBundle, undefined, snapshot),
  };
}

test('OAuth routes keep the enterprise start administrator-only and require a tenant for the other two routes', () => {
  const { start, startPersonal, callback } = OutreachOAuthController.prototype;
  assert.deepEqual(Reflect.getMetadata('__guards__', start), [TenantGuard, AdminGuard]);
  assert.deepEqual(Reflect.getMetadata('__guards__', startPersonal), [TenantGuard]);
  assert.deepEqual(Reflect.getMetadata('__guards__', callback), [TenantGuard]);
});

test('personal OAuth binds the initiating employee, workspace, session and version; reconnect keeps a paused box paused', async (t) => {
  const f = fixture(t);
  f.mailbox.state = 'PAUSED';
  const previousOwnershipSince = f.mailbox.ownershipSince.getTime();
  await assert.rejects(f.start({ ...f.tenant, userId: randomUUID() }), denies('FIXTURE_AUTHORITY_CHANGED'));
  await assert.rejects(f.start({ ...f.tenant, role: 'admin' }, false), denies('COMPANY_ACCESS_PENDING'));
  const state = await f.start();
  for (const other of [{ jti: randomUUID() }, { userId: randomUUID() }, { workspaceId: randomUUID() }]) {
    await assert.rejects(f.finish(state, { ...f.tenant, ...other }), denies('OUTREACH_OAUTH_SESSION_MISMATCH'));
  }
  assert.equal(f.calls.exchanges, 0);
  const result = await f.finish(state);
  assert.equal(result.data.mailbox.state, 'PAUSED');
  assert.equal(result.data.mailbox.oauthConnected, true);
  assert.equal('credentialsCiphertext' in result.data.mailbox, false);
  assert.equal(f.mailbox.ownershipVersion, 5);
  assert.ok(f.mailbox.ownershipSince.getTime() > previousOwnershipSince);
  assert.equal(f.mailbox.imapLeaseToken, null);
  assert.equal(f.mailbox.imapLeaseUntil, null);
  assert.deepEqual(
    f.calls.managerChecks.slice(-2).map((check) => check.expectedVersion),
    [4, 4],
  );
  await assert.rejects(
    f.createService().handleCallback(f.tenant, 'google', { code: 'code', state }),
    denies('FIXTURE_AUTHORITY_CHANGED'),
  );
  assert.equal(f.calls.exchanges, 1);
});

test('OAuth authorization repeats authority checks after exchange and discards late credentials', async (t) => {
  for (const [reason, change] of [
    [
      'session revoked',
      (f) => {
        f.controls.sessionRevoked = true;
      },
    ],
    [
      'employee inactive',
      (f) => {
        f.controls.employmentActive = false;
      },
    ],
    [
      'mailbox paused',
      (f) => {
        f.mailbox.state = 'PAUSED';
        f.mailbox.ownershipVersion++;
      },
    ],
    [
      'mailbox reassigned',
      (f) => {
        f.mailbox.ownerUserId = randomUUID();
        f.mailbox.ownershipVersion++;
      },
    ],
    [
      'credentials replaced',
      (f) => {
        f.mailbox.credentialsCiphertext = 'new-binding';
        f.mailbox.ownershipVersion++;
      },
    ],
  ]) {
    await t.test(reason, async (sub) => {
      const f = fixture(sub);
      const state = await f.start();
      f.controls.duringExchange = () => change(f);
      await assert.rejects(f.finish(state), denies('FIXTURE_AUTHORITY_CHANGED'));
      assert.equal(f.calls.exchanges, 1);
      assert.equal(f.calls.writes.length, 0);
      assert.equal(
        f.audit.some((entry) => entry.action.endsWith('oauth_connected')),
        false,
      );
    });
  }
});

test('personal states cannot fall back to the legacy callback after disabling ownership', async (t) => {
  const f = fixture(t);
  const administrator = { ...f.tenant, role: 'admin', identityOnly: false };
  const state = await f.start(administrator);
  f.config.OUTREACH_MAILBOX_OWNERSHIP_ENABLED = false;
  await assert.rejects(f.finish(state, administrator), denies('OUTREACH_OAUTH_STATE_INVALID'));
  assert.equal(f.calls.exchanges, 0);
  assert.equal(f.calls.writes.length, 0);
});

test('enterprise callbacks require the administrator and a non-identity-only workspace; state follows its feature mode', async (t) => {
  const f = fixture(t);
  f.mailbox.kind = 'shared';
  const admin = { ...f.tenant, identityOnly: false, role: 'admin' };
  const enterpriseState = await f.start(admin, false);
  await assert.rejects(f.finish(enterpriseState, { ...admin, role: 'member' }), denies('ADMIN_REQUIRED'));
  await assert.rejects(f.finish(enterpriseState, { ...admin, identityOnly: true }), denies('COMPANY_ACCESS_PENDING'));
  f.config.OUTREACH_MAILBOX_OWNERSHIP_ENABLED = false;
  await assert.rejects(f.finish(enterpriseState, admin), denies('OUTREACH_OAUTH_STATE_INVALID'));
  await assert.rejects(f.start(), denies('OUTREACH_MAILBOX_OWNERSHIP_DISABLED'));

  const legacyState = await f.start(admin, false);
  await assert.rejects(f.finish(legacyState, { ...admin, role: 'member' }), denies('ADMIN_REQUIRED'));
  f.config.OUTREACH_MAILBOX_OWNERSHIP_ENABLED = true;
  await assert.rejects(f.finish(legacyState, admin), denies('OUTREACH_OAUTH_STATE_INVALID'));
  assert.equal(f.calls.exchanges, 0);
  await f.finish(enterpriseState, admin);
  assert.equal(f.mailbox.ownershipVersion, 5);
  assert.equal('ownershipSince' in f.calls.writes[0], false);

  f.config.OUTREACH_MAILBOX_OWNERSHIP_ENABLED = false;
  await f.finish(legacyState, { ...admin, jti: randomUUID() });
  assert.equal(f.mailbox.ownershipVersion, 5);
  assert.equal(f.calls.exchanges, 2);
});

test('OAuth rejects expiry during the exchange using the original request session deadline', async (t) => {
  const f = fixture(t);
  const state = await f.start();
  const initialExp = Math.floor(Date.now() / 1000) + 60;
  f.controls.duringExchange = () => t.mock.method(Date, 'now', () => initialExp * 1000 + 1);
  await assert.rejects(f.finish(state, { ...f.tenant, initialExp }), denies('OUTREACH_OAUTH_STATE_EXPIRED'));
  assert.equal(f.calls.exchanges, 1);
  assert.equal(f.calls.writes.length, 0);
});

test('OAuth rejects expired state even with a valid original session', async (t) => {
  const f = fixture(t);
  const state = await f.start();
  const afterExpiry = Date.now() + 601_000;
  t.mock.method(Date, 'now', () => afterExpiry);
  await assert.rejects(f.finish(state), denies('OUTREACH_OAUTH_STATE_EXPIRED'));
  assert.equal(f.calls.exchanges, 0);
});

test('automatic renewal captures the current version, checks again and keeps the ownership version on success', async (t) => {
  const f = fixture(t);
  const snapshot = { ciphertext: f.mailbox.credentialsCiphertext };
  const bundle = await f.refresh(snapshot);
  assert.deepEqual(f.calls.runtimeChecks, [
    { version: undefined, lockForWrite: false },
    { version: 4, lockForWrite: true },
  ]);
  assert.equal(bundle.accessToken, 'synthetic-renewed');
  assert.equal(snapshot.ciphertext, f.mailbox.credentialsCiphertext);
  assert.equal(f.mailbox.ownershipVersion, 4);
  assert.equal(f.mailbox.imapLeaseToken, 'fixture-lease');
});

test('automatic renewal rejects stale version, inactive status or stale ciphertext before accessing the provider', async (t) => {
  const f = fixture(t);
  const snapshot = { ciphertext: f.mailbox.credentialsCiphertext, ownershipVersion: 4 };
  await assert.rejects(f.refresh({ ...snapshot, ownershipVersion: 3 }), denies('FIXTURE_AUTHORITY_CHANGED'));
  await assert.rejects(f.refresh({ ...snapshot, ciphertext: 'old' }), denies('OUTREACH_MAILBOX_CHANGED'));
  f.mailbox.state = 'PAUSED';
  await assert.rejects(f.refresh(snapshot), denies('FIXTURE_AUTHORITY_CHANGED'));
  assert.equal(f.calls.refreshes, 0);
});

test('automatic renewal cannot overwrite a competing binding or competing refresh', async (t) => {
  for (const changesVersion of [true, false]) {
    await t.test(changesVersion ? 'binding version changed' : 'ciphertext alone changed', async (sub) => {
      const f = fixture(sub);
      const snapshot = { ciphertext: f.mailbox.credentialsCiphertext, ownershipVersion: 4 };
      f.controls.duringRefresh = () => {
        f.mailbox.credentialsCiphertext = 'new-ciphertext';
        if (changesVersion) f.mailbox.ownershipVersion++;
      };
      await assert.rejects(
        f.refresh(snapshot),
        denies(changesVersion ? 'FIXTURE_AUTHORITY_CHANGED' : 'OUTREACH_MAILBOX_CHANGED'),
      );
      assert.deepEqual(f.calls.runtimeChecks, [
        { version: 4, lockForWrite: false },
        { version: 4, lockForWrite: true },
      ]);
      assert.equal(f.mailbox.credentialsCiphertext, 'new-ciphertext');
      assert.equal(f.calls.writes.length, 0);
    });
  }
});
