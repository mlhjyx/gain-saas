const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const argon2 = require('argon2');
const { startFixture, beforeDispatch, verifyTcpIsolation } = require('./outreach-identity-fixture.cjs');

const password = `Fixture7-${randomBytes(18).toString('hex')}`;
const auth = '/api/auth';
const outreach = '/api/outreach';
const batches = `${outreach}/batches`;
const members = '/api/members';

function verify(response, status, code) {
  const actualCode = response.body?.error?.code;
  assert.equal(response.status, status, `HTTP ${response.status} (${actualCode ?? 'no error code'}), expected ${status}`);
  if (code) assert.equal(actualCode, code);
  return response.body?.data;
}

function secureCookie(response, name) {
  const header = response.cookies.find(value => value.startsWith(`${name}=`));
  assert.ok(header, `${name} cookie missing`);
  assert.ok(/;\s*Secure(?:;|$)/i.test(header), `${name} must be Secure`);
  assert.ok(/;\s*HttpOnly(?:;|$)/i.test(header), `${name} must be HttpOnly`);
  return header.split(';', 1)[0];
}

test('TCP-01 only fixture endpoints accept Node TCP, including secure SMTP', verifyTcpIsolation);

test('PR 6b outreach and identity entry points', { timeout: 120_000 }, async t => {
  const f = await startFixture(t);
  const { db, request, smtp } = f;
  const post = (path, body, cookie) => request(path, { method: 'POST', body, cookie });
  const register = (label, companyName) => post(`${auth}/register`, { email: `${label}@example.test`, password, companyName });
  const identities = async () => ({
    workspaces: await db.workspace.count(), users: await db.user.count(),
    memberships: await db.membership.count(), invitations: await db.invitation.count(),
    sessions: await db.session.count(),
  });
  const admin = {};
  const member = {};
  const other = {};

  await t.test('A14-01 first registration and duplicate enterprise', async () => {
    const before = await identities();
    const response = await register('admin', 'Synthetic Atlas Trading');
    verify(response, 200);
    admin.cookie = secureCookie(response, 'saas_session');
    const session = verify(await request(`${auth}/session`, admin), 200);
    admin.workspaceId = session.workspace.id;
    admin.userId = session.user.id;
    assert.equal(session.workspace.role, 'admin');
    assert.deepEqual(await identities(), {
      ...before, workspaces: before.workspaces + 1, users: before.users + 1,
      memberships: before.memberships + 1, sessions: before.sessions + 1,
    });
    assert.equal(await db.membership.count({ where: { workspaceId: admin.workspaceId, userId: admin.userId, role: 'admin', status: 'active' } }), 1);
    assert.equal(await db.auditLog.count({ where: { action: 'auth.register', workspaceId: admin.workspaceId } }), 1);
    const after = await identities();
    verify(await register('duplicate', '  SYNTHETIC ATLAS Trading  '), 409);
    assert.deepEqual(await identities(), after);
  });

  await t.test('A14-02 accepted invite is single-use and membership controls enforce roles', async st => {
    const email = 'member@example.test';
    const invitation = verify(await post(`${members}/invite`, { email, role: 'member' }, admin.cookie), 201);
    const before = await identities();
    const acceptance = await post(`${auth}/accept-invite`, { token: invitation.token, password });
    verify(acceptance, 200);
    member.cookie = secureCookie(acceptance, 'saas_session');
    const session = verify(await request(`${auth}/session`, member), 200);
    assert.equal(session.workspace.id, admin.workspaceId);
    assert.equal(session.workspace.role, 'member');
    const accepted = await db.invitation.findUniqueOrThrow({ where: { id: invitation.id }, select: { acceptedAt: true, workspaceId: true } });
    assert.ok(accepted.acceptedAt);
    assert.equal(accepted.workspaceId, admin.workspaceId);
    assert.deepEqual(await identities(), {
      ...before, users: before.users + 1, memberships: before.memberships + 1, sessions: before.sessions + 1,
    });
    const row = await db.membership.findFirstOrThrow({ where: { workspaceId: admin.workspaceId, userId: session.user.id } });
    assert.equal(row.role, 'member');
    for (const role of ['admin', 'member']) {
      const updated = verify(await request(`${members}/${row.id}`, {
        method: 'PATCH', body: { role }, cookie: admin.cookie,
      }), 200);
      assert.deepEqual(updated, { id: row.id, role });
      assert.equal((await db.membership.findUniqueOrThrow({ where: { id: row.id } })).role, role);
    }
    assert.equal(await db.auditLog.count({ where: {
      workspaceId: admin.workspaceId, action: 'members.change_role', target: row.id,
    } }), 2);
    const snapshot = await identities();
    const audits = await db.auditLog.count({ where: { workspaceId: admin.workspaceId } });
    verify(await post(`${auth}/accept-invite`, { token: invitation.token, password }), 401, 'INVITE_INVALID');
    verify(await post(`${members}/invite`, { email: 'denied@example.test', role: 'member' }, member.cookie), 403);
    verify(await request(`${members}/${row.id}`, { method: 'PATCH', body: { role: 'admin' }, cookie: member.cookie }), 403);
    verify(await request(`${members}/${row.id}`, { method: 'DELETE', cookie: member.cookie }), 403);
    assert.deepEqual(await identities(), snapshot);
    assert.equal(await db.auditLog.count({ where: { workspaceId: admin.workspaceId } }), audits);
    const after = await db.membership.findUniqueOrThrow({ where: { id: row.id } });
    assert.equal(after.role, 'member');
    assert.equal(after.status, 'active');
    assert.deepEqual(await db.invitation.findUniqueOrThrow({ where: { id: invitation.id }, select: { acceptedAt: true, workspaceId: true } }), accepted);

    // Use an existing account so both requests race the invitation claim.
    const existing = await db.user.create({ data: {
      email: 'concurrent-invite@example.test', passwordHash: await argon2.hash(password),
    } });
    const concurrentInvite = verify(await post(`${members}/invite`, {
      email: existing.email, role: 'member',
    }, admin.cookie), 201);
    const beforeRace = await identities();
    const ready = Promise.withResolvers();
    const release = Promise.withResolvers();
    const originalVerify = argon2.verify;
    let arrivals = 0;
    const spy = st.mock.method(argon2, 'verify', async (...args) => {
      const verified = await originalVerify(...args);
      // Password verification follows the unused-token read and precedes its atomic claim.
      if (args[0] === existing.passwordHash) {
        if (++arrivals === 2) ready.resolve();
        await release.promise;
      }
      return verified;
    });
    const accept = () => post(`${auth}/accept-invite`, { token: concurrentInvite.token, password });
    const claims = [accept(), accept()];
    try {
      await Promise.race([ready.promise, ...claims.map(p => p.then(() => {
        throw new Error('invite claim finished before both requests read the unused token');
      }))]);
    } finally {
      release.resolve();
      await Promise.allSettled(claims);
      spy.mock.restore();
    }
    const [winner, loser] = (await Promise.all(claims)).sort((a, b) => a.status - b.status);
    const joined = verify(winner, 200);
    assert.equal(joined.workspace.id, admin.workspaceId);
    verify(loser, 401, 'INVITE_INVALID');
    assert.equal(loser.cookies.length, 0);
    assert.ok((await db.invitation.findUniqueOrThrow({ where: { id: concurrentInvite.id } })).acceptedAt);
    assert.deepEqual(await identities(), {
      ...beforeRace, memberships: beforeRace.memberships + 1, sessions: beforeRace.sessions + 1,
    });
    assert.equal(await db.membership.count({ where: {
      workspaceId: admin.workspaceId, userId: existing.id, role: 'member', status: 'active',
    } }), 1);
    assert.equal(await db.auditLog.count({ where: {
      workspaceId: admin.workspaceId, actorId: existing.id, action: 'members.accept_invite',
    } }), 1);
  });

  await t.test('A07-01 wallet profit reconciliation checks active Ops, disabled Ops, tenant and anonymous', async () => {
    const window = { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
    const query = new URLSearchParams({ ...window, workspaceId: admin.workspaceId });
    const endpoint = `/api/ops/wallet/profit-reconciliation?${query}`;
    const readable = response => {
      const report = verify(response, 200);
      assert.deepEqual(report.window, window);
      assert.equal(report.engineCostStatus, 'unavailable'); // The single-repo database has no Engine usage_ledger.
      assert.equal(report.totals.engineCostMicros, null);
      assert.ok(Array.isArray(report.rows));
    };
    const passwordHash = await argon2.hash(password);
    const logins = [];
    for (const email of ['ops-active@example.test', 'ops-disabled@example.test']) {
      const user = await db.opsUser.create({ data: { email, passwordHash } });
      const response = await post('/api/ops/auth/login', { email, password });
      verify(response, 200);
      const cookie = secureCookie(response, 'saas_ops_session');
      readable(await request(endpoint, { cookie }));
      logins.push({ id: user.id, cookie });
    }
    const tenantLogin = await post(`${auth}/login`, { email: 'admin@example.test', password });
    verify(tenantLogin, 200);
    const tenant = { cookie: secureCookie(tenantLogin, 'saas_session') };
    assert.equal(verify(await request(`${auth}/session`, tenant), 200).workspace.id, admin.workspaceId);
    await db.opsUser.update({ where: { id: logins[1].id }, data: { status: 'disabled' } });
    const snapshot = [await db.session.count(), await db.auditLog.count()];
    readable(await request(endpoint, logins[0]));
    for (const actor of [logins[1], tenant, {}]) {
      verify(await request(endpoint, actor), 401, 'OPS_AUTH_REQUIRED');
    }
    assert.deepEqual([await db.session.count(), await db.auditLog.count()], snapshot);
  });

  const otherRegistered = await register('other', 'Synthetic Beacon Parts');
  other.workspaceId = verify(otherRegistered, 200).workspace.id;
  other.cookie = secureCookie(otherRegistered, 'saas_session');

  // Keep the real delivery window and choose a second eligible zone if New York is near midnight.
  const nyHour = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'America/New_York' }).format(new Date());
  const defaultCountry = nyHour === '23' ? 'JP' : 'US';
  async function queued(actor = admin, changes = {}, beforeApproval) {
    const { id } = verify(await post(batches, { name: 'Synthetic dispatch' }, actor.cookie), 201);
    const base = `${batches}/${id}`;
    const input = { contactRef: randomUUID(), recipientEmail: `buyer@${randomUUID()}.test`, countryCode: defaultCountry,
      companyName: 'Synthetic recipient', subject: 'Synthetic draft', body: 'Loopback only', ...changes };
    const draft = verify(await post(`${base}/drafts`, input, actor.cookie), 201);
    if (beforeApproval) await beforeApproval({ base, input, draft });
    const approval = verify(await post(`${base}/submit`, {}, actor.cookie), 201);
    verify(await post(`${base}/approvals/${approval.id}/decide`, { decision: 'approve' }, actor.cookie), 201);
    const { authorization } = verify(await post(`${base}/authorize`, {}, actor.cookie), 201);
    const where = { workspaceId: actor.workspaceId, batchId: id };
    return { id, draft, input, approval, authorization, where,
      send: () => post(`${base}/send`, {}, actor.cookie), base, actor,
      uses: async () => (await db.campaignExecutionAuthorization.findUniqueOrThrow({ where: { id: authorization.id }, select: { uses: true } })).uses,
      sends: () => db.outreachSend.findMany({ where, orderBy: { attempt: 'asc' } }),
      jobs: () => db.outreachSendJob.findMany({ where, orderBy: { createdAt: 'asc' } }),
      eventCount: type => db.outreachBatchEvent.count({ where: { ...where, type } }),
    };
  }

  const counts = () => [smtp.connections, smtp.envelopes, smtp.data, f.externalDials()];
  const revoke = q => post(`/api/campaigns/${q.id}/authorizations/${q.authorization.id}/revoke`, {}, q.actor.cookie);
  const reply = (actor, contactRef, details = {}) => post(`${outreach}/replies`, { contactRef, classification: 'POSITIVE', ...details }, actor.cookie);
  const unchanged = async (q, before) => {
    assert.deepEqual(counts(), before);
    assert.equal(await q.uses(), 0);
    assert.equal(await q.eventCount('SEND_PERMITTED'), 0);
  };
  const accepted = async (q, operation, check) => {
    const [connections, envelopes, data] = counts();
    check(await operation(q));
    assert.deepEqual(counts(), [connections + 1, envelopes + 1, data + 1, 0]);
    assert.equal(await q.uses(), 1);
    const sends = await q.sends();
    assert.equal(sends.length, 1);
    assert.equal(sends[0].deliveryState, 'ACCEPTED');
    assert.equal(sends[0].authorizationUse, 1);
    assert.equal(await q.eventCount('SEND_PERMITTED'), 1);
    return sends[0];
  };
  const checkAccepted = res => assert.equal(verify(res, 201).sent, 1);
  const checkWorkerAccepted = result => {
    assert.equal(result.claimed, 1);
    assert.equal(result.done, 1);
  };

  for (const [entry, invoke, check, number] of [
    ['HTTP', q => q.send(), checkAccepted, '01'],
    ['Worker', () => f.worker.runOnce(), checkWorkerAccepted, '02'],
  ]) {
    await t.test(`A01-${number} ${entry} checks replies and revoked grants after preflight`, async st => {
      await accepted(await queued(), invoke, check);
      for (const action of ['reply', 'revoke']) {
        const q = await queued();
        const before = counts();
        const result = await beforeDispatch(st, f, () => invoke(q), async () => {
          assert.equal((await q.jobs())[0].state, entry === 'Worker' ? 'CLAIMED' : 'PENDING');
          if (action === 'reply') {
            const row = verify(await reply(q.actor, q.draft.contactRef), 201);
            const stored = await db.outreachDraft.findUniqueOrThrow({ where: { id: q.draft.id } });
            assert.equal(stored.contactReplyStopId, row.id);
          } else {
            assert.equal(verify(await revoke(q), 201).state, 'REVOKED');
          }
        });
        if (entry === 'HTTP' && action === 'reply') assert.equal(verify(result, 201).skipped, 1);
        if (entry === 'HTTP' && action === 'revoke') verify(result, 409, 'CAMPAIGN_AUTHORIZATION_REVOKED');
        if (entry === 'Worker') {
          assert.equal(result.claimed, 1);
          if (action === 'revoke') assert.equal((await q.jobs())[0].lastError, 'CAMPAIGN_AUTHORIZATION_REVOKED');
        }
        const sends = await q.sends();
        assert.deepEqual(sends.map(s => s.error), action === 'reply' ? ['AUTO_STOPPED_CONTACT_REPLIED'] : []);
        await unchanged(q, before);
        if (action === 'revoke' && entry === 'HTTP') {
          assert.equal((await f.worker.runOnce()).claimed, 1);
          await unchanged(q, before);
        }
      }
    });
  }

  for (const [entry, invoke, check, number] of [
    ['HTTP', q => q.send(), checkAccepted, '03'],
    ['Worker', () => f.worker.runOnce(), checkWorkerAccepted, '04'],
  ]) {
    await t.test(`A01-${number} ${entry} updated draft, jurisdiction and public unsubscribe`, async st => {
      const edited = await queued(admin, {}, async ({ base, draft, input }) => {
        verify(await request(`${base}/drafts/${draft.id}`, { method: 'PATCH', cookie: admin.cookie,
          body: { ...input, subject: 'Revised synthetic draft' } }), 200);
      });
      await accepted(edited, invoke, check);
      const before = counts();
      const drift = await queued();
      const driftResult = await beforeDispatch(st, f, () => invoke(drift), async () => {
        // Inject persisted version drift across the final check of an already approved fixture.
        await db.outreachDraft.update({ where: { id: drift.draft.id }, data: { body: 'Different stored revision' } });
      });
      if (entry === 'HTTP') {
        verify(driftResult, 409, 'OUTREACH_DRAFT_NOT_APPROVED');
        assert.equal(verify(await revoke(drift), 201).state, 'REVOKED');
        assert.equal((await f.worker.runOnce()).claimed, 1);
      } else {
        assert.equal(driftResult.claimed, 1);
        assert.equal((await drift.jobs())[0].lastError, 'OUTREACH_DRAFT_NOT_APPROVED');
      }
      await unchanged(drift, before);
      assert.equal((await drift.sends()).length, 0);

      const german = await queued(admin, { countryCode: 'DE' });
      const jurisdiction = await invoke(german);
      if (entry === 'HTTP') assert.equal(verify(jurisdiction, 201).skipped, 1);
      else assert.equal(jurisdiction.claimed, 1);
      assert.deepEqual((await german.sends()).map(s => s.error), ['JURISDICTION_CONSENT_REQUIRED']);
      await unchanged(german, before);

      const unsubscribed = await queued();
      const { token } = verify(await post(`${outreach}/unsubscribe-tokens`, { contactRef: unsubscribed.draft.contactRef }, admin.cookie), 201);
      const result = await beforeDispatch(st, f, () => invoke(unsubscribed), async () => {
        assert.equal((await post('/api/public/outreach/unsubscribe', { token })).status, 201);
        assert.equal(await db.outreachConsent.count({ where: { workspaceId: admin.workspaceId,
          contactRef: unsubscribed.draft.contactRef, status: 'OPT_OUT' } }), 1);
      });
      if (entry === 'HTTP') assert.equal(verify(result, 201).skipped, 1);
      else assert.equal(result.claimed, 1);
      assert.deepEqual((await unsubscribed.sends()).map(s => s.error), ['OUTREACH_OPTED_OUT']);
      await unchanged(unsubscribed, before);
    });
  }

  await t.test('A02-01 company name, corporate domain, workspace and vacation reply', async () => {
    await accepted(await queued(), q => q.send(), checkAccepted);
    const byName = await queued(admin, { companyName: 'Synth Same Name', recipientEmail: 'a@different.test' });
    const byDomain = await queued(admin, { companyName: 'Another Label', recipientEmail: 'b@shared.test' });
    const isolated = await queued(other, byDomain.input);
    const vacation = await queued(admin);
    verify(await reply(admin, vacation.draft.contactRef, { classification: 'OUT_OF_OFFICE' }), 201);
    const source = verify(await post(batches, { name: 'Existing reply source' }, admin.cookie), 201);
    const sender = verify(await post(`${batches}/${source.id}/drafts`, {
      ...byName.input, contactRef: randomUUID(), companyName: '  synth SAME NAME ', recipientEmail: 'reply@source.test',
    }, admin.cookie), 201);
    const before = counts();
    const nameReply = verify(await reply(admin, sender.contactRef, { recipientEmail: 'reply@source.test' }), 201);
    const domainReply = verify(await reply(admin, randomUUID(), { recipientEmail: 'reply@shared.test' }), 201);
    for (const q of [byName, byDomain]) {
      assert.equal((await q.jobs())[0].state, 'CANCELLED');
      assert.equal((await db.outreachDraft.findUniqueOrThrow({ where: { id: q.draft.id } })).status, 'SKIPPED');
      assert.equal(verify(await q.send(), 201).sent, 0);
      await unchanged(q, before);
    }
    for (const stopped of [nameReply, domainReply]) {
      assert.equal(await db.notification.count({ where: { workspaceId: admin.workspaceId,
        refId: stopped.id, type: 'outreach.reply.company_auto_stopped' } }), 1);
    }
    assert.equal((await isolated.jobs())[0].state, 'PENDING');
    await accepted(isolated, q => q.send(), checkAccepted);
    await accepted(vacation, q => q.send(), checkAccepted);
  });

  await t.test('A02-02 a reply from another contact on a public domain preserves the follow-up', async () => {
    const recipientEmail = 'a02-public-control-0001@gmail.com';
    const q = await queued(admin, { companyName: 'Synthetic public-mail follow-up', recipientEmail });
    const before = counts();
    const recipientOffset = smtp.recipients.length;
    const contactRef = randomUUID();
    const recorded = verify(await reply(admin, contactRef, {
      recipientEmail: 'a02-public-control-0002@gmail.com',
    }), 201);
    assert.equal(recorded.contactRef, contactRef);
    assert.equal((await q.jobs())[0].state, 'PENDING');
    const draft = await db.outreachDraft.findUniqueOrThrow({ where: { id: q.draft.id } });
    assert.equal(draft.status, 'APPROVED');
    assert.equal(draft.contactReplyStopId, null);
    assert.equal(await db.notification.count({ where: { workspaceId: admin.workspaceId,
      refId: recorded.id, type: 'outreach.reply.company_auto_stopped' } }), 0);
    await unchanged(q, before);
    assert.equal((await q.sends()).length, 0);

    await accepted(q, () => f.worker.runOnce(), checkWorkerAccepted);
    assert.equal((await q.jobs())[0].state, 'DONE');
    assert.deepEqual(smtp.recipients.slice(recipientOffset), [recipientEmail]);
  });

  await t.test('A04-01 T0 form opens and records one touch with zero SMTP envelopes', async () => {
    const before = counts();
    const opens = f.opens();
    const leadId = randomUUID();
    const { formUrl } = f;
    const data = verify(await post(`${outreach}/t0/check`, { leadId, formUrl, countryCode: 'US' }, member.cookie), 201);
    assert.equal(data.channels.form.allowed, true);
    assert.equal(data.channels.form.url, formUrl);
    assert.equal((await f.openForm(data.channels.form.url)).body, 'synthetic contact form');
    assert.equal(f.opens(), opens + 1);
    const touch = { leadId, channel: 'form', target: formUrl, outcome: 'OPENED' };
    verify(await post(`${outreach}/t0/touches`, touch, member.cookie), 201);
    verify(await post(`${outreach}/t0/touches`, touch), 401);
    assert.equal(await db.auditLog.count({ where: { action: 'outreach.t0.touch', workspaceId: admin.workspaceId, target: leadId } }), 1);
    assert.deepEqual(counts(), before);
    await accepted(await queued(), () => f.worker.runOnce(), checkWorkerAccepted);
  });

  await t.test('A03-01 A04-02 accepted DATA vs disconnect, then same-key replay and manual denial', async () => {
    await accepted(await queued(), () => f.worker.runOnce(), checkWorkerAccepted);
    const q = await queued();
    const [connections, envelopes, data] = counts();
    smtp.reply = null;
    try {
      const result = await f.worker.runOnce();
      assert.equal(result.claimed, 1);
      assert.equal(result.failed, 1);
    } finally {
      smtp.reply = '250 accepted';
    }
    const after = [connections + 1, envelopes + 1, data + 1, 0];
    assert.deepEqual(counts(), after);
    const [unknown] = await q.sends();
    assert.equal(unknown.deliveryState, 'UNCONFIRMED');
    assert.equal(unknown.authorizationUse, 1);
    const [sameKey] = await q.jobs();
    assert.equal(sameKey.idempotencyKey, createHash('sha256').update(`${q.id}|${q.draft.id}|1`).digest('hex'));
    assert.equal(sameKey.state, 'FAILED');
    assert.equal(sameKey.lastError, 'OUTREACH_HANDOFF_UNCONFIRMED');
    const restarted = await f.freshWorker();
    assert.equal((await restarted.runOnce()).claimed, 0);
    assert.equal(verify(await q.send(), 201).sent, 0);
    verify(await post(`${q.base}/sends/${unknown.id}/retry-approval`, {}, admin.cookie), 409, 'OUTREACH_SEND_RETRY_NOT_CONFIRMED');
    assert.deepEqual(await q.jobs(), [sameKey]);
    assert.deepEqual(await q.sends(), [unknown]);
    assert.equal(await q.uses(), 1);
    assert.equal(await q.eventCount('SEND_PERMITTED'), 1);
    assert.deepEqual(counts(), after);
  });

  await t.test('A03-02 explicit refusal needs one new same-space administrator approval', async st => {
    async function refused() {
      const q = await queued();
      const [connections, envelopes, data] = counts();
      smtp.reply = '451 synthetic refusal';
      try {
        assert.equal((await f.worker.runOnce()).failed, 1);
      } finally {
        smtp.reply = '250 accepted';
      }
      assert.deepEqual(counts(), [connections + 1, envelopes + 1, data + 1, 0]);
      const [first] = await q.sends();
      assert.equal(first.deliveryState, 'NOT_SENT');
      assert.equal(first.smtpStatusCode, 451);
      assert.equal(first.authorizationId, q.authorization.id);
      assert.equal(first.approvalId, q.approval.id);
      assert.equal(await q.uses(), 1);
      return { q, first, retry: `${q.base}/sends/${first.id}/retry-approval` };
    }
    const { q, first, retry } = await refused();
    const before = counts();
    verify(await post(retry, {}, member.cookie), 403);
    verify(await post(retry, {}, other.cookie), 404);
    assert.equal(await db.outreachBatchApproval.count({ where: { ...q.where, retryOfSendId: first.id } }), 0);
    const pending = verify(await post(retry, {}, admin.cookie), 201);
    const decision = `${q.base}/approvals/${pending.id}/decide`;
    verify(await post(decision, { decision: 'approve' }, member.cookie), 403);
    verify(await post(decision, { decision: 'approve' }, other.cookie), 404);
    assert.equal((await f.worker.runOnce()).claimed, 0);
    assert.equal(verify(await q.send(), 201).sent, 0);
    assert.deepEqual(counts(), before);
    assert.equal(await q.eventCount('SEND_PERMITTED'), 1);
    assert.equal(await q.uses(), 1);

    const bothEntered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const decide = f.batches.decideApproval.bind(f.batches);
    let arrivals = 0;
    const spy = st.mock.method(f.batches, 'decideApproval', async (...args) => {
      if (++arrivals === 2) bothEntered.resolve();
      await release.promise;
      return decide(...args);
    });
    const approvals = [post(decision, { decision: 'approve' }, admin.cookie), post(decision, { decision: 'approve' }, admin.cookie)];
    try {
      await Promise.race([bothEntered.promise, ...approvals.map(p => p.then(() => {
        throw new Error('decision returned before both requests reached the barrier');
      }))]);
    } finally {
      release.resolve();
    }
    const results = await Promise.all(approvals);
    spy.mock.restore();
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    checkWorkerAccepted(await f.worker.runOnce());
    assert.deepEqual(counts(), [before[0] + 1, before[1] + 1, before[2] + 1, 0]);
    const sends = await q.sends();
    assert.equal(sends.length, 2);
    const [, second] = sends;
    assert.equal(second.attempt, 2);
    assert.equal(second.draftId, first.draftId);
    assert.equal(second.approvalId, pending.id);
    assert.equal(second.deliveryState, 'ACCEPTED');
    assert.equal(second.authorizationUse, 1);
    assert.equal(second.authorizationId, first.authorizationId);
    assert.notEqual(second.messageId, first.messageId);
    assert.equal((await db.outreachBatchApproval.findUniqueOrThrow({ where: { id: pending.id } })).retryOfSendId, first.id);
    assert.equal(await q.uses(), 1);
    assert.equal(await q.eventCount('SEND_RETRY_APPROVED'), 1);
    assert.equal(await q.eventCount('SEND_PERMITTED'), 2);

    const revoked = await refused();
    const retryApproval = verify(await post(revoked.retry, {}, admin.cookie), 201);
    verify(await post(`${revoked.q.base}/approvals/${retryApproval.id}/decide`, { decision: 'approve' }, admin.cookie), 201);
    assert.equal(verify(await revoke(revoked.q), 201).state, 'REVOKED');
    const parked = counts();
    verify(await revoked.q.send(), 409, 'CAMPAIGN_AUTHORIZATION_REVOKED');
    assert.equal((await f.worker.runOnce()).claimed, 1);
    assert.equal((await revoked.q.sends()).length, 1);
    assert.equal(await revoked.q.uses(), 1);
    assert.equal(await revoked.q.eventCount('SEND_PERMITTED'), 1);
    assert.deepEqual(counts(), parked);
  });

  assert.equal(f.externalDials(), 0);
});
