import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { OutreachMailboxService } from '../../apps/server/dist/outreach/outreach-mailbox.service.js';
import { OutreachOAuthController } from '../../apps/server/dist/outreach/outreach-oauth.controller.js';
import { OutreachOAuthService } from '../../apps/server/dist/outreach/outreach-oauth.service.js';
import { OUTREACH_PII_PURPOSE } from '../../apps/server/dist/outreach/outreach-pii.constants.js';
import { IdempotencyInterceptor } from '../../apps/server/dist/shared/idempotency.interceptor.js';
import { PiiCryptoService } from '../../apps/server/dist/shared/pii-crypto.service.js';
import { AdminGuard } from '../../apps/server/dist/tenant/admin.guard.js';
import { TenantGuard } from '../../apps/server/dist/tenant/tenant.guard.js';

const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { firstValueFrom, from } = api('rxjs');
const ownership = api('./dist/outreach/mailbox-ownership.js');
const workspaceId = randomUUID();
const userId = randomUUID();
const mailboxId = randomUUID();
const address = 'employee@example.invalid';
const redirectUri = 'https://app.example.invalid/api/outreach/oauth/google/callback';
const expiredBundle = { authMode: 'oauth_google', username: address, refreshToken: 'synthetic-refresh' };
const denies = (code) => (error) => error?.getResponse?.().error?.code === code;
const denied = denies('OUTREACH_MAILBOX_ACCESS_DENIED');
const changed = denies('OUTREACH_MAILBOX_CHANGED');
const unavailable = denies('OUTREACH_MAILBOX_NOT_FOUND');

function fixture(t, { shared = false } = {}) {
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
  const newSession = { ...tenant, jti: randomUUID() };
  const administrator = () => ({
    ...tenant,
    userId: randomUUID(),
    jti: randomUUID(),
    role: 'admin',
    identityOnly: false,
  });
  const admin = administrator();
  const peer = administrator();
  const sessions = [tenant, newSession, admin, peer];
  const members = [tenant, admin, peer].map(({ userId, role }) => ({
    id: randomUUID(),
    userId,
    role,
    status: 'active',
    workspaceId,
  }));
  const mailbox = {
    id: mailboxId,
    workspaceId,
    address,
    ownerUserId: shared ? null : userId,
    membershipId: shared ? null : members[0].id,
    managementPaused: false,
    kind: shared ? 'shared' : 'personal',
    state: 'ACTIVE',
    ownershipVersion: 4,
    ownershipSince: shared ? null : new Date(now - 60_000),
    credentialsCiphertext: 'fixture-ciphertext',
    authMode: 'oauth_google',
    imapLeaseToken: 'fixture-lease',
    imapLeaseUntil: new Date(now + 60_000),
  };
  const audit = [];
  const calls = {
    exchanges: 0,
    refreshes: 0,
    managerChecks: [],
    runtimeChecks: [],
    writes: [],
    probes: [],
    decryptions: [],
    events: [],
  };
  const controls = { sessionRevoked: false, employmentActive: true, duringExchange() {}, duringRefresh() {} };
  let inTx = false;
  let pendingMailbox;
  let pendingAudit;
  const database = {
    async withWorkspace(scope, work, options) {
      assert.equal(scope, workspaceId);
      assert.equal(inTx, false);
      if (controls.probing) assert.equal(options?.requireTopLevel, true);
      inTx = true;
      pendingMailbox = { ...mailbox };
      pendingAudit = [];
      try {
        const result = await work(database);
        Object.assign(mailbox, pendingMailbox);
        audit.push(...pendingAudit);
        return result;
      } finally {
        inTx = false;
      }
    },
    async $queryRaw(_query, ...args) {
      assert.equal(inTx, true);
      if (typeof args[0] === 'boolean') {
        assert.equal(args[6], workspaceId);
        return [{ valid: controls.employmentActive }];
      }
      if (args[0] === workspaceId) {
        assert.equal(args[1], mailboxId);
        return [{ id: mailboxId }];
      }
      const [jti, subject, workspace] = args;
      assert.equal(workspace, workspaceId);
      const session = sessions.find((s) => s.jti === jti && s.userId === subject);
      return session && !controls.sessionRevoked ? [{ expiresAt: new Date(session.exp * 1000) }] : [];
    },
    membership: {
      async findUnique({ where: { userId_workspaceId: key } }) {
        assert.equal(key.workspaceId, workspaceId);
        return members.find((member) => member.userId === key.userId) ?? null;
      },
      async findFirst({ where }) {
        return (
          members.find((member) => Object.entries(where).every(([key, value]) => member[key] === value)) ?? null
        );
      },
    },
    auditLog: {
      async create({ data }) {
        assert.equal(inTx, true);
        if (controls.failAudit) throw new Error('synthetic audit failure');
        pendingAudit.push(data);
      },
    },
    outreachMailbox: {
      async findFirst({ where }) {
        assert.deepEqual(where, { id: mailboxId, workspaceId });
        return { ...pendingMailbox };
      },
      async update({ where, data }) {
        assert.equal(inTx, true);
        assert.deepEqual(where, { id: mailboxId, workspaceId });
        calls.writes.push(data);
        const { ownershipVersion, ...patch } = data;
        Object.assign(pendingMailbox, patch);
        pendingMailbox.ownershipVersion += ownershipVersion?.increment ?? 0;
        return { ...pendingMailbox };
      },
      async updateMany({ where, data }) {
        assert.equal(inTx, true);
        assert.equal(where.workspaceId, workspaceId);
        assert.equal(where.id, mailboxId);
        if (where.credentialsCiphertext !== pendingMailbox.credentialsCiphertext) return { count: 0 };
        calls.writes.push(data);
        Object.assign(pendingMailbox, data);
        return { count: 1 };
      },
    },
  };
  // Observe the order of the real authorization checks across the provider call.
  const { requireMailboxManager, requireMailboxRuntime } = ownership;
  t.mock.method(ownership, 'requireMailboxManager', async (tx, actor, id, check) => {
    assert.equal(tx, database);
    assert.equal(inTx, true);
    assert.equal(id, mailboxId);
    assert.equal(actor.workspaceId, workspaceId);
    assert.ok(check.issuedAt instanceof Date);
    calls.managerChecks.push(check);
    calls.events.push('manager');
    return requireMailboxManager(tx, actor, id, check);
  });
  t.mock.method(ownership, 'requireMailboxRuntime', async (tx, scope, id, version, lockForWrite = false) => {
    assert.equal(tx, database);
    assert.equal(inTx, true);
    assert.equal(scope, workspaceId);
    assert.equal(id, mailboxId);
    calls.runtimeChecks.push({ version, lockForWrite });
    calls.events.push('runtime');
    return requireMailboxRuntime(tx, scope, id, version, lockForWrite);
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
      calls.events.push('refresh');
      calls.refreshes++;
      controls.duringRefresh();
      return { accessToken: 'synthetic-renewed' };
    },
  };
  const crypto = new PiiCryptoService(config);
  const auditWriter = {
    async record(entry) {
      assert.equal(inTx, false);
      audit.push(entry);
    },
  };
  const createService = () => new OutreachOAuthService(database, auditWriter, crypto, config, provider);
  const oauth = createService();
  const controller = new OutreachOAuthController(oauth);
  const interceptor = new IdempotencyInterceptor(
    { requestHash: () => assert.fail('a session-bound OAuth URL cannot use the shared receipt cache') },
    { get: Reflect.getMetadata },
    database,
  );
  return {
    config,
    tenant,
    newSession,
    admin,
    peer,
    members,
    mailbox,
    calls,
    controls,
    createService,
    audit,
    async start(actor = tenant, personal = true) {
      const handler = personal ? controller.startPersonal : controller.start;
      const req = {
        tenant: actor,
        method: 'POST',
        path: Reflect.getMetadata('path', handler),
        params: { mailboxId, provider: 'google' },
        headers: { 'idempotency-key': 'same-oauth-key' },
      };
      const context = {
        getHandler: () => handler,
        getClass: () => OutreachOAuthController,
        switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
      };
      const next = { handle: () => from(handler.call(controller, req, mailboxId, 'google')) };
      const { data } = await firstValueFrom(interceptor.intercept(context, next));
      const url = new URL(data.authorizeUrl);
      assert.equal(url.searchParams.get('login_hint'), address);
      assert.equal(url.searchParams.get('redirect_uri'), redirectUri);
      return url.searchParams.get('state');
    },
    finish: (state, actor = tenant) => controller.callback({ tenant: actor }, 'google', 'code', state),
    refresh: (snapshot) =>
      oauth.refreshOAuthCredentialsIfNeeded(workspaceId, mailboxId, expiredBundle, undefined, snapshot),
    prepareProbe() {
      controls.probing = true;
      const decrypt = crypto.decryptSecret.bind(crypto);
      t.mock.method(crypto, 'decryptSecret', (...args) => {
        calls.decryptions.push(args[1]);
        return decrypt(...args);
      });
      Object.assign(mailbox, {
        smtpHost: 'smtp.example.invalid',
        imapHost: 'imap.example.invalid',
        credentialsCiphertext: crypto.encryptSecret(
          workspaceId,
          JSON.stringify(expiredBundle),
          OUTREACH_PII_PURPOSE.MAILBOX_CREDENTIALS,
        ).ciphertext,
      });
      const transport = (protocol) => ({
        async testConnection(credentials) {
          assert.equal(inTx, false);
          calls.probes.push([protocol, credentials.accessToken]);
          return { latencyMs: 1 };
        },
      });
      const service = new OutreachMailboxService(
        database,
        auditWriter,
        config,
        crypto,
        transport('smtp'),
        transport('imap'),
        undefined,
        oauth,
      );
      return () => service.testConnection(admin, mailboxId);
    },
  };
}

test('OAuth routes keep the enterprise start administrator-only and require a tenant for the other two routes', () => {
  const { start, startPersonal, callback } = OutreachOAuthController.prototype;
  assert.deepEqual(Reflect.getMetadata('__guards__', start), [TenantGuard, AdminGuard]);
  assert.deepEqual(Reflect.getMetadata('__guards__', startPersonal), [TenantGuard]);
  assert.deepEqual(Reflect.getMetadata('__guards__', callback), [TenantGuard]);
});

test('a personal OAuth request key cannot replay state after another attempt or a change of session', async (t) => {
  const f = fixture(t);
  const first = await f.start();
  assert.notEqual(await f.start(), first);
  const next = await f.start(f.newSession);
  assert.notEqual(next, first);
  await assert.rejects(f.finish(first, f.newSession), denies('OUTREACH_OAUTH_SESSION_MISMATCH'));
  await f.finish(next, f.newSession);
  assert.equal(f.calls.exchanges, 1);
});

test('enterprise OAuth starts never reuse a different administrator’s state for the same key', async (t) => {
  const f = fixture(t, { shared: true });
  const byAdmin = await f.start(f.admin, false);
  const byPeer = await f.start(f.peer, false);
  assert.notEqual(byAdmin, byPeer);
  await assert.rejects(f.finish(byAdmin, f.peer), denies('OUTREACH_OAUTH_SESSION_MISMATCH'));
  await f.finish(byPeer, f.peer);
  assert.equal(f.calls.exchanges, 1);
  assert.deepEqual(
    f.audit.filter((entry) => entry.action === 'outreach.mailbox.oauth_connected').map((entry) => entry.actorId),
    [f.peer.userId],
  );
});

test('a management hold blocks issuing another link and using the previous link before exchange', async (t) => {
  const f = fixture(t);
  const state = await f.start();
  Object.assign(f.mailbox, { state: 'PAUSED', managementPaused: true });
  await assert.rejects(f.start(), denied);
  await assert.rejects(f.finish(state), denied);
  assert.equal(f.calls.exchanges, 0);
  assert.equal(f.calls.writes.length, 0);
});

test('OAuth reconnect and its audit commit together for both ownership paths', async (t) => {
  for (const personal of [true, false]) {
    await t.test(personal ? 'personal' : 'enterprise', async (sub) => {
      const f = fixture(sub, { shared: !personal });
      const actor = personal ? f.tenant : f.admin;
      const before = { ...f.mailbox };
      const state = await f.start(actor, personal);
      f.controls.failAudit = true;
      await assert.rejects(f.finish(state, actor), /synthetic audit failure/);
      assert.equal(f.calls.writes.length, 1);
      assert.deepEqual(f.mailbox, before);
      assert.deepEqual(
        f.audit.map((entry) => entry.action),
        ['outreach.mailbox.oauth_started'],
      );
      f.controls.failAudit = false;
      await f.finish(await f.start(actor, personal), actor);
      assert.equal(f.mailbox.ownershipVersion, before.ownershipVersion + 1);
      assert.notEqual(f.mailbox.credentialsCiphertext, before.credentialsCiphertext);
      assert.deepEqual(
        f.audit.filter((entry) => entry.action === 'outreach.mailbox.oauth_connected'),
        [
          {
            realm: 'tenant',
            actorId: actor.userId,
            workspaceId,
            target: mailboxId,
            action: 'outreach.mailbox.oauth_connected',
            detail: {
              provider: 'google',
              authMode: 'oauth_google',
              expiresAt: f.mailbox.oauthTokenExpiresAt.toISOString(),
            },
          },
        ],
      );
    });
  }
});

test('personal OAuth binds the initiating employee, workspace, session and version; reconnect keeps a paused box paused', async (t) => {
  const f = fixture(t);
  f.mailbox.state = 'PAUSED';
  const previousOwnershipSince = f.mailbox.ownershipSince.getTime();
  await assert.rejects(f.start({ ...f.tenant, userId: randomUUID() }), denied);
  await assert.rejects(f.start(f.admin), unavailable);
  await assert.rejects(f.start(f.admin, false), unavailable);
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
  await assert.rejects(f.createService().handleCallback(f.tenant, 'google', { code: 'code', state }), changed);
  assert.equal(f.calls.exchanges, 1);
});

test('OAuth authorization repeats authority checks after exchange and discards late credentials', async (t) => {
  for (const [reason, reject, change] of [
    [
      'session revoked',
      denied,
      (f) => {
        f.controls.sessionRevoked = true;
      },
    ],
    [
      'employee inactive',
      denied,
      (f) => {
        f.controls.employmentActive = false;
      },
    ],
    [
      'management hold',
      denied,
      (f) => {
        f.mailbox.managementPaused = true;
        f.mailbox.state = 'PAUSED';
      },
    ],
    [
      'mailbox paused',
      changed,
      (f) => {
        f.mailbox.state = 'PAUSED';
        f.mailbox.ownershipVersion++;
      },
    ],
    [
      'mailbox reassigned',
      unavailable,
      (f) => {
        f.mailbox.ownerUserId = randomUUID();
        f.mailbox.ownershipVersion++;
      },
    ],
    [
      'credentials replaced',
      changed,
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
      await assert.rejects(f.finish(state), reject);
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
  f.members[0].role = 'admin';
  const state = await f.start(administrator);
  f.config.OUTREACH_MAILBOX_OWNERSHIP_ENABLED = false;
  await assert.rejects(f.finish(state, administrator), denies('OUTREACH_OAUTH_STATE_INVALID'));
  assert.equal(f.calls.exchanges, 0);
  assert.equal(f.calls.writes.length, 0);
});

test('enterprise callbacks require the administrator and a non-identity-only workspace; state follows its feature mode', async (t) => {
  const f = fixture(t, { shared: true });
  const { admin } = f;
  const enterpriseState = await f.start(admin, false);
  await assert.rejects(f.finish(enterpriseState, { ...admin, role: 'member' }), denies('ADMIN_REQUIRED'));
  await assert.rejects(
    f.finish(enterpriseState, { ...admin, identityOnly: true }),
    denies('COMPANY_ACCESS_PENDING'),
  );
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
  await assert.rejects(f.finish(state, { ...f.tenant, initialExp }), denied);
  assert.equal(f.calls.exchanges, 1);
  assert.equal(f.calls.writes.length, 0);
});

test('OAuth rejects expired state even with a valid original session', async (t) => {
  for (const duringExchange of [false, true]) {
    await t.test(duringExchange ? 'during exchange' : 'before exchange', async (sub) => {
      const f = fixture(sub);
      const state = await f.start();
      const afterExpiry = Date.now() + 601_000;
      const expire = () => sub.mock.method(Date, 'now', () => afterExpiry);
      if (duringExchange) f.controls.duringExchange = expire;
      else expire();
      await assert.rejects(f.finish(state), denies('OUTREACH_OAUTH_STATE_EXPIRED'));
      assert.equal(f.calls.exchanges, duringExchange ? 1 : 0);
      assert.deepEqual(f.calls.writes, []);
    });
  }
});

test('a failed initiator check stops an interactive renewal before the provider or mailbox lock', async (t) => {
  const f = fixture(t, { shared: true });
  const snapshot = {
    ciphertext: f.mailbox.credentialsCiphertext,
    ownershipVersion: f.mailbox.ownershipVersion,
    async verifyInitiator(tx) {
      await ownership.requireMailboxActor(tx, f.admin, new Date(), true);
    },
  };
  f.controls.sessionRevoked = true;
  await assert.rejects(f.refresh(snapshot), denied);
  assert.equal(f.calls.refreshes, 0);
  assert.deepEqual(f.calls.runtimeChecks, []);
  assert.deepEqual(f.calls.writes, []);
});

test('a shared mailbox probe drops refreshed credentials if its administrator loses access while waiting', async (t) => {
  for (const reason of ['revoked session', 'expired original session', 'lost administrator role']) {
    await t.test(reason, async (sub) => {
      const f = fixture(sub, { shared: true });
      const probe = f.prepareProbe();
      const original = { ...f.mailbox };
      f.admin.initialExp = Math.floor(Date.now() / 1000) + 60;
      f.controls.duringRefresh = () => {
        if (reason === 'revoked session') f.controls.sessionRevoked = true;
        if (reason === 'expired original session') sub.mock.method(Date, 'now', () => f.admin.initialExp * 1000);
        if (reason === 'lost administrator role')
          f.members.find((row) => row.userId === f.admin.userId).role = 'member';
      };
      await assert.rejects(probe(), denied);
      assert.deepEqual(f.calls.events, ['manager', 'manager', 'runtime', 'refresh', 'manager']);
      assert.equal(f.calls.refreshes, 1);
      assert.deepEqual(f.calls.writes, []);
      assert.deepEqual(f.mailbox, original);
      assert.deepEqual(f.calls.probes, []);
      assert.deepEqual(f.audit, []);
    });
  }
});

test('the same probe uses the renewed credentials for SMTP, IMAP and its final result', async (t) => {
  const f = fixture(t, { shared: true });
  const probe = f.prepareProbe();
  const original = f.mailbox.credentialsCiphertext;
  assert.equal((await probe()).ready, true);
  assert.deepEqual(f.calls.events.slice(0, 6), ['manager', 'manager', 'runtime', 'refresh', 'manager', 'runtime']);
  assert.equal(f.calls.refreshes, 1);
  assert.notEqual(f.mailbox.credentialsCiphertext, original);
  assert.deepEqual(f.calls.decryptions, [original, f.mailbox.credentialsCiphertext]);
  assert.deepEqual(f.calls.probes, [
    ['smtp', 'synthetic-renewed'],
    ['imap', 'synthetic-renewed'],
  ]);
  assert.equal(f.mailbox.lastVerifyStatus, 'OK');
  assert.deepEqual(
    f.audit.map((entry) => entry.action),
    ['outreach.mailbox.connection_tested'],
  );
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
  await assert.rejects(f.refresh({ ...snapshot, ownershipVersion: 3 }), changed);
  await assert.rejects(f.refresh({ ...snapshot, ciphertext: 'old' }), changed);
  f.mailbox.state = 'PAUSED';
  await assert.rejects(f.refresh(snapshot), changed);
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
      await assert.rejects(f.refresh(snapshot), changed);
      assert.deepEqual(f.calls.runtimeChecks, [
        { version: 4, lockForWrite: false },
        { version: 4, lockForWrite: true },
      ]);
      assert.equal(f.mailbox.credentialsCiphertext, 'new-ciphertext');
      assert.equal(f.calls.writes.length, 0);
    });
  }
});
