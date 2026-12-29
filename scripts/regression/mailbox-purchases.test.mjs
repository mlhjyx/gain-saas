import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readPurchases } from '../../apps/server/dist/purchases/purchase-read.js';
import { PurchaseService } from '../../apps/server/dist/purchases/purchase.service.js';
import { canonicalDigest } from '../../apps/server/dist/followup/followup-outcome.service.js';

const id = (n) => '30000000-0000-4000-8000-' + String(n).padStart(12, '0');
const workspaceId = id(1),
  projectId = id(2),
  buyerId = id(3),
  mailboxId = id(4),
  threadId = id(5);
const owner = {
  userId: id(6),
  id: id(7),
  role: 'member',
  status: 'active',
  user: { email: 'owner@example.invalid' },
};
const manager = {
  userId: id(8),
  id: id(9),
  role: 'admin',
  status: 'active',
  user: { email: 'admin@example.invalid' },
};
const source = (n, account, threadId, origin = 'mail') => ({
  id: id(n),
  kind: 'email',
  origin,
  account,
  externalId: id(n + 20),
  threadId,
  occurredAt: new Date(1000 * n),
  createdAt: new Date(1000 * n),
  summary: 'INBOUND_MESSAGE',
  links: [{ projectId }],
  delivery: null,
});
const inbox = source(11, mailboxId, threadId);
const pending = source(12, mailboxId, null);
const pasted = source(13, 'shared', null);
const independent = source(14, 'manual source', null, 'manual');
const lost = source(15, 'shared', null);
const sources = [inbox, pending, pasted, independent, lost];

function fixture(member, enabled = true) {
  const ctx = {
    workspaceId,
    userId: member.userId,
    role: member.role,
    jti: id(10),
    exp: Math.floor(Date.now() / 1000) + 300,
    ...(enabled && { mailboxOwnership: true }),
  };
  const members = [owner, manager];
  const box = {
    workspaceId,
    id: mailboxId,
    kind: 'personal',
    membershipId: owner.id,
    ownerUserId: owner.userId,
    ownershipVersion: 3,
    ownershipSince: new Date(Date.now() - 20000),
    state: 'ACTIVE',
    managementPaused: false,
  };
  const messages = [inbox, pending, pasted].map((s) => ({
    id: s.externalId,
    threadId: s.threadId,
    mailboxId: s === pasted ? null : mailboxId,
    mailboxScope: s === pasted ? 'manual' : 'mailbox:' + mailboxId,
  }));
  const event = (n, kind, detail) => ({
    id: id(n + 50),
    version: n,
    kind,
    detail,
    occurredAt: new Date(30000 + n),
  });
  const ids = [inbox.id, pending.id, pasted.id, independent.id];
  const project = {
    id: projectId,
    buyerId,
    buyer: { name: 'Fixture buyer' },
    state: 'won',
    ownerMembershipId: null,
    owner: null,
    links: ids.map((sourceId) => ({ sourceId, source: { deliveryId: null } })),
    events: [
      event(1, 'mail_received', { sourceId: inbox.id, threadId, parentId: id(70) }),
      event(2, 'accepted', { buyerId, sourceIds: ids, inquiryIds: ids, evidence: 'Purchase recorded' }),
      event(3, 'won', {
        sourceId: inbox.id,
        evidence: 'Agreed',
        transactionRef: 'fixture-order',
        amount: '24',
        currency: 'USD',
      }),
    ],
  };
  const space = {
    status: 'ACTIVE',
    onboardingCompanyId: id(90),
    purchaseMode: { mode: 'active', sellerCompanyId: id(90) },
  };
  const tx = {
    $executeRaw: async () => 1,
    async $queryRaw(strings, ...values) {
      const sql = strings.join('?');
      if (sql.includes('FROM public.purchase_source')) return [];
      if (sql.includes('FROM public.membership')) return [{ valid: true }];
      if (sql.includes('FROM public.session')) return [{ jti: ctx.jti, expiresAt: new Date(ctx.exp * 1000) }];
      assert(sql.includes('FROM public.outreach_mailbox'));
      assert.equal(values[0], workspaceId);
      return [{ id: box.id, version: box.ownershipVersion, address: 'owner@example.invalid' }];
    },
    membership: { findMany: async () => members, findFirst: async () => member, findUnique: async () => member },
    outreachMailbox: {
      findFirst: async () => box,
      findMany: async ({ where }) =>
        where.OR.some((o) => o.ownerUserId === owner.userId && o.membershipId === owner.id) ? [box] : [],
    },
    workspace: { findUniqueOrThrow: async () => space, findUnique: async () => space },
    qgo: { findMany: async () => [] },
    followupDelivery: { findMany: async () => [] },
    purchaseProject: { findMany: async ({ select }) => (select.events ? [project] : []) },
    purchaseSource: {
      findFirst: async () => inbox,
      findMany: async ({ where }) => {
        const ids = where.id?.in ?? where.AND?.find((c) => c.id?.in)?.id.in;
        return sources.filter((s) => (!where.origin || s.origin === where.origin) && (!ids || ids.includes(s.id)));
      },
    },
    followupMessage: {
      async findMany({ where }) {
        assert.equal(where.workspaceId, workspaceId);
        assert.equal(where.direction, 'inbound');
        const allowed = where.AND[0];
        const boxes = allowed.AND?.[0]?.OR?.[0]?.mailboxId?.in ?? [];
        assert.equal(allowed.erasedAt, null);
        assert.equal(allowed.erasureHoldAt, null);
        return messages.filter(
          (row) => where.id.in.includes(row.id) && (row.mailboxId === null || boxes.includes(row.mailboxId)),
        );
      },
    },
  };
  const db = {
    withWorkspace: async (ws, work) => {
      assert.equal(ws, workspaceId);
      return work(tx);
    },
  };
  return { db, ctx, tx, box };
}

test('a company can track a purchase and its value without receiving private mail references', async () => {
  const { db, ctx } = fixture(manager);
  const result = await readPurchases(db, ctx, { focusSourceId: pending.id });
  assert.equal(result.projects[0].state, 'won');
  assert.equal(result.report.totals.reportedAmounts.USD, '24.00');
  assert.equal(result.report.rows[0].primarySourceId, null);
  assert.deepEqual(
    result.sources.map((s) => s.id),
    [pasted.id, independent.id],
  );
  assert.deepEqual(result.projects[0].events[0].detail, {});
  for (const value of [mailboxId, inbox.id, inbox.externalId, pending.id, pending.externalId, threadId, id(70)]) {
    assert.equal(JSON.stringify(result).includes(value), false);
  }
  await assert.rejects(readPurchases(db, ctx, { sourceBefore: inbox.id }), (error) => error.getStatus?.() === 400);
});

test('the owner can trace the original message even without a purchase thread; a flag rollback keeps only manual evidence', async () => {
  const on = fixture(owner);
  const result = await readPurchases(on.db, on.ctx, {});
  assert.deepEqual(
    result.sources.map((s) => s.id),
    [inbox.id, pending.id, pasted.id, independent.id],
  );
  assert.equal(result.report.rows[0].primarySourceId, inbox.id);
  const off = fixture(owner, false);
  const closed = await readPurchases(off.db, off.ctx, {});
  assert.deepEqual(
    closed.sources.map((s) => s.id),
    [pasted.id, independent.id],
  );
  assert.equal(closed.report.totals.reportedAmounts.USD, '24.00');
});

test('an idempotent purchase action cannot expose a personal mail source to a manager', async () => {
  const { db, ctx, tx } = fixture(manager);
  const action = {
    commandId: id(80),
    kind: 'unlink',
    projectId,
    sourceId: pending.id,
    reason: 'Review',
    version: 1,
  };
  tx.purchaseEvent = {
    findUnique: async () => ({
      projectId,
      sourceId: pending.id,
      digest: canonicalDigest({ userId: ctx.userId, action }),
    }),
  };
  await assert.rejects(new PurchaseService(db, {}).act(ctx, action), (error) => error.getStatus?.() === 403);
});

test('a visible receipt cannot survive an ownership change during avatar hydration', async () => {
  const { db, ctx, box } = fixture(owner);
  const avatars = {
    canReadPersonalAvatars: () => true,
    async preparePurchaseProjectTargetsTx(_tx, _ctx, projects, scope) {
      assert.deepEqual(scope.ids, [mailboxId]);
      assert.deepEqual(
        projects[0].sources.map((s) => s.id),
        [inbox.id, pending.id, pasted.id, independent.id],
      );
      return [{ id: projectId }];
    },
    async hydratePurchaseProjectAvatars() {
      box.ownershipVersion += 2;
      return new Map();
    },
  };
  await assert.rejects(
    readPurchases(db, ctx, {}, avatars),
    (error) => error.getResponse?.().error?.code === 'OUTREACH_MAILBOX_CHANGED',
  );
});

test('the original unclassified workspace keeps its legacy purchase scope', async () => {
  const { db, ctx, tx } = fixture(manager, false);
  tx.outreachMailbox.findFirst = async () => null;
  tx.outreachBatch = { findFirst: async () => null };
  const result = await readPurchases(db, ctx, {});
  assert.deepEqual(
    result.sources.map((s) => s.id),
    sources.map((s) => s.id),
  );
  assert.equal(result.report.rows[0].primarySourceId, inbox.id);
});
