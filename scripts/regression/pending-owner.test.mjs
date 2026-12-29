import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { FollowupEngagementsController } from '../../apps/server/dist/followup/engagements.controller.js';
import { resolveMemberLeadAssignment } from '../../apps/server/dist/followup/member-lead-access.js';
import { canonicalDigest } from '../../apps/server/dist/followup/followup-outcome.service.js';
import { readPurchases } from '../../apps/server/dist/purchases/purchase-read.js';
import { replayPurchase } from '../../apps/server/dist/purchases/purchase-results.js';
import { PurchaseQuoteService } from '../../apps/server/dist/purchases/purchase-quote.service.js';
import { PurchaseService } from '../../apps/server/dist/purchases/purchase.service.js';
import {
  canAccessFollowupEngagement, canAccessPurchaseProject, canAccessPurchaseSource, canReadPurchaseProjectQuotes,
  canWritePurchaseProject,
  linkSource, visibleFollowupEngagementWhere, visiblePurchaseProjectWhere, visiblePurchaseSourceWhere,
} from '../../apps/server/dist/purchases/purchase-sources.js';

const workspaceId = randomUUID(), userId = randomUUID(), projectId = randomUUID(), engagementId = randomUUID();
const member = { id: randomUUID(), admin: false }, admin = { id: randomUUID(), admin: true };
const previous = randomUUID(), active = { status: 'active', user: { status: 'active' } };
const pending = { ownerMembershipId: previous, owner: { ...active, status: 'paused' } };
const denied = code => error => error.getResponse().error.code === code;

// These existing handover scenarios run in a workspace with no classified
// mailbox and no historical send binding. Keep both lookup scopes explicit.
const legacyMail = {
  outreachMailbox: { findFirst: async query => {
    assert.deepEqual(query, { where: { workspaceId, kind: { not: null } }, select: { id: true } });
    return null;
  } },
  outreachBatch: { findFirst: async query => {
    assert.deepEqual(query, { where: { workspaceId, mailboxBoundAt: { not: null } }, select: { id: true } });
    return null;
  } },
};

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
      assert.equal(canWritePurchaseProject(admin, project), false);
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
    ...legacyMail,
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

function purchaseFixture(actor, project, prior, mailOwner) {
  const writes = [];
  const ctx = { userId, workspaceId, role: actor.admin ? 'admin' : 'member' };
  const sellerCompanyId = project.sellerCompanyId ?? randomUUID();
  const tx = {
    ...legacyMail,
    $executeRaw: async () => {},
    async $queryRaw(sql, ...args) {
      if (sql.join('').includes('public.session')) return [{ jti: 'test' }];
      if (sql.join('').includes('followup_thread')) return [{ state: 'linked', engagementId }];
      if (sql.join('').includes('followup_engagement')) return [{ ownerId: mailOwner }];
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

test('pending handover blocks new project changes even for admins, while preserving reads and active updates', async () => {
  const input = { projectId, version: 1, commandId: randomUUID() };
  const edit = { ...input, kind: 'edit', title: 'Updated', nextStep: 'pending' };
  const intake = { kind: 'intake', projectId, commandId: randomUUID(), source: {
    kind: 'email', account: 'shared', externalId: randomUUID(), summary: 'inquiry', occurredAt: new Date().toISOString(),
  } };
  for (const owner of [pending.owner, { ...active, user: { status: 'disabled' } }]) {
    const f = purchaseFixture(admin, { ...pending, owner });
    for (const command of [
      edit, intake, { ...input, kind: 'confirm', buyerName: 'Buyer', evidence: 'proof' },
      { ...input, kind: 'revoke', reason: 'review' },
      { ...input, kind: 'correct', eventId: randomUUID(), reason: 'review' },
      { ...input, kind: 'accept', nextStep: 'call', evidence: 'proof' },
      { ...input, kind: 'outcome', outcome: 'quote', occurredAt: new Date().toISOString(), evidence: 'proof' },
    ]) await assert.rejects(f.act(command), denied('PURCHASE_PERMISSION_REQUIRED'));
    assert.deepEqual(f.writes, []);
  }
  for (const project of [{ ownerMembershipId: null }, { ownerMembershipId: member.id, owner: active }]) {
    const f = purchaseFixture(admin, project);
    await f.act(edit);
    assert.equal(f.writes[0].title, 'Updated');
  }
  assert.equal(canReadPurchaseProjectQuotes(admin, pending), true);
});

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
  const state = { ownerId, version: 1, writes: 0, audits: 0, receipts: new Map(), actor: member };
  const tx = {
    $executeRaw: async () => {},
    async $queryRaw(sql, ...args) {
      const query = sql.join('');
      if (query.includes('workspaceStatus')) {
        return [{ id: state.actor.id, role: state.actor.admin ? 'admin' : 'member', workspaceStatus: 'ACTIVE' }];
      }
      if (query.includes('FROM public.session')) {
        assert.match(query, /extract\(epoch FROM clock_timestamp\(\)\)/);
        assert.match(query, /app_employee_undisputed/);
        assert.match(query, /workspace_employee_policy/);
        assert.match(query, /enterprise_owner_activation/);
        return args[3] > Date.now() / 1000 ? [{valid:true}] : [];
      }
      if (query.includes('FROM public.followup_engagement')) {
        assert.match(query, /FOR UPDATE/);
        return [{ ownerId: state.ownerId, version: state.version, state: 'pending_contact' }];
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
        state.version++;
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
    tenant: { workspaceId, userId, role: 'member', exp: Math.floor(Date.now() / 1000) + 300 }, headers: { 'idempotency-key': randomUUID() }, body: {},
  };
  return {
    state, controller, req,
    claim: () => controller.claimOwner(req, engagementId),
    assign: (id, version = 1) => controller.assignOwner(req, engagementId, { ownerMembershipId: id, version }),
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

test('a follow-up assignment cannot use a session that expired after the request guard', async () => {
  const f = followupFixture(null);
  f.req.tenant.exp = 1;
  await assert.rejects(f.claim(), denied('NOT_A_MEMBER'));
  assert.equal(f.state.writes, 0);
  assert.equal(f.state.receipts.size, 0);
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

test('old assignment and clear dialogs cannot overwrite an accepted handover', async () => {
  const f = followupFixture(member.id);
  f.state.actor = admin;
  f.state.version = 2;
  for (const id of [null, randomUUID()]) {
    await assert.rejects(f.assign(id, 1), denied('ENGAGEMENT_VERSION_CONFLICT'));
  }
  await assert.rejects(f.controller.assignOwner(f.req, engagementId, {ownerMembershipId:null}), denied('VALIDATION_ERROR'));
  assert.equal(f.state.writes, 0);
  const first = await f.assign(null, 2);
  assert.deepEqual(await f.assign(null, 2), first);
  assert.equal(f.state.version, 3);
  assert.equal(f.state.audits, 1);
});

test('assignment to a different lead of the same buyer is not a grant for this lead', async () => {
  const leadId = randomUUID(), buyerCompanyId = randomUUID();
  const tx = {
    membership: { findFirst: async () => ({ id: member.id, role: 'member' }) },
    followupEngagement: {
      findMany: async ({where}) => {
        assert.equal(where.deliveries.some.leadId, leadId);
        assert.equal(where.OR, undefined);
        return [];
      },
      findFirst: async () => ({ id: engagementId }),
    },
    purchaseProject: {
      findMany: async ({where}) => {
        assert.equal(where.links.some.source.delivery.leadId, leadId);
        assert.equal(where.OR, undefined);
        return [];
      },
      findFirst: async () => ({ id: projectId }),
    },
  };
  const result = await resolveMemberLeadAssignment(tx,workspaceId,userId,{ leadId, buyerCompanyId });
  assert.equal(result.hasAssignedOwner,true);
  assert.equal(result.assigned,false);
  assert.equal(result.canAccessLead,false);
});

test('legacy opportunity list, details and totals exclude imported projects before paging', async () => {
  const {QgoService,visibleOpportunityCounts} = await import('../../apps/server/dist/qgo/qgo.service.js');
  const hidden = Array.from({length:128}, () => ({id:randomUUID(),sao:{id:randomUUID()}}));
  const visible = {id:randomUUID(),sao:null,createdAt:new Date(),updatedAt:new Date()};
  const tx = {
    membership: {findFirst: async () => ({id: member.id, role:'member',workspace:{
      status:'ACTIVE',onboardingCompanyId:'seller',purchaseMode:{sellerCompanyId:'seller'},
    }})},
    purchaseProject: {
      findFirst: async ({where}) => hidden.find(r => r.id === where.id) ?? null,
      findMany: async ({where}) => {
        assert.equal(where.NOT.OR[1].ownerMembershipId,member.id);
        return hidden.filter(r => where.id.in.includes(r.id));
      },
    },
    qgo: {
      findMany: async ({where,cursor,take}) => {
        if(where.id) {
          assert.deepEqual(where.id.in,[visible.id]);
          return [visible];
        }
        if(cursor)assert.equal(cursor.id,hidden.at(-1).id);
        return cursor ? [visible] : [...hidden,visible].slice(0,take);
      },
      findFirst: async () => assert.fail('read restricted opportunity'),
    },
  };
  const ctx = {workspaceId,userId};
  const service = new QgoService({withWorkspace:(_,fn)=>fn(tx)});
  await assert.rejects(service.detail(ctx,hidden[0].id),denied('NOT_FOUND'));
  const page = await service.list(ctx,{limit:1});
  assert.deepEqual(page.data.map(r=>r.id),[visible.id]);
  assert.equal(page.hasMore,false);
  assert.deepEqual(await visibleOpportunityCounts(tx,ctx),{qgos:1,saos:0});
});

test('legacy QGO writes recheck visibility on a completed claim and after a first write', async () => {
  const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
  const {IdempotencyInterceptor} = api('./dist/shared/idempotency.interceptor.js');
  const {QgoController} = api('./dist/qgo/qgo.controller.js');
  const {Reflector} = api('@nestjs/core');
  const {firstValueFrom,of} = api('rxjs');
  const leadRef = randomUUID(), seller = randomUUID();
  const qgo = {id:projectId,leadRef};
  const tx = {
    membership: {findFirst:async () => ({id:member.id,role:'member',workspace:{
      status:'ACTIVE',onboardingCompanyId:seller,purchaseMode:{sellerCompanyId:seller},
    }})},
    qgo: {findFirst:async ({where}) => where.id === projectId ? qgo : null},
    purchaseProject: {findFirst:async ({where}) => {
      assert.equal(where.id,projectId);
      return visible ? null : {id:projectId};
    }},
  };
  let visible;
  for (const [handler,data,id] of [
    [QgoController.prototype.promote,{qgo},undefined],
    [QgoController.prototype.accept,qgo,projectId],
    [QgoController.prototype.decline,qgo,projectId],
  ]) {
    const req = {method:'POST',tenant:{userId,workspaceId},path:'/api/example',route:{path:'/api/example'},
      headers:{'idempotency-key':randomUUID()},params:id?{id}:{},body:{leadRef}};
    const context = {getClass:()=>QgoController,getHandler:()=>handler,switchToHttp:()=>({getRequest:()=>req,getResponse:()=>({
      statusCode:201,status:code=>assert.equal(code,201),
    })})};
    const stored = {responseStatus:201,requestHash:'same',responseBody:{data}};
    let executions = 0, completions = 0, cacheHit = true;
    const interceptor = new IdempotencyInterceptor({
      requestHash:()=> 'same',
      claim:async()=>cacheHit?{kind:'existing',record:stored}:{kind:'claimed',id:'reservation'},
      complete:async (workspace, reservation, status, body) => {
        assert.deepEqual([workspace,reservation,status,body],[workspaceId,'reservation',201,stored.responseBody]);
        completions++;
        return true;
      },
      release:async()=>assert.fail('a completed claim must not be released'),
    },new Reflector(),{withWorkspace:(_,fn)=>fn(tx)});
    const replay = () => firstValueFrom(interceptor.intercept(context,{handle:()=>{
      executions++;
      return of(stored.responseBody);
    }}));
    visible = false;
    await assert.rejects(replay(),denied('NOT_FOUND'));
    visible = true;
    assert.deepEqual(await replay(),stored.responseBody);
    assert.equal(executions,0);
    visible = false;
    cacheHit = false;
    await assert.rejects(replay(),denied('NOT_FOUND'));
    assert.equal(executions,1);
    assert.equal(completions,1);
  }
});

test('follow-up rollback also closes lead handoff verification', async () => {
  const controller = new FollowupEngagementsController({}, {FOLLOWUP_ENGAGEMENTS_ENABLED:false}, {});
  await assert.rejects(controller.verifyHandoff({}, randomUUID()), denied('NOT_FOUND'));
});

test('outcome requests check the old receipt under the projection lock and commit it with the result', async () => {
  const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
  const {SaoController} = api('./dist/qgo/sao.controller.js');
  const {IdempotencyInterceptor} = api('./dist/shared/idempotency.interceptor.js');
  const {Reflector} = api('@nestjs/core');
  const {firstValueFrom,of} = api('rxjs');
  const bypass = new IdempotencyInterceptor({},new Reflector(),{});
  assert.equal(await firstValueFrom(bypass.intercept({getHandler:()=>SaoController.prototype.addOutcome},
    {handle:()=>of('route')})), 'route');
  const saoId=randomUUID(), seller=randomUUID(), key=randomUUID();
  const result={id:randomUUID(),saoId};
  const req={tenant:{workspaceId,userId},params:{id:saoId},headers:{'idempotency-key':key}};
  const events=[];
  let stored, visible=true;
  const tx={
    $executeRaw:async () => events.push('lock'),
    idempotencyRecord:{
      findMany:async ({where})=>{
        assert.deepEqual(where,{workspaceId,key,scope:{equals:'POST /api/saos/:id/outcomes/'+saoId,mode:'insensitive'}});
        events.push('lookup');
        return stored ? [stored] : [];
      },
      create:async ({data})=>{ events.push('save');stored=data; },
    },
    opportunityOutcome:{findFirst:async()=>({sao:{qgoId:projectId}})},
    membership:{findFirst:async()=>({id:member.id,role:'member',workspace:{
      status:'ACTIVE',onboardingCompanyId:seller,purchaseMode:{sellerCompanyId:seller},
    }})},
    purchaseProject:{findFirst:async()=>visible?null:{id:projectId}},
  };
  const controller=new SaoController({addOutcome:async()=>{events.push('write');return result;}},
    {withWorkspace:async (_,fn)=>{events.push('begin');const r=await fn(tx);events.push('commit');return r;}},
    {requestHash:JSON.stringify});
  const post=(note='one')=>controller.addOutcome(req,saoId,{outcome:'MEETING_BOOKED',note});
  assert.deepEqual(await post(),{data:result});
  assert.deepEqual(events,['begin','lock','lookup','write','save','commit']);
  assert.deepEqual(await post(),{data:result});
  assert.deepEqual(await controller.addOutcome({...req,params:{id:saoId.toUpperCase()}},saoId.toUpperCase(),
    {outcome:'MEETING_BOOKED',note:'one'}), {data:result});
  await assert.rejects(post('two'),denied('IDEMPOTENCY_KEY_REUSED'));
  visible=false;
  await assert.rejects(post(),denied('NOT_FOUND'));
  assert.equal(events.filter(e=>e==='write').length,1);
  assert.equal(events.filter(e=>e==='save').length,1);
});

test('single and bulk chat intake check the existing project and lock its active owner before registration', async () => {
  const { ChannelChatQueryController } = await import('../../apps/server/dist/channels/chat/channel-chat-read.controller.js');
  const conversationId = randomUUID(), messageId = randomUUID(), account = randomUUID(), occurredAt = new Date();
  const repo = {
    getConversation: async () => ({id: conversationId, channel_account_id: account}),
    getMessage: async () => ({id: messageId, conversation_id: conversationId, direction: 'incoming', created_at: occurredAt}),
  };
  for (const project of [pending, {ownerMembershipId: previous, owner: active}]) {
    // The fixture reports the previous owner's status as inactive at the locking read.
    const f = purchaseFixture(admin, project);
    const controller = new ChannelChatQueryController({verifiedPurchaseAccounts:async()=>[account]},repo,f.db);
    await assert.rejects(controller.purchaseSource({tenant:f.ctx},conversationId,messageId,{projectId}),
      denied('PURCHASE_PERMISSION_REQUIRED'));
    await assert.rejects(new PurchaseService(f.db,{}).assignVerifiedChatSources(f.ctx,{
      commandId:randomUUID(),conversationId,sources:[{account,externalId:messageId,occurredAt}],
      target:{mode:'existing',projectId},
    }),denied('PURCHASE_PERMISSION_REQUIRED'));
    assert.deepEqual(f.writes,[]);
  }
});

test('linked mail requires current follow-up authority before a new purchase can use it', async () => {
  const { resolveSource } = await import('../../apps/server/dist/purchases/purchase-sources.js');
  const id = randomUUID(), threadId = randomUUID();
  const source = { id, origin: 'mail', links: [], threadId, externalId: randomUUID() };
  let ownerId = member.id, enabled = true, linked = true;
  const tx = {
    purchaseSource: { findFirst: async () => source },
    async $queryRaw(sql, ...values) {
      const q = sql.join('');
      assert.match(q, /FOR SHARE/);
      assert.equal(values[0], workspaceId);
      if (q.includes('followup_thread')) {
        assert.equal(values[1], threadId);
        return [{ state: linked ? 'linked' : 'pending', engagementId }];
      }
      if (q.includes('followup_engagement')) {
        assert.equal(values[1], engagementId);
        return [{ ownerId }];
      }
      assert.match(q, /u.status = 'active'/);
      return enabled ? [{ id: ownerId }] : [];
    },
  };
  const resolve = actor => resolveSource(tx, workspaceId, undefined, {sourceId: id}, undefined, actor);
  assert.equal((await resolve(member)).id, id);
  ownerId = previous;
  await assert.rejects(resolve(member), denied('PURCHASE_PERMISSION_REQUIRED'));
  assert.equal((await resolve(admin)).id, id);
  enabled = false;
  for (const actor of [member, admin]) await assert.rejects(resolve(actor), denied('PURCHASE_PERMISSION_REQUIRED'));
  ownerId = null;
  assert.equal((await resolve(member)).id, id);
  linked = false;
  assert.equal((await resolve(member)).id, id);
});

test('mail visibility precedes pagination and redacts linked event references without changing project progress', async () => {
  const sellerCompanyId = randomUUID(), threadId = randomUUID(), parentId = randomUUID();
  const hidden = Array.from({ length: 101 }, () => randomUUID()), blocked = hidden[0];
  const visible = Array.from({ length: 101 }, () => randomUUID());
  const now = new Date(), calls = [];
  const project = { id: projectId, ownerMembershipId: member.id, owner: active, buyer: null, buyerId: null,
    state: 'pending', links: [{sourceId: blocked, source: {deliveryId: null}}],
    events: [{id: randomUUID(), kind: 'mail_received', version: 1, occurredAt: now,
      detail: { sourceId: blocked, sourceIds: [blocked], inquiryIds: [blocked], threadId, parentId }}] };
  const tx = {
    ...legacyMail,
    membership: {findMany: async () => [{id: member.id, userId, user: { email:'test@example.invalid' }, role:'member'}]},
    workspace: {findUniqueOrThrow: async () => ({status:'ACTIVE', onboardingCompanyId:sellerCompanyId,
      purchaseMode:{mode:'active',sellerCompanyId}})},
    qgo: {findMany:async()=>[]}, followupDelivery: {findMany:async()=>[]},
    purchaseProject: {findMany:async()=>[project]},
    purchaseSource: {
      findFirst:async()=>({id:blocked,createdAt:now}),
      findMany:async({take,where})=>{
        if (!take) return where.AND[1].id.in.map(id=>({id,kind:'email',origin:'mail',links:[],occurredAt:now}));
        calls.push(where);
        assert.ok(calls.length<=2);
        return (calls.length===1?hidden:visible).map(id=>({id,createdAt:now}));
      },
    },
    async $queryRaw(sql,ws,ids) {
      assert.equal(ws,workspaceId);
      assert.match(sql.join(''),/followup_thread/);
      return ids.filter(id=>hidden.includes(id)).map(id=>({id}));
    },
  };
  const read = input => readPurchases({withWorkspace:(_,fn)=>fn(tx)}, {workspaceId,userId},input);
  const output = await read({});
  assert.equal(calls.length,2);
  assert.equal(calls[1].AND[1].OR[1].id.lt,hidden.at(-1));
  assert.deepEqual(output.sources.map(s=>s.id),visible.slice(0,100));
  assert.equal(output.nextSourceCursor,visible[99]);
  assert.equal(output.projects[0].state,'pending');
  assert.deepEqual(output.projects[0].sourceIds,[]);
  for (const id of [blocked,threadId,parentId]) assert(!JSON.stringify(output).includes(id));
  assert.equal(project.events[0].detail.sourceId,blocked);
  await assert.rejects(read({sourceBefore:blocked}),denied('PURCHASE_INVALID'));
});

test('new outcomes recheck the source inherited from a prior quote for members and admins', async () => {
  const buyerId = randomUUID(), occurredAt = new Date(Date.now() - 2000);
  const mail = {id:randomUUID(),kind:'email',origin:'mail',threadId:randomUUID(),externalId:randomUUID(),occurredAt};
  const other = {id:randomUUID(),kind:'manual',origin:'manual',occurredAt};
  const events = [
    {id:randomUUID(),kind:'accepted',version:1,occurredAt,detail:{buyerId,evidence:'inquiry',inquiryIds:[mail.id,other.id]}},
    {id:randomUUID(),kind:'quote',version:2,occurredAt,detail:{evidence:'quote',sourceId:mail.id}},
  ];
  const seed = {buyerId,sellerCompanyId:randomUUID(),version:2,state:'quoted',ownerMembershipId:member.id,owner:active,events,
    links:[mail,other].map(source=>({source}))};
  for (const source of [mail,other]) source.sellerCompanyId=seed.sellerCompanyId;
  const command = {kind:'outcome',projectId,version:2,commandId:randomUUID(),outcome:'lost',
    evidence:'result',occurredAt:new Date().toISOString()};
  for (const actor of [member,admin]) {
    for (const outcome of ['lost','quote','won']) {
      const f = purchaseFixture(actor,seed,null,previous);
      const input = {...command,outcome,...(outcome==='won'?{currency:'USD',amount:'75',transactionRef:'fixture'}:{})};
      for (const args of [{...input,sourceId:mail.id},input]) {
        await assert.rejects(f.act(args),denied('PURCHASE_PERMISSION_REQUIRED'));
      }
      assert.deepEqual(f.writes,[]);
    }
    const restored = purchaseFixture(actor,seed,null,member.id);
    await restored.act(command);
    assert.equal(restored.writes.length,2);
    const replacement = purchaseFixture(actor,seed,null,previous);
    await replacement.act({...command,sourceId:other.id});
    assert.equal(replacement.writes[1].sourceId,other.id);
  }
});
