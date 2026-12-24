import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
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
