import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { summarizeCosts, qualityWindow, resolveRun } from '../../apps/server/dist/admin/quality-cost.js';
import { AdminOperationsService } from '../../apps/server/dist/admin/operations.service.js';
import { AdminEvidenceService } from '../../apps/server/dist/admin/evidence.service.js';

const now = new Date('2026-12-30T10:00:00Z');
const from = new Date('2026-12-01T00:00:00Z'), to = new Date('2027-01-01T00:00:00Z');
const window = { from: from.toISOString(), to: to.toISOString() };
const run = {taskId:randomUUID(),taskRunId:randomUUID(),engineRunId:randomUUID(),planId:randomUUID()};
const ws = randomUUID();
const actor = {opsUserId:randomUUID()};
const money = (units,scale=2,currency='USD')=>({units,scale,currency});
function row(key, amount, overrides={}) {
  const identity = {provider:'vendor',accountId:'private-account',requestId:key};
  const receipt = {...identity, billId:'private-bill',lineId:key,amount};
  return { resourceId:key,reference:'ref',validUntil:to,dataAt:from,observedAt:now,isolated:false,
    payload:{executionId:key,deliveryIds:['same','same'],acquisition:run,attempts:[{...identity,attemptId:key}],
      receipts:[receipt,receipt]},...overrides };
}
test('latest receipts, exact currency subtotals and only an explicit matching task binding',()=>{
  const a=row('a',money('9007199254740993'));
  const b=row('b',money('1',6));
  const c=row('c',money('0',2,'CNY'));
  const d=row('d',money('6'));delete d.payload.acquisition;
  const e=row('e',money('7'));e.payload.acquisition={...run,planId:randomUUID()};
  const report=summarizeCosts([a,b,c,d,e],now,from,to,run);
  assert.deepEqual(report.totals,[money('90071992547409930001',6),money('0',2,'CNY')]);
  assert.equal(report.entries.length,3);
  assert.equal(report.unbound,1);assert.equal(report.incomplete,1);
  assert.doesNotMatch(JSON.stringify(report),/private-|accountId|billId|requestId/);
  assert.deepEqual(summarizeCosts([d],now,from,to,null).totals,[money('6')]);
});
test('unknown, stale, estimated and disputed evidence never contributes a free or duplicate charge',()=>{
  const a=row('a',money('0'));
  const b=row('b',money('9'),{dataAt:to});b.payload.receipts[0].lineId='a';
  const pending=row('pending',null);pending.payload.attempts[0].estimate=money('5');
  const rows=[a,b,pending,row('expired',money('1'),{validUntil:now}),row('undated',money('2'),{dataAt:null}),
    row('invalid',money('2'),{payload:{}})];
  const report=summarizeCosts(rows,now,from,to,null);
  assert.deepEqual(report.totals,[]);
  assert.equal(report.incomplete,4);assert.equal(report.undated,1);
  const tooMany=Array.from({length:501},(_,i)=>row('r'+i,money('1')));
  assert.equal(summarizeCosts(tooMany,now,from,to,null).truncated,true);
  assert.deepEqual(summarizeCosts(tooMany,now,from,to,null).totals,[]);
});
test('only accepted original task runs are resolved, no alias or stale admission', async()=>{
  const item={task_id:run.taskId,run_id:run.taskRunId,plan_id:run.planId,engine_run_id:run.engineRunId,
    dispatch_state:'LATE_ACCEPTED',late_rejection:null,deliveries:0};
  const tx={$executeRaw:async()=>1,$queryRaw:async()=>[{result:{observedAt:now.toISOString(),items:[item],sales:null}}]};
  assert.deepEqual(await resolveRun(tx,ws,run.taskRunId),run);
  await assert.rejects(resolveRun(tx,ws,run.taskId),e=>e.getStatus()===404);
  item.late_rejection=now.toISOString();
  await assert.rejects(resolveRun(tx,ws,run.taskRunId),e=>e.getStatus()===404);
});
test('workspace, time and role are checked before querying; recheck after bridge; fail closed on stale response',async()=>{
  for(const value of [{...window,workspaceId:ws},{...window,from:window.to},{...window,taskRunId:'bad'},
    {...window,from:'2024-01-01T00:00:00Z'}]) assert.equal(qualityWindow.safeParse(value).success,false);
  let reads=0, changed=false;
  const tx={adminDocumentAudit:{create:async()=>{}}};
  const db={$transaction:fn=>fn(tx)};
  const access={requirePlatform:async()=>({platformRole:'super_admin'}),require:async(_tx,_actor,w,action)=>{
    assert.equal(w,ws);if(changed||action==='diagnose') throw Error('denied');
  }};
  const bridge={request:async()=>{reads++;changed=true;return {data:{workspaceId:ws,...window,run:null}}}};
  const service=new AdminOperationsService(db,access,bridge);
  await assert.rejects(service.quality(actor,ws,window),/denied/);
  await assert.rejects(new AdminEvidenceService(db,access).costReport(actor,ws,{...window,taskRunId:run.taskRunId}),/denied/);
  assert.equal(reads,0);
  access.require=async()=>{if(changed) throw Error('revoked');};
  await assert.rejects(service.quality(actor,ws,window),/revoked/);
  changed=false;
  bridge.request=async()=>({data:{workspaceId:randomUUID(),...window,run:null}});
  await assert.rejects(service.quality(actor,ws,window),e=>e.getStatus()===502);
  assert.throws(()=>service.read(actor,{op:'quality',workspaceId:ws,query:window}),e=>e.getStatus()===400);
});

test('a complete run needs explicit scope and exactly one undisputed full statement',()=>{
  const a=row('a',money('825'));
  const complete=(rows)=>summarizeCosts(rows,now,from,to,run).completeRun;
  assert.equal(complete([a]),false);
  a.payload.coverage='complete_run';
  assert.equal(complete([a]),true);
  const conflict=row('conflict',money('501'));
  conflict.payload.acquisition={...run,taskRunId:randomUUID()};
  assert.equal(complete([a,conflict]),false);
  conflict.payload.acquisition.engineRunId=randomUUID();
  assert.equal(complete([a,conflict]),true);
  assert.equal(complete([a,row('b',money('0'))]),false);
  assert.equal(complete([{...a,validUntil:now}]),false);
  const legacy=row('d',money('22'));delete legacy.payload.acquisition;
  assert.equal(complete([a,legacy]),false);
});

test('UTC variants use canonical wire timestamps and a mismatched bridge response is not audited as a successful read',async()=>{
  let audits=0;
  const db={$transaction:fn=>fn({adminDocumentAudit:{create:async()=>{audits++;}}})};
  const access={requirePlatform:async()=>({platformRole:'super_admin'}),require:async()=>{}};
  const response={workspaceId:ws,...window,run:null};
  const service=new AdminOperationsService(db,access,{request:async()=>({data:response})});
  await service.quality(actor,ws,{from:window.from.replace('.000Z','Z'),to:window.to.replace('.000Z','.0Z')});
  assert.equal(audits,1);
  response.workspaceId=randomUUID();
  await assert.rejects(service.quality(actor,ws,window),e=>e.getStatus()===502);
  assert.equal(audits,1);
});
