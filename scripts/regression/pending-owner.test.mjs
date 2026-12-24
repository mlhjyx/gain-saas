import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { FollowupEngagementsController } from '../../apps/server/dist/followup/engagements.controller.js';
import { canonicalDigest } from '../../apps/server/dist/followup/followup-outcome.service.js';
import { readPurchases } from '../../apps/server/dist/purchases/purchase-read.js';
import { replayPurchase } from '../../apps/server/dist/purchases/purchase-results.js';
import { PurchaseQuoteService } from '../../apps/server/dist/purchases/purchase-quote.service.js';
import { PurchaseService } from '../../apps/server/dist/purchases/purchase.service.js';
import {
  canAccessFollowupEngagement, canAccessPurchaseProject, canAccessPurchaseSource, canReadPurchaseProjectQuotes,
  linkSource, visibleFollowupEngagementWhere, visiblePurchaseProjectWhere, visiblePurchaseSourceWhere,
} from '../../apps/server/dist/purchases/purchase-sources.js';

const workspaceId = randomUUID(), userId = randomUUID(), projectId = randomUUID(), engagementId = randomUUID();
const member = { id: randomUUID(), admin: false }, admin = { id: randomUUID(), admin: true };
const previous = randomUUID(), active = { status: 'active', user: { status: 'active' } };
const pending = { ownerMembershipId: previous, owner: { ...active, status: 'paused' } };
const denied = code => error => error.getResponse().error.code === code;

test('an unavailable appointment never makes the project, quote, delivery or sole linked source public', () => {
  for (const owner of [undefined, null, { ...active, status: 'paused' }, { ...active, status: 'left' },
    { ...active, status: 'departed' }, { status: 'active', user: { status: 'disabled' } }]) {
    for (const ownerMembershipId of [member.id, previous]) {
      const project = { ownerMembershipId, owner };
      assert.equal(canAccessPurchaseProject(member, project), false);
      assert.equal(canReadPurchaseProjectQuotes(member, project), false);
      assert.equal(canAccessFollowupEngagement(member, { ownerMembershipId, ownerMembership: owner }), false);
      assert.equal(canAccessPurchaseSource(member, [{ active: true, project }]), false);
      assert.equal(canAccessPurchaseProject(admin, project), true);
    }
  }
  const mine = { ownerMembershipId: member.id, owner: active };
  assert.equal(canAccessPurchaseProject(member, mine), true);
  assert.equal(canAccessPurchaseProject(member, { ...mine, ownerMembershipId: previous }), false);
  assert.equal(canAccessPurchaseProject(member, { ownerMembershipId: null }), true);
  assert.equal(canAccessFollowupEngagement(member, { ownerMembershipId: null }), true);
  assert.equal(canAccessPurchaseSource(member, []), true);
  assert.equal(canAccessPurchaseSource(member, [{ active: false, project: mine }]), false);
  assert.equal(canAccessPurchaseSource(member, [{ active: true, project: pending }, { active: true, project: mine }]), true);
});

test('purchase lists, totals, sources and deliveries only select unassigned or currently owned rows', () => {
  const projects = visiblePurchaseProjectWhere(workspaceId, member);
  assert.deepEqual(projects, { workspaceId, OR: [
    { ownerMembershipId: null }, { ownerMembershipId: member.id, owner: { is: active } },
  ] });
  assert.deepEqual(visibleFollowupEngagementWhere(workspaceId, member), { workspaceId, OR: [
    { ownerMembershipId: null }, { ownerMembershipId: member.id, ownerMembership: { is: active } },
  ] });
  const sources = visiblePurchaseSourceWhere(workspaceId, member);
  assert.deepEqual(sources.OR[1].links.some, { active: true, project: projects });
  assert.deepEqual(sources.AND[0].OR[1].delivery.engagement.OR[1], { ownerMembership: { is: active } });
  assert.deepEqual(visiblePurchaseProjectWhere(workspaceId, admin), { workspaceId });
});

test('admin sees the original owner and a masked contact, never the internal handover details', async () => {
  const owner = { ...pending.owner, user: { status: 'active', email: 'former@example.invalid' } };
  const sellerCompanyId = randomUUID();
  const tx = {
    membership: { findMany: async () => [{ id: admin.id, userId, user: { email: 'admin@example.invalid' }, role: 'admin' }] },
    workspace: { findUniqueOrThrow: async () => ({
      status: 'ACTIVE', onboardingCompanyId: sellerCompanyId, purchaseMode: { mode: 'active', sellerCompanyId },
    }) },
    qgo: { findMany: async () => [] }, followupDelivery: { findMany: async () => [] },
    purchaseSource: { findMany: async () => [] },
    purchaseProject: { findMany: async ({ select }) => {
      assert.equal(select.events.where.NOT.kind.startsWith, 'handover_');
      return [{ id: projectId, ownerMembershipId: previous, owner, buyer: null, buyerId: null,
        state: 'pending', events: [], links: [] }];
    } },
  };
  const result = await readPurchases({ withWorkspace: (_, fn) => fn(tx) }, { workspaceId, userId }, {});
  const [row] = result.projects;
  assert.equal(row.ownerMembershipId, previous);
  assert.equal(row.needsHandover, true);
  assert.match(row.formerOwnerName, /\*/);
  assert.ok(!JSON.stringify(result).includes(owner.user.email));
  assert.equal('owner' in row, false);
});

test('handover events preserve the last quote and are never correction targets', () => {
  const now = new Date();
  const events = ['accepted', 'quote', 'handover_offer', 'handover_cancel', 'handover_offer', 'handover_accept']
    .map((kind, i) => ({ kind, version: i + 1, occurredAt: now, id: randomUUID(), detail: { evidence: 'fixture' } }));
  const project = { id: projectId, buyerId: randomUUID(), sourceIds: [], events };
  assert.equal(replayPurchase(project, []).currentEventId, events[1].id);
  for (const event of events.slice(2)) {
    assert.throws(() => replayPurchase({ ...project, events: [...events, {
      id: randomUUID(), version: 7, kind: 'correct', detail: { eventId: event.id, reason: 'fixture' }, occurredAt: now,
    }] }, []), /只能撤回当前报价/);
  }
});

function purchaseFixture(actor, project, prior) {
  const writes = [];
  const ctx = { userId, workspaceId, role: actor.admin ? 'admin' : 'member' };
  const sellerCompanyId = randomUUID();
  const tx = {
    $executeRaw: async () => {},
    async $queryRaw(sql, ...args) {
      if (sql.join('').includes('public.session')) return [{ jti: 'test' }];
      assert.match(sql.join(''), /FOR SHARE OF m, u/);
      return args[1] === previous ? [] : [{ id: args[1] }];
    },
    membership: { findFirst: async () => ({ id: actor.id, role: ctx.role }) },
    workspace: { findUnique: async () => ({
      status: 'ACTIVE', onboardingCompanyId: sellerCompanyId, purchaseMode: { mode: 'active', sellerCompanyId },
    }) },
    purchaseProject: {
      findFirst: async () => ({ id: projectId, version: 1, events: [], buyerId: null, links: [], sellerCompanyId, ...project }),
      updateMany: async ({ data }) => { writes.push(data); return { count: 1 }; },
    },
    purchaseQuoteAttachment: { findFirst: async () => ({ quoteVersion: { project } }) },
    purchaseEvent: { findUnique: async () => prior, create: async ({ data }) => writes.push(data) },
  };
  const db = { withWorkspace: (_, fn) => fn(tx) };
  const service = new PurchaseService(db, {});
  return { act: input => service.act(ctx, input), db, ctx, writes };
}

test('legacy purchase claim and admin assignment cannot overwrite a suspended owner, even before an offer', async () => {
  const input = { projectId, version: 1, commandId: randomUUID() };
  for (const actor of [member, admin]) {
    const f = purchaseFixture(actor, pending);
    await assert.rejects(f.act({ ...input, kind: 'claim' }), denied('PURCHASE_ALREADY_CLAIMED'));
    await assert.rejects(f.act({ ...input, kind: 'assign', ownerMembershipId: member.id }),
      denied(actor.admin ? 'PURCHASE_ALREADY_CLAIMED' : 'PURCHASE_PERMISSION_REQUIRED'));
    assert.deepEqual(f.writes, []);
  }
  const free = purchaseFixture(member, { ownerMembershipId: null });
  await free.act({ ...input, kind: 'claim' });
  assert.equal(free.writes[0].ownerMembershipId, member.id);
  assert.equal(free.writes[0].version, 2);
});

test('replayed opening receipts and attachment downloads recheck access before returning data', async () => {
  const action = { kind: 'open', commandId: randomUUID(), sourceId: randomUUID(), title: 'fixture', products: [], participants: [] };
  const f = purchaseFixture(member, pending, { digest: canonicalDigest({ userId, action }), projectId });
  await assert.rejects(f.act(action), denied('PURCHASE_PERMISSION_REQUIRED'));
  const quotes = new PurchaseQuoteService(f.db, { decryptSecret: () => assert.fail('unexpected decryption') });
  await assert.rejects(quotes.downloadQuoteAttachment(f.ctx, randomUUID(), randomUUID()), denied('PURCHASE_PERMISSION_REQUIRED'));
  assert.deepEqual(f.writes, []);
});

function followupFixture(ownerId) {
  const state = { ownerId, writes: 0, audits: 0, receipts: new Map(), actor: member };
  const tx = {
    $executeRaw: async () => {},
    async $queryRaw(sql, ...args) {
      const query = sql.join('');
      if (query.includes('workspaceStatus')) {
        return [{ id: state.actor.id, role: state.actor.admin ? 'admin' : 'member', workspaceStatus: 'ACTIVE' }];
      }
      if (query.includes('FROM public.session')) return [{valid:true}];
      if (query.includes('FROM public.followup_engagement')) {
        assert.match(query, /FOR UPDATE/);
        return [{ ownerId: state.ownerId, state: 'pending_contact' }];
      }
      if (query.includes('FOR SHARE OF m, u')) {
        return args[1] === previous ? [] : [{ id: args[1] }];
      }
      assert.match(query, /app_can_login_workspace/);
      return [{ allowed: true }];
    },
    auditLog: { create: async () => { state.audits++; } },
    idempotencyRecord: {
      findUnique: async ({ where }) => state.receipts.get(where.workspaceId_scope_key.key),
      create: async ({ data }) => state.receipts.set(data.key, data),
    },
    followupEngagement: {
      update: async ({ where, data }) => {
        assert.deepEqual(where, { workspaceId, id: engagementId });
        assert.deepEqual(data.version, { increment: 1 });
        state.writes++;
        state.ownerId = data.ownerMembershipId;
        return { id: engagementId, ownerMembershipId: data.ownerMembershipId, updatedAt: new Date() };
      },
      findFirst: async ({ where }) => {
        assert.equal(where.workspaceId, workspaceId);
        assert.deepEqual(where.OR, [{ ownerMembershipId: null }, { ownerMembership: { is: active } }]);
        return null;
      },
    },
    followupDelivery: { findUnique: async () => ({ id: randomUUID() }), findFirst: async ({ where }) => {
      if (where.engagement) {
        assert.deepEqual(where.engagement.OR[1], { ownerMembership: { is: active } });
        return null;
      }
      return { id: randomUUID() };
    } },
    qualifiedLead: { findMany: async ({ where }) => {
      assert.deepEqual(where.OR[1].followupDelivery.engagement.OR[1], { ownerMembership: { is: active } });
      return [];
    } },
  };
  const controller = new FollowupEngagementsController(
    { withWorkspace: (_, fn) => fn(tx) }, { FOLLOWUP_ENGAGEMENTS_ENABLED: true },
    { call: () => assert.fail('restricted delivery reached the engine') }, undefined, { record: () => state.audits++ },
  );
  const req = {
    tenant: { workspaceId, userId, role: 'member' }, headers: { 'idempotency-key': randomUUID() }, body: {},
  };
  return {
    state, controller, req,
    claim: () => controller.claimOwner(req, engagementId),
    assign: id => controller.assignOwner(req, engagementId, { ownerMembershipId: id }),
  };
}

test('follow-up read paths cannot return deliveries, draft options or verify an unavailable sole owner', async () => {
  const { controller, req } = followupFixture(previous);
  const leadId = randomUUID();
  await assert.rejects(controller.byId(req, engagementId, {}), denied('NOT_FOUND'));
  await assert.rejects(controller.byQualifiedLead(req, randomUUID(), {}), denied('NOT_FOUND'));
  const { data } = await controller.byLead(req, leadId);
  assert.equal(data.selected, null);
  assert.deepEqual(data.options, []);
  const check = await controller.verifyHandoff(req, leadId);
  assert.equal(check.data.lead, null);
  assert.equal(check.data.confirmed, false);
});

test('follow-up claim, admin assignment and unassignment cannot clear a suspended owner', async () => {
  const f = followupFixture(previous);
  await assert.rejects(f.claim(), denied('ENGAGEMENT_ALREADY_ASSIGNED'));
  f.state.actor = admin;
  await assert.rejects(f.claim(), denied('ENGAGEMENT_ALREADY_ASSIGNED'));
  await assert.rejects(f.assign(null), denied('ENGAGEMENT_ALREADY_ASSIGNED'));
  await assert.rejects(f.assign(member.id), denied('ENGAGEMENT_ALREADY_ASSIGNED'));
  assert.equal(f.state.writes, 0);
  assert.equal(f.state.audits, 0);
  assert.equal(f.state.ownerId, previous);
});

test('ordinary follow-up claim replays once per actor and checks current ownership before replay', async () => {
  const f = followupFixture(null);
  const initial = await f.claim();
  assert.equal(initial.data.ownerMembershipId, member.id);
  assert.deepEqual(await f.claim(), initial);
  f.state.actor = { ...member, id: randomUUID() };
  await assert.rejects(f.claim(), denied('IDEMPOTENCY_KEY_REUSED'));
  f.state.actor = member;
  f.state.ownerId = previous;
  await assert.rejects(f.claim(), denied('ENGAGEMENT_ALREADY_ASSIGNED'));
  assert.equal(f.state.writes, 1);
  assert.equal(f.state.audits, 1);
});

test('admin may still reassign an active follow-up, with one receipt and one version change', async () => {
  const f = followupFixture(member.id);
  f.state.actor = admin;
  const next = randomUUID();
  const initial = await f.assign(next);
  assert.equal(initial.data.ownerMembershipId, next);
  assert.deepEqual(await f.assign(next), initial);
  await assert.rejects(f.assign(null), denied('IDEMPOTENCY_KEY_REUSED'));
  assert.equal(f.state.writes, 1);
  assert.equal(f.state.audits, 1);
});

test('even an admin cannot unlink evidence to force a handover or copy it to a new public project', async () => {
  const f = purchaseFixture(admin, pending);
  const sourceId = randomUUID();
  await assert.rejects(f.act({
    kind: 'unlink', projectId, sourceId, version: 1, commandId: randomUUID(), reason: 'fixture',
  }), denied('PURCHASE_PERMISSION_REQUIRED'));
  assert.deepEqual(f.writes, []);
  const tx = { purchaseLink: {
    findFirst: async ({ where }) => {
      assert.equal(where.workspaceId, workspaceId);
      assert.equal(where.sourceId, sourceId);
      assert.equal(where.active, true);
      assert.deepEqual(where.project.ownerMembershipId, { not: null });
      assert.deepEqual(where.project.NOT.owner.is, active);
      return { projectId };
    },
    create: () => assert.fail('created a new public link'),
  } };
  await assert.rejects(linkSource(tx, workspaceId, randomUUID(), sourceId), denied('PURCHASE_PERMISSION_REQUIRED'));
});
