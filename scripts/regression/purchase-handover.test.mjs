import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ChatCommandService } from '../../apps/server/dist/channels/chat/chat-command.service.js';
import { WhatsappContentGuardService } from '../../apps/server/dist/content-evidence/whatsapp-content-guard.js';
import { PurchaseQuoteService } from '../../apps/server/dist/purchases/purchase-quote.service.js';
import {
  blocked, handoverCommand, snapshot, PurchaseHandoverController,
} from '../../apps/server/dist/handover/purchase-handover.controller.js';

const person = () => ({ id:randomUUID(), revision:randomUUID() });
const [owner, admin, recipient] = [person(),person(),person()];
const project = {id:randomUUID(), sellerId:randomUUID(), ownerId:owner.id};
const request = {requestId:randomUUID(), projectId:project.id, version:3};
const followup = {id:randomUUID(), projectId:project.id, ownerId:owner.id, sellerId:project.sellerId,
  version:2, shared:false};

test('the server resolves the enterprise, previous owner and receiving identity', () => {
  const valid = cmd => handoverCommand.safeParse({...request,...cmd}).success;
  assert.ok(valid({action:'offer',recipientId:recipient.id}));
  assert.ok(valid({action:'accept'}));
  assert.ok(valid({action:'cancel'}));
  for(const cmd of [
    {action:'offer'}, {action:'offer',recipientId:'bad'}, {action:'accept',recipientId:recipient.id},
    {action:'accept',version:0}, {action:'accept',version:3.5}, {action:'accept',requestId:undefined},
    {action:'accept',admin:true}, {action:'cancel',workspaceId:randomUUID()},
    {action:'offer',recipientId:recipient.id,ownerId:owner.id}, {action:'claim'},
  ]) assert.equal(valid(cmd),false);
});

test('a handover cannot silently move a shared, unowned, differently owned or unrelated follow-up', () => {
  assert.equal(blocked(project,[]),false);
  assert.equal(blocked(project,[followup]),false);
  for(const patch of [{shared:true},{ownerId:null},{ownerId:admin.id},{sellerId:randomUUID()}]) {
    assert.equal(blocked(project,[followup,{...followup,...patch}]),true);
  }
});

test('the offer binds each appointment and the complete project and follow-up revision set', () => {
  const digest=(p=project,v=4,o=owner,a=admin,r=recipient,f=[followup])=>snapshot(p,v,o,a,r,f);
  const original=digest();
  assert.equal(original,digest({...project},4,{...owner},{...admin},{...recipient},[{...followup}]));
  const changed = who => ({ ...who, revision:randomUUID() });
  for(const value of [
    digest({...project,id:randomUUID()}),digest({...project,sellerId:randomUUID()}),digest(project,5),
    digest(project,4,changed(owner)),digest(project,4,owner,changed(admin)),
    digest(project,4,owner,admin,changed(recipient)),digest(project,4,owner,admin,person()),
    ...[[],[{...followup,version:3}],[{...followup,ownerId:admin.id}],[followup,{...followup,id:randomUUID()}]]
      .map(rows=>digest(project,4,owner,admin,recipient,rows)),
  ]) assert.notEqual(value,original);
});

test('identity-only enterprises never open the purchase handover ledger', async () => {
  const controller=new PurchaseHandoverController({ withWorkspace:async (_,fn)=>fn({}) }, { FOLLOWUP_ENGAGEMENTS_ENABLED:true });
  const req={tenant:{workspaceId:randomUUID(),userId:randomUUID(),identityOnly:true,role:'admin'}};
  await assert.rejects(controller.list(req,{}),error=>error.getStatus()===403);
  await assert.rejects(controller.change(req,{...request,action:'accept'}),error=>error.getStatus()===403);
});

test('follow-up rollback disables both handover endpoints before any database access', async () => {
  const controller = new PurchaseHandoverController({withWorkspace:()=>assert.fail('database accessed')},
    { FOLLOWUP_ENGAGEMENTS_ENABLED:false });
  const missing = error => error.getStatus() === 404;
  await assert.rejects(controller.list({},{}), missing);
  for (const action of ['offer','accept','cancel']) {
    await assert.rejects(controller.change({},{...request,action}), missing);
  }
});

const ctx = { workspaceId: randomUUID(), userId: randomUUID(), role: 'admin', jti: randomUUID() };
const quoteVersionId = randomUUID(), conversationId = randomUUID(), dispatchId = randomUUID();
const active = { status: 'active', user: { status: 'active' } };
const pending = { ownerMembershipId: owner.id, owner: { ...active, status: 'paused' } };
const denied = code => error => error.getResponse().error.code === code;

function quoteFixture(target, { existing = null, ownerCurrent = true } = {}) {
  const quote = { id: quoteVersionId, project: target, attachments: [], status: 'draft' };
  const tx = {
    $executeRaw: async () => {},
    async $queryRaw(sql) {
      const query = sql.join('');
      if (query.includes('public.session')) return [{ jti: ctx.jti, ok: true }];
      if (query.includes('public.purchase_quote_version')) return [{ projectId: project.id, id: admin.id, admin: true }];
      assert.match(query, /FOR SHARE OF m, u/);
      return ownerCurrent ? [{ id: owner.id }] : [];
    },
    membership: { findFirst: async () => ({ id: admin.id, role: 'admin' }) },
    workspace: { findUnique: async () => ({ status: 'ACTIVE', onboardingCompanyId: project.sellerId,
      purchaseMode: { sellerCompanyId: project.sellerId, mode: 'active' } }) },
    purchaseProject: { findFirst: async () => target },
    purchaseQuoteVersion: { findFirst: async ({ include, select }) => {
      const fields = (include ?? select).project;
      assert.equal(fields.select?.ownerMembershipId ?? !!fields.include, true);
      assert.equal((fields.select ?? fields.include).owner.select.user.select.status, true);
      return quote;
    } },
    purchaseQuoteDispatch: {
      findFirst: async () => ({ state: 'device_submitted', quoteVersion: quote }),
      findUnique: async () => existing,
      create: async () => ({ id: dispatchId, state: 'prepared', channelCommandId: null }),
    },
    purchaseQuoteAttachment: { findFirst: async () => ({ quoteVersion: quote }) },
  };
  const db = { withWorkspace: (workspaceId, fn) => {
    assert.equal(workspaceId, ctx.workspaceId);
    return fn(tx);
  } };
  const quotes = new PurchaseQuoteService(db, { decryptSecret: () => 'T0s=' });
  return { quotes, guard: new WhatsappContentGuardService(db, {}) };
}

test('pending ownership freezes all admin quote writes, including approval, but preserves historical access', async () => {
  const { quotes, guard } = quoteFixture(pending);
  const id = quoteVersionId;
  for (const operation of [
    () => quotes.createQuoteVersion(ctx, { projectId: project.id, conversationId, recipientBindingHash: '0'.repeat(64),
      validUntil: new Date(Date.now() + 86400000).toISOString(),
      attachments: [{ filename: 'quote.txt', mimeType: 'text/plain', contentBase64: 'T0s=' }] }),
    () => quotes.confirmQuoteVersion(ctx, id),
    () => quotes.approveQuoteVersion(ctx, id),
    () => quotes.revokeQuoteVersion(ctx, id, { reason: 'fixture' }),
    () => quotes.recordExternalDispatch(ctx, id, { idempotencyKey: randomUUID(), externalChannelNote: 'fixture' }),
    () => quotes.markCustomerConfirmed(ctx, dispatchId),
    () => quotes.recordQuoteOutcome(ctx, id, { commandId: randomUUID(), dispatchId, evidence: 'fixture' }),
  ]) await assert.rejects(operation(), denied('PURCHASE_PERMISSION_REQUIRED'));
  const noSend = denied('WHATSAPP_QUOTE_PERMISSION_DENIED');
  await assert.rejects(quotes.inspectQuoteAttachmentsForSubmit(ctx, id), noSend);
  await assert.rejects(quotes.readQuoteAttachmentForSend(ctx, id), noSend);
  await assert.rejects(guard.authorizeBeforeSubmit({ workspaceId: ctx.workspaceId, actorUserId: ctx.userId,
    text: 'Hello', attachmentCount: 0, quoteBinding: { quoteVersionId: id } }), noSend);
  assert.equal((await quotes.downloadQuoteAttachment(ctx, id, randomUUID())).bytes.toString(), 'OK');
});

test('intent, post-upload insert and final submission recheck the assignment, including a concurrent suspension', async () => {
  const input = { workspaceId: ctx.workspaceId, actorUserId: ctx.userId, quoteVersionId, connectionGeneration: 1,
    requestDigest: 'fixture', idempotencyKey: randomUUID() };
  const prepared = { id: dispatchId, quoteVersionId, actorMembershipId: admin.id, state: 'prepared',
    channelCommandId: null, requestDigest: input.requestDigest };
  const noSend = denied('WHATSAPP_QUOTE_PERMISSION_DENIED');
  const assigned = { ownerMembershipId: owner.id, owner: active };
  for (const existing of [null, prepared]) {
    const { guard } = quoteFixture(pending, { existing });
    await assert.rejects(guard.prepareQuoteDispatch(input), noSend);
    await assert.rejects(guard.withLiveCommandSession(ctx, async () => assert.fail('channel insert'), quoteVersionId), noSend);
    await guard.withLiveCommandSession(ctx, async () => {});
    for (const target of [assigned, { ownerMembershipId: null }]) {
      const allowed = quoteFixture(target, { existing });
      assert.equal((await allowed.guard.prepareQuoteDispatch(input)).dispatchId, dispatchId);
    }
  }
  const suspended = quoteFixture(assigned, { ownerCurrent: false });
  await assert.rejects(suspended.quotes.approveQuoteVersion(ctx, quoteVersionId), denied('PURCHASE_PERMISSION_REQUIRED'));
  assert.equal(await suspended.guard.quoteSubmissionCurrent(ctx.workspaceId, ctx.userId, quoteVersionId), false);
  const unknown = { ...prepared, state: 'unknown' };
  await assert.rejects(quoteFixture(pending, { existing: unknown }).guard.prepareQuoteDispatch(input),
    denied('WHATSAPP_QUOTE_DISPATCH_ALREADY_ATTEMPTED'));
  const bound = { ...unknown, channelCommandId: randomUUID() };
  assert.equal((await quoteFixture(pending, { existing: bound }).guard.prepareQuoteDispatch(input)).existingChannelCommandId,
    bound.channelCommandId);
});

test('a matching WhatsApp replay reconciles an unknown receipt without opening a new send', async () => {
  const { quotes, guard } = quoteFixture(pending);
  const content = 'Hello', actorId = ctx.userId;
  const requestHash = createHash('sha256').update(JSON.stringify({ actorId, content, evidenceDraftId: null,
    quoteVersionId, quotedSourceMessageId: null, useQuoteAttachments: false, attachments: [] })).digest('hex');
  const existing = { id: randomUUID(), actorId, conversationId, requestHash, quoteVersionId,
    quoteDispatchId: dispatchId, replyMode: 'quote' };
  const repository = {
    conversationForWrite: async () => ({ account_status: 'connected' }),
    findByIdempotency: async (_, key) => key === 'replay' ? existing : null,
    commandStatusDetails: async () => ({ command: { status: 'result_unknown' }, deliveryItems: [] }),
  };
  const receipts = [];
  guard.attachCommandToQuoteDispatch = async row => receipts.push(row.channelCommandId);
  guard.syncQuoteDispatchFromWorker = async row => receipts.push(row.state);
  const chat = new ChatCommandService(guard, quotes, repository);
  const submit = (key, text = content) => chat.submit(ctx, conversationId, { content: text, quoteVersionId }, key);
  assert.equal((await submit('replay')).commandId, existing.id);
  await assert.rejects(submit('replay', 'Changed'), denied('IDEMPOTENCY_KEY_REUSED'));
  await assert.rejects(submit('new'), denied('WHATSAPP_QUOTE_PERMISSION_DENIED'));
  assert.deepEqual(receipts, [existing.id, 'unknown']);
});
