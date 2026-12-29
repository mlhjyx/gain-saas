import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OutreachHealthController } from '../../apps/server/dist/outreach/outreach-health.controller.js';
import { OutreachHealthService } from '../../apps/server/dist/outreach/outreach-health.service.js';
import { OutreachReconciliationService } from '../../apps/server/dist/outreach/outreach-reconciliation.service.js';
import { OutreachSeedTestController } from '../../apps/server/dist/outreach/outreach-seed-test.controller.js';
import { OutreachSeedTestService } from '../../apps/server/dist/outreach/outreach-seed-test.service.js';
import { OutreachWarmupService } from '../../apps/server/dist/outreach/outreach-warmup.service.js';

const uuid = (n) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0');
const workspaceId = uuid(1);
const domain = 'private.example.invalid';
const address = 'owner@' + domain;
const company = 'team.example.invalid';
const config = { OUTREACH_MAILBOX_OWNERSHIP_ENABLED: true, OUTREACH_HALF_OPEN_BATCH_LIMIT: 4 };
const admin = (n) => ({
  userId: uuid(n),
  workspaceId,
  role: 'admin',
  jti: uuid(n + 50),
  exp: Math.floor(Date.now() / 1000) + 600,
  mailboxOwnership: true,
});
const owner = admin(2);
const other = admin(3);
const seedInput = { domain, provider: 'manual', reportRef: 'private-report', contentHash: 'a'.repeat(64) };
const missing = (code) => (err) => err.getStatus?.() === 404 && err.getResponse().error.code === code;
const missingDomain = missing('OUTREACH_DOMAIN_NOT_FOUND');
const missingBreaker = missing('OUTREACH_BREAKER_NOT_FOUND');

function fixture() {
  const audit = [];
  const auditor = { record: async (row) => audit.push(row) };
  const box = {
    workspaceId,
    id: uuid(4),
    kind: 'personal',
    address,
    domainId: uuid(5),
    state: 'ACTIVE',
    ownershipVersion: 1,
    membershipId: uuid(6),
    ownerUserId: owner.userId,
    managementPaused: false,
    ownershipSince: new Date(Date.now() - 60000),
    weeklyCap: 40,
    dailyCap: 10,
  };
  const team = { ...box, id: uuid(7), kind: 'shared', domainId: uuid(8), address: 'team@' + company };
  const domains = [
    { id: box.domainId, domain, mailboxes: [box] },
    { id: team.domainId, domain: company, mailboxes: [team] },
  ];
  const records = [
    { workspaceId, scope: 'mailbox', scopeRef: address, state: 'OPEN' },
    { workspaceId, scope: 'domain', scopeRef: domain, state: 'OPEN' },
    { workspaceId, scope: 'domain', scopeRef: company, state: 'OPEN' },
  ];
  const seeds = [];
  const events = [];
  const usage = [];
  // Interpret the Prisma conditions passed by each endpoint, before take / usage.
  const boxes = (where) => {
    assert.equal(where.workspaceId, workspaceId);
    if (!where.OR) return [box, team];
    assert.deepEqual(where.OR[0], { kind: { in: ['shared', 'assigned'] } });
    assert.equal(where.OR[1].kind, 'personal');
    return [team, ...(where.OR[1].id.in.includes(box.id) ? [box] : [])];
  };
  const visibleDomains = (where) => {
    assert.equal(where.workspaceId, workspaceId);
    if (!where.mailboxes) return domains;
    const visible = boxes(where.mailboxes.some);
    return domains.filter(
      (d) => d.mailboxes.some((m) => visible.includes(m)) && (!where.domain || d.domain === where.domain),
    );
  };
  const healthy = (where) => {
    assert.equal(where.workspaceId, workspaceId);
    if (!where.OR) return records;
    return records.filter(
      (r) =>
        (!where.scope || (r.scope === where.scope && r.scopeRef === where.scopeRef)) &&
        where.OR.some((clause) => clause.scope === r.scope && clause.scopeRef.in.includes(r.scopeRef)),
    );
  };
  const tx = {
    async $queryRaw(strings, ...params) {
      const sql = strings.join('?');
      if (sql.includes('FROM public.membership')) return [{ valid: true }];
      if (sql.includes('FROM public.session')) return [{ expiresAt: new Date(Date.now() + 600000) }];
      assert.match(sql, /FROM public.outreach_mailbox/);
      return [box, team]
        .filter((b) => params[1].values.includes(b.id))
        .map((b) => ({ id: b.id, address: b.address, version: b.ownershipVersion }));
    },
    membership: {
      findUnique: async ({
        where: {
          userId_workspaceId: { userId },
        },
      }) => ({
        id: userId === owner.userId ? box.membershipId : uuid(9),
        userId,
        role: 'admin',
        status: 'active',
      }),
      findFirst: async () => ({ id: box.membershipId }),
    },
    outreachMailbox: {
      findMany: async ({ where }) => {
        if (where.domainId) return boxes(where).filter((b) => b.domainId === where.domainId);
        const own =
          where.OR[1].ownerUserId === owner.userId &&
          where.state === box.state &&
          where.managementPaused === box.managementPaused;
        return own ? [box, team] : [team];
      },
    },
    outreachDomain: {
      findMany: async ({ where }) => visibleDomains(where),
      findUnique: async ({ where }) => domains.find((d) => d.domain === where.workspaceId_domain.domain),
      upsert: async ({ create }) => domains.find((d) => d.domain === create.domain) ?? { id: uuid(12) },
      findFirst: async ({ where }) => visibleDomains(where)[0],
    },
    outreachBreaker: {
      findMany: async ({ where }) => healthy(where),
      findFirst: async ({ where }) => healthy(where)[0],
      update: async ({ where: { workspaceId_scope_scopeRef: key }, data }) => {
        const record = records.find((r) => r.scope === key.scope && r.scopeRef === key.scopeRef);
        return { ...Object.assign(record, data) };
      },
    },
    outreachHealthEvent: {
      findMany: async ({ where, take }) => healthy(where).slice(0, take),
      create: async ({ data }) => {
        events.push(data);
        return { id: uuid(10) };
      },
    },
    outreachSeedTest: {
      create: async ({ data }) => {
        const row = { ...data, id: uuid(11) };
        seeds.push(row);
        return row;
      },
      findMany: async ({ where }) =>
        seeds.filter(
          (s) =>
            (!where.domainId || where.domainId === s.domainId) &&
            (!where.domain || visibleDomains(where.domain.is).some((d) => d.id === s.domainId)),
        ),
      findFirst: async ({ where }) =>
        where.id
          ? seeds.find((s) => s.id === where.id && visibleDomains(where.domain.is).some((d) => d.id === s.domainId))
          : seeds.find((s) => s.domainId === where.domainId),
    },
  };
  const db = Object.assign(tx, {
    withWorkspace: async (ws, fn) => {
      assert.equal(ws, workspaceId);
      return fn(tx);
    },
  });
  const mailboxes = {
    usage: async (_, id) => {
      usage.push(id);
      return { dailySent: 2, weeklySent: 5 };
    },
  };
  return {
    tx,
    box,
    team,
    usage,
    records,
    events,
    audit,
    seeds,
    db,
    auditor,
    health: new OutreachHealthService(db, auditor, config),
    warmup: new OutreachWarmupService(db, mailboxes, config),
    seed: new OutreachSeedTestService(db, auditor, config),
    reconciliation: new OutreachReconciliationService(db, auditor, config),
  };
}

function replay(handler, tx, req, data) {
  const key = Reflect.getMetadataKeys(handler).find((item) => item.description === 'CHECK_STORED_RESPONSE');
  assert.ok(key, 'the original workspace-scoped receipt must be rechecked');
  return Reflect.getMetadata(key, handler)(tx, req, { data });
}

test('operational reports include enterprise assets and exclude invisible personal assets before usage and pagination', async () => {
  const { box, team, usage, warmup, seed, health } = fixture();
  await seed.record(owner, seedInput);
  const checklist = await warmup.checklist(other);
  assert.deepEqual(
    checklist.domains.map((d) => d.domain),
    [company],
  );
  assert.deepEqual(usage, [team.id]);
  assert.deepEqual(await seed.list(other), []);
  assert.equal((await seed.list(owner, domain)).length, 1);
  assert.equal((await warmup.checklist(owner)).domains[0].mailboxes[0].address, address);
  for (const key of ['events', 'breakers']) {
    assert.deepEqual(
      (await health.panel(other))[key].map((r) => r.scopeRef),
      [company],
    );
    assert.equal((await health.panel(owner))[key].length, 3);
  }
  box.managementPaused = true;
  assert.equal((await health.panel(owner)).events.length, 1);
  await assert.rejects(seed.list(owner, domain), missingDomain);
});

test('hidden and absent domains or breakers are indistinguishable, with no writes or receipt replay', async () => {
  const { tx, box, seed, seeds, health, events, records, audit } = fixture();
  for (const name of [domain, 'absent.example.invalid']) {
    await assert.rejects(seed.list(other, name), missingDomain);
    await assert.rejects(seed.record(other, { ...seedInput, domain: name }), missingDomain);
    await assert.rejects(health.recover(other, 'domain', name, 'check'), missingBreaker);
    await assert.rejects(health.close(other, 'domain', name, 'check'), missingBreaker);
  }
  await assert.rejects(health.recover(other, 'mailbox', address, 'check'), missingBreaker);
  assert.equal(records[0].state, 'OPEN');
  assert.equal(events.length + seeds.length + audit.length, 0);
  const data = await seed.record(owner, seedInput);
  const recovered = await health.recover(owner, 'mailbox', address, 'check ' + address);
  assert.equal(recovered.state, 'HALF_OPEN');
  const closed = await health.close(owner, 'mailbox', address, 'check ' + address);
  assert.equal(closed.state, 'CLOSED');
  assert.equal(JSON.stringify(audit).includes(domain), false);
  const seedReplay = (tenant) =>
    replay(OutreachSeedTestController.prototype.record, tx, { tenant, body: seedInput }, data);
  const decision = (handler, row, tenant) =>
    replay(handler, tx, { tenant, params: { scope: 'mailbox', scopeRef: address } }, row);
  await seedReplay(owner);
  await assert.rejects(seedReplay(other), missingDomain);
  await assert.rejects(decision(OutreachHealthController.prototype.recover, recovered, other), missingBreaker);
  await decision(OutreachHealthController.prototype.close, closed, owner);
  box.state = 'PAUSED';
  await assert.rejects(seedReplay(owner), missingDomain);
  await assert.rejects(decision(OutreachHealthController.prototype.close, closed, owner), missingBreaker);
});

test('reconciliation retains every handoff and exact counts but requires both sender address and bound mailbox', async () => {
  const { tx, reconciliation, box, team } = fixture();
  const sends = [box, team, box, box, team].map((b, i) => ({
    id: uuid(20 + i),
    batchId: uuid(30 + i),
    draftId: uuid(40 + i),
    status: 'FAILED',
    deliveryState: i === 0 ? null : 'UNCONFIRMED',
    messageId: 'id-' + i + '@' + b.address.split('@')[1],
    mailboxAddress: b.address,
    batch: { workspaceId, mailboxId: i === 2 ? team.id : i === 3 ? null : b.id },
  }));
  sends[4].messageId = 'mismatched@' + domain;
  tx.outreachSend = { findMany: async () => sends };
  tx.outreachDraft = {
    findMany: async ({ where }) => (where.id ? sends.map((s) => ({ id: s.draftId, status: 'APPROVED' })) : []),
  };
  const result = await reconciliation.reconcile(other);
  assert.equal(result.ok, false);
  assert.deepEqual(result.counts, { sends: 5, draftsInScope: 0 });
  assert.deepEqual(
    result.discrepancies.map((d) => d.code),
    Array(5).fill('HANDOFF_UNCONFIRMED'),
  );
  assert.deepEqual(
    result.discrepancies.map((d) => d.messageId),
    [undefined, sends[1].messageId, undefined, undefined, undefined],
  );
  assert.equal((await reconciliation.reconcile(owner)).discrepancies[0].messageId, sends[0].messageId);
});

test('sender guard still enforces private breakers and half-open limits without exposing sender in a 409', async () => {
  const { tx, health } = fixture();
  tx.outreachBreaker.findUnique = async () => ({ state: 'OPEN', reason: address });
  for (const input of [{ mailboxAddress: address }, { domain }]) {
    await assert.rejects(
      health.assertBatchAllowed(other, input),
      (err) => err.getStatus() === 409 && !JSON.stringify(err.getResponse()).includes(domain),
    );
  }
  tx.outreachBreaker.findUnique = async () => ({ state: 'HALF_OPEN' });
  assert.deepEqual(await health.assertBatchAllowed(other, { mailboxAddress: address }), { maxSend: 4 });
});

test('legacy registration survives while orphaned classified domains and their health history stay hidden', async () => {
  const { tx, db, auditor, team, seeds } = fixture();
  const legacy = { ...config, OUTREACH_MAILBOX_OWNERSHIP_ENABLED: false };
  const seed = new OutreachSeedTestService(db, auditor, legacy);
  const health = new OutreachHealthService(db, auditor, legacy);
  const actor = { ...other, mailboxOwnership: undefined };
  const orphans = [];
  let registrations = 0;
  tx.outreachMailbox.findFirst = async () => null;
  tx.outreachBatch = { findFirst: async () => null };
  tx.outreachDomain.findMany = async ({ where }) => {
    assert.equal(where.requiresMailbox, true);
    assert.deepEqual(where.mailboxes.none, { workspaceId, kind: null });
    return orphans;
  };
  tx.outreachDomain.findFirst = async ({ where }) => {
    assert.deepEqual(where.OR, [{ requiresMailbox: false }, { mailboxes: { some: { workspaceId, kind: null } } }]);
    return where.domain === company ? { id: team.domainId } : null;
  };
  tx.outreachDomain.upsert = async () => {
    registrations++;
    return { id: team.domainId };
  };
  await seed.record(actor, { ...seedInput, domain: company });
  assert.equal(registrations, 1);
  orphans.push({ domain });
  await seed.record(actor, { ...seedInput, domain: company });
  await assert.rejects(seed.record(actor, seedInput), missingDomain);
  await assert.rejects(seed.record(actor, { ...seedInput, domain: 'absent.example.invalid' }), missingDomain);
  assert.equal(registrations, 1);
  assert.equal(seeds.length, 2);
  const history = async ({ where }) => {
    assert.deepEqual(where.NOT, [
      { scope: 'domain', scopeRef: { equals: domain, mode: 'insensitive' } },
      { scope: 'mailbox', scopeRef: { endsWith: '@' + domain, mode: 'insensitive' } },
    ]);
    return [];
  };
  tx.outreachBreaker.findMany = history;
  tx.outreachHealthEvent.findMany = history;
  await health.panel(actor);
  tx.outreachBatch.findFirst = async () => ({ id: uuid(20) });
  await assert.rejects(health.panel(actor), (err) => err.getStatus?.() === 403);
});

test('only the original scheduled principal gets internal reconciliation, without an employee session or extra data', async () => {
  const actor = {
    workspaceId,
    kind: 'service',
    jobCode: 'outreach_reconciliation',
    principalId: uuid(60),
    attemptId: uuid(61),
  };
  const messageId = 'synthetic@' + domain;
  const tx = {
    async $queryRaw(parts) {
      assert.match(parts.join('?'), /FROM public.followup_service_principal/);
      return [{ id: actor.principalId, revision: '1' }];
    },
    outreachSend: {
      findMany: async ({ select }) => {
        assert.equal(select.batch, undefined);
        assert.equal(select.mailboxAddress, undefined);
        return [
          { id: uuid(62), batchId: uuid(63), draftId: uuid(64), status: 'FAILED', deliveryState: null, messageId },
        ];
      },
    },
    outreachDraft: { findMany: async ({ where }) => (where.id ? [{ id: uuid(64), status: 'APPROVED' }] : []) },
    auditLog: {
      create: async ({ data }) => {
        assert.equal(data.realm, 'service');
        assert.equal(data.detail.discrepancies, 1);
        assert.equal(JSON.stringify(data).includes(domain), false);
      },
    },
  };
  const db = { withWorkspace: async (_, fn) => fn(tx) };
  const reconciliation = new OutreachReconciliationService(db, {}, config);
  await assert.rejects(
    reconciliation.reconcileForWorker({ ...actor, jobCode: 'outreach_health' }, new Date()),
    (err) => err.getStatus?.() === 403,
  );
  const report = await reconciliation.reconcileForWorker(actor, new Date());
  assert.equal(report.discrepancies[0].messageId, messageId);
});
