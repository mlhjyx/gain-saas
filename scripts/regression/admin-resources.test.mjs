import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { AdminResourcesService } from '../../apps/server/dist/admin/resources.service.js';
import { AdminBridgeClient } from '../../apps/server/dist/admin/admin-bridge.client.js';
import { AdminAccessService } from '../../apps/server/dist/admin/access.service.js';
import { AdminBridgeResourcesController } from '../../apps/server/dist/admin-bridge/admin-bridge-resources.controller.js';
import { AdminBridgeResourcesService } from '../../apps/server/dist/admin-bridge/admin-bridge-resources.service.js';
import { AdminBridgeGuard } from '../../apps/server/dist/admin-bridge/admin-bridge.guard.js';
import { APP_CONFIG } from '../../apps/server/dist/shared/config.module.js';
import { ADMIN_BRIDGE_HEADER, signBridgeToken } from '../../apps/server/dist/shared/admin-bridge-protocol.js';
import { expectedConfirmation } from '../../apps/server/dist/shared/admin-resources.js';
import { OpsTemporalService } from '../../apps/server/dist/ops/ops-temporal.service.js';

const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { NestFactory } = api('@nestjs/core');
const { Module } = api('@nestjs/common');
const http = (status, code) => error => {
  const body = error.getResponse?.();
  return error.getStatus?.() === status && (!code || (body?.code ?? body?.error?.code) === code);
};
const ws = randomUUID();
const digest = revisions => createHash('sha256').update(JSON.stringify(['admin-roles-v2', revisions])).digest('hex');

async function identity(workspaceRole, platformRole, intake = false) {
  const userId = randomUUID();
  const expires = new Date(Date.now() + 60_000);
  const common = { operator_revision: randomUUID(), identity_revision: randomUUID(),
    expires_at: expires, email: 'synthetic@example.invalid' };
  const grant = { ...common, workspace_id: ws, workspace_status_at: null, grant_revision: randomUUID(),
    workspace_name: 'Synthetic workspace', role: workspaceRole };
  const tx = {
    async $executeRaw() { return 1; },
    async $queryRaw(sql) {
      const query = sql.join('?');
      if (query.includes('admin_session')) return [{ expires_at: expires }];
      if (query.includes('admin_locked_grants')) return workspaceRole ? [grant] : [];
      if (query.includes('admin_platform_actor')) return platformRole ? [{ ...common, role: platformRole }] : [];
      if (query.includes('admin_intake_actor')) return intake ? [{ ...common, role: 'handler' }] : [];
      throw new Error('Unrecognized fixture query');
    },
  };
  const access = new AdminAccessService({internalBridge: {}, intakeKeys: intake ? {} : undefined});
  const current = await access.current(tx, userId);
  const actor = {opsUserId:userId, sessionId:randomUUID(), authorizationVersion:current.version};
  const db = {$transaction(fn) { return fn(tx); }};
  return { access, current, actor, tx, db, grant };
}

test('upgrading platform and workspace actions invalidates old live sessions but retains unchanged intake decisions', async () => {
  const { current, actor, tx, grant:g, access } = await identity('operator','ops_support',true);
  const old = digest([
    [g.operator_revision,g.identity_revision,ws,null,g.grant_revision,'operator','ops_support',['diagnose','quota.change'],g.expires_at],
    [g.operator_revision,g.identity_revision,'handler',g.expires_at],
    ['platform',g.operator_revision,g.identity_revision,'ops_support',
      ['platform.cooperation.read','platform.cooperation.write','platform.provider_health.read','platform.provider_health.refresh'],g.expires_at],
    ['intake.initial.direct'],['customer.workspace-operations','document.contract-bytes'],
  ]);
  assert.notEqual(current.version, old);
  assert.equal(current.preResourceIntakeVersion,old);
  await assert.rejects(access.session(tx,{...actor,authorizationVersion:old}), http(401,'ADMIN_SESSION_INVALID'));
  assert.equal((await access.session(tx,actor)).user.id, actor.opsUserId);
  g.grant_revision=randomUUID();
  assert.notEqual((await access.current(tx,actor.opsUserId)).preResourceIntakeVersion,old);
});

test('platform configuration requires an explicit super grant, and dispatch actions require the selected workspace', async () => {
  for (const [role, platform, canRead, canManage, canDispatch] of [
    ['super_admin',null,false,false,true], ['operator',null,false,false,true], ['reviewer',null,false,false,true],
    ['support',null,false,false,false], ['finance',null,false,false,false],
    [null,'super_admin',true,true,false], [null,'ops_support',true,false,false],
  ]) {
    const { actor, access, db } = await identity(role,platform);
    const calls = [];
    const service = new AdminResourcesService(db,access,{request(args) {calls.push(args);return {data:{}};}});
    const assertAllowed = async (fn, allow, action) => {
      const before = calls.length;
      if (allow) {
        await fn();
        assert.equal(calls.at(-1).action,action);
        assert.equal(calls.at(-1).actorId,actor.opsUserId);
      } else {
        await assert.rejects(fn(),http(403,'ADMIN_ACCESS_DENIED'));
      }
      assert.equal(calls.length,before+Number(allow));
    };
    await assertAllowed(() => service.read(actor,{op:'providers'}),canRead,'resources.read');
    await assertAllowed(() => service.manage(actor,{op:'provider.status',key:'test',input:{status:'DISABLED'}}),
      canManage,'resources.manage');
    const record = randomUUID();
    await assertAllowed(() => service.review(actor,{id:randomUUID(),input:{
      recordIds:[record],verdict:'APPROVED',expectedContentHashes:{[record]:'a'.repeat(64)},
    }}),canRead,'resources.channel.review');
    await assertAllowed(() => service.dispatch(actor,{op:'list',workspaceId:ws,query:{}}),canDispatch,
      'resources.dispatch.review');
    await assertAllowed(() => service.dispatch(actor,{op:'list',workspaceId:randomUUID(),query:{}}),false);
    await assertAllowed(() => service.workspace(actor,{op:'attribution',workspaceId:ws}),!!role&&role!=='finance',
      'resources.workspace.read');
    if (role && role !== 'finance') assert.equal(calls.at(-1).body.includeCost, role==='super_admin');
  }
});

function scheduleRequest(action = 'trigger') {
  const expected={workflowType:'rawRetentionSweepWorkflow',taskQueue:'queue',createdAt:new Date().toISOString(),
    updatedAt:null,previousStarts:2,paused:true};
  const command={op:'schedule.action',action,id:'fixture',input:{expected}};
  command.input.confirmation={...expectedConfirmation(command),confirmed:true};
  return command;
}

test('signed bridge verifies the selected object and never repeats an unconfirmed high-risk action', async t => {
  const { actor, access, db } = await identity(null,'super_admin');
  const audits = [], actions=[];
  const ops = {
    async triggerSchedule(id,who,state) {actions.push({id,who,state});return {triggered:id};},
    async source(id) {return {source:{id,source_key:'demo',config:{nested:{apiKey:'hidden'}},
      cadence:{kind:'adaptive',state:{token:'hidden'}}},recentFetches:[{id:randomUUID(),error:'sensitive'}]};},
  };
  const prisma={auditLog:{async create({data}) {audits.push(data);}}};
  const service=new AdminBridgeResourcesService(ops,{},{},{},prisma);
  const secret=randomBytes(32);
  class ProbeModule {}
  Module({controllers:[AdminBridgeResourcesController],providers:[
    AdminBridgeGuard, {provide:APP_CONFIG,useValue:{ADMIN_INTERNAL_BRIDGE_SECRET:secret.toString('base64url')}},
    {provide:AdminBridgeResourcesService,useValue:service},
  ]})(ProbeModule);
  const app = await NestFactory.create(ProbeModule,{logger:false,abortOnError:false});
  t.after(() => app.close());
  await app.listen(0,'127.0.0.1');
  const origin=await app.getUrl();
  const client=new AdminBridgeClient({internalBridge:{origin,secret}});
  const manager=new AdminResourcesService(db,access,client);
  const command=scheduleRequest();
  for (const field of ['targetId','targetLabel','consequence']) {
    const bad=structuredClone(command);
    bad.input.confirmation[field]='different';
    await assert.rejects(manager.manage(actor,bad),http(400));
  }
  await assert.rejects(manager.manage(actor,{...command,action:'other'}),http(400));
  await assert.rejects(manager.manage(actor,{...command,actorId:randomUUID()}),http(400));
  assert.equal(actions.length,0);
  assert.equal(audits.length,0);
  const result=await manager.manage(actor,command);
  assert.equal(result.data.triggered,'fixture');
  assert.deepEqual(actions,[{id:'fixture',who:actor.opsUserId,state:command.input.expected}]);
  assert.deepEqual(audits.map(x=>x.action),['admin.resources.requested','admin.resources.completed']);
  assert.equal(audits[0].id,result.requestId);
  assert.equal(audits[1].detail.requestId,result.requestId);
  assert.equal(audits[1].detail.outcome,'applied');
  assert.ok(audits.every(a=>a.actorId===actor.opsUserId));
  const detail=await manager.read(actor,{op:'source',id:randomUUID()});
  assert.equal(detail.data.source.configHidden,true);
  assert.doesNotMatch(JSON.stringify(detail),/hidden|sensitive/u);
  const path='/api/internal/admin-bridge/ops/resources/manage';
  // Check the internal guard at the HTTP boundary. An internal 401 is intentionally
  // not exposed as a management session failure by the outer client.
  const {token} = await signBridgeToken({secret,actorId:actor.opsUserId,method:'POST',action:'resources.read',path,body:command});
  const mismatched = await fetch(origin+path, {method:'POST',redirect:'error',
    headers:{[ADMIN_BRIDGE_HEADER]:token,'content-type':'application/json'},body:JSON.stringify(command)});
  assert.equal(mismatched.status,401);
  assert.equal((await mismatched.json()).code,'ADMIN_BRIDGE_AUTH_INVALID');
  await assert.rejects(client.request({actorId:actor.opsUserId,method:'POST',action:'resources.manage',path,body:{op:'providers'}}),http(400));
  prisma.auditLog.create = async () => { throw new Error('simulated audit failure'); };
  await assert.rejects(manager.manage(actor,command),http(503,'RESOURCE_AUDIT_UNAVAILABLE'));
  assert.equal(actions.length,1);
});

test('an outdated schedule confirmation cannot modify a replaced schedule or replay an accepted trigger', async () => {
  const temporal = new OpsTemporalService({});
  const {expected} = scheduleRequest().input;
  let starts=2, actions=0;
  const current = new Date(expected.createdAt);
  temporal.getClient=async () => ({schedule:{ getHandle:() => ({
    describe:async()=>({action:{workflowType:expected.workflowType,taskQueue:expected.taskQueue},
      state:{paused:true},info:{createdAt:current,numActionsTaken:starts}}),
    trigger:async()=>{++starts;++actions;}, delete:async()=>{++actions;},
  })}});
  await temporal.trigger('fixture',expected);
  await assert.rejects(temporal.trigger('fixture',expected),http(409,'RESOURCE_CHANGED'));
  current.setTime(current.getTime()+1000);
  await assert.rejects(temporal.remove('fixture',expected),http(409,'RESOURCE_CHANGED'));
  assert.equal(actions,1);
});

test('the normalized no-auth manifest stays editable while protected settings remain hidden', async () => {
  const id = randomUUID();
  const manifest = { auth: { type: 'none' }, rateLimit: { dailyRequests: 37 } };
  const current = { id, manifest, config: {} };
  const service = new AdminBridgeResourcesService({}, { detail: async () => current }, {}, {}, {});
  const read = () => service.read('fixture', {op:'channel',id});
  assert.deepEqual((await read()).manifest, manifest);
  current.manifest = { ...manifest, auth:{type:'bearer',secretRef:'internal-slot'} };
  const detail = await read();
  assert.equal(detail.manifestHidden, true);
  assert.equal(detail.dailyRequests, 37);
  assert.doesNotMatch(JSON.stringify(detail), /internal-slot/);
});

test('a changed manifest is rejected before a quota patch and a valid change preserves other limits', async () => {
  const id=randomUUID(),actor=randomUUID(),writes=[];
  const manifest={meta:{name:'Fixture'},rateLimit:{dailyRequests:37,requestsPerMinute:5}};
  const channels={
    detail:async()=>({id,name:'Fixture',manifest,manifestSha256:'b'.repeat(64)}),
    patch:async(who,channel,fields)=>{writes.push({who,channel,fields});return {id};},
  };
  const service=new AdminBridgeResourcesService({},channels,{},{},{});
  const send=(expectedManifestSha256,dailyRequests=41) => service.updateChannel(actor,id,{expectedManifestSha256,dailyRequests});
  await assert.rejects(send('c'.repeat(64)),http(409,'CHANNEL_MANIFEST_CHANGED'));
  await assert.rejects(send('b'.repeat(64),37),http(409,'RESOURCE_CHANGED'));
  assert.deepEqual(writes,[]);
  await send('b'.repeat(64));
  assert.equal(writes.length,1);
  assert.deepEqual(writes[0].fields,{name:'Fixture',manifest:{...manifest,rateLimit:{dailyRequests:41,requestsPerMinute:5}}});
});
