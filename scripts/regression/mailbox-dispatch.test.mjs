import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyLeadHandoff } from '../../apps/server/dist/followup/lead-handoff-verify.js';
import {
  bindMailbox,
  currentBatchMailbox,
  currentBoundMailbox,
  readMailboxBinding,
  releaseMailboxBinding,
  sameMailboxBinding,
} from '../../apps/server/dist/outreach/mailbox-binding.js';

const uuid = (n) => '20000000-0000-4000-8000-' + String(n).padStart(12, '0');
const workspaceId = uuid(1);
const employee = { id: uuid(2), userId: uuid(3), status: 'active', role: 'member' };
const other = { id: uuid(4), userId: uuid(5), status: 'active', role: 'admin' };
const original = {
  workspaceId,
  mailboxId: uuid(6),
  mailboxUserId: employee.userId,
  mailboxMembershipId: employee.id,
  mailboxOwnershipVersion: 3,
  mailboxBoundAt: new Date(Date.now() - 2000),
};
const batchId = uuid(7);

test('an incomplete, unclassified or changed send instruction cannot authorize a different mailbox', async () => {
  assert.deepEqual(readMailboxBinding(original), original);
  for (const field of Object.keys(original)) {
    const missing = { ...original, [field]: null };
    assert.equal(readMailboxBinding(missing), null);
    const replaced = {
      ...original,
      [field]:
        field === 'mailboxBoundAt'
          ? new Date(+original.mailboxBoundAt + 1)
          : field === 'mailboxOwnershipVersion'
            ? 4
            : uuid(12),
    };
    assert(!sameMailboxBinding(original, readMailboxBinding(replaced)));
    assert.equal(await currentBatchMailbox({}, workspaceId, batchId, original, replaced), null);
  }
  for (const value of [0, -1, 0.1, Infinity, '3'])
    assert.equal(readMailboxBinding({ ...original, mailboxOwnershipVersion: value }), null);
  assert.equal(readMailboxBinding({ ...original, mailboxBoundAt: new Date(NaN) }), null);
  assert.equal(await currentBatchMailbox({}, uuid(20), batchId, original), null);
  assert.equal(await currentBoundMailbox({}, workspaceId, null), null);
});

test('a worker only verifies the original package and keeps local suppression checks', async () => {
  const leadId = uuid(9),
    icpId = uuid(10),
    userId = uuid(11);
  const actor = {
    workspaceId,
    userId,
    role: 'member',
    senderActor: {
      kind: 'service',
      workspaceId,
      principalId: userId,
      jobCode: 'outreach_send',
      attemptId: uuid(12),
    },
  };
  for (const [name, patch, allowed] of [
    ['original', {}, true],
    ['legacy package', { outreach_recommendation: undefined }, false],
    ['no longer recommended', { outreach_recommendation: { icp_id: icpId, recommended: false } }, false],
    ['mismatched profile', { outreach_recommendation: { icp_id: uuid(20), recommended: true } }, false],
    ['malformed answer', { outreach_recommendation: { icp_id: icpId, recommended: 'true' } }, false],
    ['different lead', { lead_id: uuid(25) }, false],
    ['sanctions hold', { sanctions: { status: 'potential_match' } }, false],
    ['no live channel', { company_channels: [] }, false],
    ['opt out', {}, false],
    ['engagement held', {}, false],
  ]) {
    const data = {
      lead_id: leadId,
      status: 'QUALIFIED',
      company: { canonical_company_id: uuid(21) },
      sanctions: { status: 'clear' },
      company_channels: [{ status: 'VALID' }],
      outreach_recommendation: { icp_id: icpId, recommended: true },
      ...patch,
    };
    const calls = [];
    const engine = {
      call: async (who, method, path) => {
        calls.push([who, method, path]);
        return { status: 200, body: { data } };
      },
    };
    const prisma = {
      withWorkspace: async (ws, work) => {
        assert.equal(ws, workspaceId);
        return work({
          qualifiedLead: { findFirst: async () => ({ icpId, snapshot: {} }) },
          followupDelivery: {
            findFirst: async () => ({ id: uuid(22) }),
            findMany: async () => [{ icpId, engagement: { state: 'active', holdReason: null } }],
          },
          followupEngagement: {
            findMany: async () => (name === 'engagement held' ? [{ state: 'paused', holdReason: null }] : []),
          },
          outreachConsent: { findFirst: async () => (name === 'opt out' ? { status: 'OPT_OUT' } : null) },
        });
      },
    };
    const outcome = await verifyLeadHandoff(prisma, engine, actor, leadId);
    assert.deepEqual(calls, [[actor, 'GET', '/leads/' + leadId + '/package']], name);
    assert.equal(outcome.confirmed, allowed, name);
    assert.equal(outcome.lead, null, name);
  }
});

function transaction() {
  const actor = {
    workspaceId,
    userId: employee.userId,
    role: employee.role,
    jti: uuid(8),
    exp: Math.floor(Date.now() / 1000) + 300,
  };
  const box = {
    workspaceId,
    id: original.mailboxId,
    kind: 'shared',
    state: 'ACTIVE',
    ownershipSince: new Date(+original.mailboxBoundAt - 1000),
    membershipId: null,
    ownerUserId: null,
    ownershipVersion: 3,
    address: 'example@outbound.invalid',
    credentialsCiphertext: 'fixture',
    smtpHost: 'smtp.outbound.invalid',
    managementPaused: false,
  };
  const observed = { enabled: true, held: [], as: [], original: { ...original }, looks: [] };
  const tx = {
    async $queryRaw(parts, ...values) {
      const sql = parts.join('?');
      if (sql.includes('FROM public.membership')) {
        assert.equal(values.at(-2), workspaceId);
        observed.as.push(values.at(-1));
        return [{ valid: observed.enabled && values.at(-1) === employee.userId }];
      }
      if (sql.includes('FROM public.session')) {
        assert.equal(values[0], actor.jti);
        return [{ expiresAt: new Date(actor.exp * 1000) }];
      }
      assert(sql.includes('FROM public.outreach_mailbox'));
      assert.deepEqual(values.slice(0, 3), [workspaceId, box.id, box.ownershipVersion]);
      observed.held.push(box.id);
      return [{ id: box.id }];
    },
    membership: {
      async findUnique({ where }) {
        assert.deepEqual(where.userId_workspaceId, { workspaceId, userId: employee.userId });
        return employee;
      },
      async findFirst({ where }) {
        return where.workspaceId === workspaceId &&
          where.id === employee.id &&
          where.userId === employee.userId &&
          where.status === 'active'
          ? employee
          : null;
      },
    },
    outreachMailbox: {
      async findMany({ where, orderBy }) {
        assert.equal(where.workspaceId, workspaceId);
        assert.deepEqual(orderBy, [{ createdAt: 'asc' }, { id: 'asc' }]);
        assert(
          where.OR.some((match) => match.membershipId === employee.id && match.ownerUserId === employee.userId),
        );
        observed.looks.push(where.id ?? null);
        return !where.id || where.id === box.id ? [{ ...box }] : [];
      },
      async findFirst({ where }) {
        assert.deepEqual(where, { workspaceId, id: box.id });
        return { ...box };
      },
    },
    outreachBatch: {
      async findFirst({ where }) {
        assert.deepEqual(where, { workspaceId, id: batchId });
        return observed.original;
      },
    },
  };
  return { tx, box, actor, observed };
}

test('even a shared mailbox uses the submitter’s current employment and the original binding at execution', async () => {
  const { tx, actor, observed, box } = transaction();
  const bound = { workspaceId, ...(await bindMailbox(tx, actor, undefined, original.mailboxBoundAt)) };
  assert.deepEqual(bound, { ...original, mailboxAutoSelected: true });
  assert.equal((await currentBatchMailbox(tx, workspaceId, batchId, bound)).id, box.id);
  assert.deepEqual(observed.held, [box.id, box.id]);
  observed.enabled = false;
  assert.equal(await currentBatchMailbox(tx, workspaceId, batchId, bound), null);
  observed.enabled = true;
  observed.original = { ...original, mailboxUserId: other.userId };
  assert.equal(await currentBatchMailbox(tx, workspaceId, batchId, bound), null);
  observed.original = { ...original };
  Object.assign(box, { kind: 'assigned', ownerUserId: other.userId, membershipId: other.id, ownershipVersion: 4 });
  assert.equal(await currentBatchMailbox(tx, workspaceId, batchId, bound), null);
  Object.assign(box, { ownerUserId: employee.userId, membershipId: employee.id, ownershipVersion: 5 });
  assert.equal(await currentBatchMailbox(tx, workspaceId, batchId, bound), null);
  assert.deepEqual(observed.held, [box.id, box.id]);
  assert(observed.as.every((userId) => userId === employee.userId));
});

test('one-click confirmation is bound to the account and version inspected during preflight', async () => {
  const { tx, actor, box, observed } = transaction();
  const at = original.mailboxBoundAt;
  const picked = new Map([[null, { id: box.id, version: box.ownershipVersion }]]);
  assert.deepEqual(
    { workspaceId, ...(await bindMailbox(tx, actor, null, at, picked)) },
    {
      ...original,
      mailboxAutoSelected: true,
    },
  );
  // Even if another default is available, there is no replacement after selection.
  const unavailable = new Map([[null, { id: uuid(18), version: 1 }]]);
  const changed = (err) => err.getResponse?.().error?.code === 'OUTREACH_MAILBOX_CHANGED';
  await assert.rejects(bindMailbox(tx, actor, null, at, unavailable), changed);
  await assert.rejects(bindMailbox(tx, actor, null, at, new Map()), changed);
  box.ownershipVersion++;
  await assert.rejects(bindMailbox(tx, actor, null, at, picked), changed);
  assert.deepEqual(observed.looks, [original.mailboxId, uuid(18), original.mailboxId]);
});

test('withdrawal detaches the automatic choice, keeps the explicit one and forgets both grants', async () => {
  const { tx, actor, box } = transaction();
  const reset = {
    mailboxBoundAt: null,
    mailboxUserId: null,
    mailboxMembershipId: null,
    mailboxOwnershipVersion: null,
    mailboxAutoSelected: false,
  };
  for (const explicit of [true, false]) {
    const selected = await bindMailbox(tx, actor, explicit ? box.id : null, original.mailboxBoundAt);
    assert.equal(selected.mailboxAutoSelected, !explicit);
    const update = releaseMailboxBinding(selected);
    assert.deepEqual(update, explicit ? reset : { ...reset, mailboxId: null });
    assert.equal(readMailboxBinding({ workspaceId, ...selected, ...update }), null);
  }
  assert.deepEqual(releaseMailboxBinding({ mailboxBoundAt: null, mailboxAutoSelected: false }), {});
});

test('an unavailable explicit account cannot fall back and a database failure must remain retryable', async () => {
  const { tx, actor, observed } = transaction();
  await assert.rejects(
    bindMailbox(tx, actor, uuid(29), original.mailboxBoundAt),
    (err) => err.getResponse?.().error?.code === 'OUTREACH_MAILBOX_CHANGED',
  );
  assert.deepEqual(observed.looks, [uuid(29)]);
  assert.deepEqual(observed.held, []);
  tx.$queryRaw = async () => {
    throw new Error('temporary database error');
  };
  await assert.rejects(currentBoundMailbox(tx, workspaceId, original), /temporary database error/);
});
