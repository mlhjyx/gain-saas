'use strict'
// Operator-only, outside the two databases. Never acquires credentials, sends a
// message or changes a business record. Keep the file in a private directory.
const fs = require('node:fs')
const { randomUUID, createHash } = require('node:crypto')
const { dirname, isAbsolute } = require('node:path')
const { z } = require('zod')
const {checkpoint}=require('./compare.cjs')
const {reconcileCursor}=require('./cursor.cjs')
const uuid = z.string().uuid().transform(v=>v.toLowerCase())
const schema = z.object({
  version:z.literal(1), incidentId:uuid, phase:z.enum(['locked','restricted']),
  clearedWorkspaceIds:z.array(uuid), replayWorkspaceIds:z.array(uuid),
}).strict()
const proof = z.object({
  incidentId:uuid, workspaceId:uuid, reviewer:z.string().trim().min(1).max(128),
  channelUnbound:z.literal(true).optional(),
  cursor:z.literal('verified'), suppressions:z.literal('verified'), versions:z.literal('verified'),
  email:z.literal('verified'), publishing:z.literal('verified'), whatsapp:z.literal('verified'),
  unresolved:z.literal(0), checkpointSha256:z.string().regex(/^[0-9a-f]{64}$/), evidenceSha256:z.string().regex(/^[0-9a-f]{64}$/),
}).strict()

function update(file, action, ws, record, expected) {
  if (!isAbsolute(file) || (fs.statSync(dirname(file)).mode & 0o077)) throw Error('PRIVATE_DIRECTORY_REQUIRED')
  const mutex = file+'.lock'
  const fd = fs.openSync(mutex, 'wx', 0o600)
  const tmp = file+'.'+randomUUID()
  try {
    if(action==='release' && fs.readFileSync(file,'utf8')!==expected) throw Error('RECOVERY_STATE_CHANGED')
    if (action==='lock' && fs.existsSync(file)) throw Error('INCIDENT_EXISTS')
    const state = action==='lock' ?
      {version:1,incidentId:randomUUID(),phase:'locked',clearedWorkspaceIds:[],replayWorkspaceIds:[]} :
      schema.parse(JSON.parse(fs.readFileSync(file,'utf8')))
    if (action!=='lock') ws=uuid.parse(ws)
    if (action==='replay') {
      if (!state.replayWorkspaceIds.includes(ws)) state.replayWorkspaceIds.push(ws)
      state.phase='restricted'
    } else if (action==='release') {
      if (!state.replayWorkspaceIds.includes(ws)) throw Error('REPLAY_NOT_AUTHORIZED')
      const evidence=proof.parse(record)
      if(evidence.incidentId!==state.incidentId||evidence.workspaceId!==ws) throw Error('EVIDENCE_SCOPE_MISMATCH')
      if (!state.clearedWorkspaceIds.includes(ws)) state.clearedWorkspaceIds.push(ws)
    } else if (action==='hold') {
      state.clearedWorkspaceIds=state.clearedWorkspaceIds.filter(x=>x!==ws)
      state.replayWorkspaceIds=state.replayWorkspaceIds.filter(x=>x!==ws)
      if(!state.replayWorkspaceIds.length) state.phase='locked'
    } else if(action!=='lock') throw Error('UNKNOWN_COMMAND')
    const data=JSON.stringify(state)
    fs.writeFileSync(tmp,data,{flag:'wx',mode:0o600,flush:true})
    fs.appendFileSync(file+'.journal',JSON.stringify({time:new Date().toISOString(),incidentId:state.incidentId,
      action,workspaceId:ws,sha256:createHash('sha256').update(data).digest('hex'),proof:action==='release'?record:undefined})+'\n',
      {mode:0o600,flush:true})
    fs.renameSync(tmp,file)
    const dir=fs.openSync(dirname(file),'r')
    try {fs.fsyncSync(dir)}finally{fs.closeSync(dir)}
    return state
  } finally {
    fs.rmSync(tmp,{force:true})
    fs.closeSync(fd)
    fs.unlinkSync(mutex)
  }
}

const {inspectQueues}=require('./queues.cjs')

async function release(file, clients, record) {
  const expected=fs.readFileSync(file,'utf8')
  const p=proof.parse(record)
  // A trusted independent reference is required; do not derive it from the
  // restored candidate itself. A mismatch is never an instruction to patch a version.
  if(await checkpoint(clients,p.workspaceId,p.channelUnbound)!==p.checkpointSha256) throw Error('RECOVERY_POINT_MISMATCH')
  const {blocked}=await inspectQueues({...clients,workspaceId:p.workspaceId})
  if (blocked) throw Error('UNRESOLVED_QUEUE')
  const state=await reconcileCursor({...clients,workspaceId:p.workspaceId,apply:false})
  if(state.blocked || state.cursorUpdateNeeded || state.diffs.engineUnreadCount ||
      state.diffs.matchedEnginePendingAckCount) throw Error('RECOVERY_CURSOR_NOT_SETTLED')
  return update(file,'release',p.workspaceId,p,expected)
}
// Check the externally retained inventory as well as every surviving store.
// Merely enumerating the restored SaaS database could omit a lost workspace.
async function assertAllCleared(file, {saas,engine,channels}, inventory) {
  const expected = new Set(z.array(uuid).nonempty().parse(inventory))
  const before = fs.readFileSync(file,'utf8')
  const state = schema.parse(JSON.parse(before))
  const purged=new Set()
  for(const [db,relation,sql] of [
    [saas,'public.workspace', "select id, status='ARCHIVED' and status_note='PURGED' as purged from public.workspace"],
    [engine,'public.workspace','select id from public.workspace'],
    [channels,'channels.workspace_bindings','select workspace_id as id from channels.workspace_bindings']]){
    const visibility=await db.query('select row_security_active($1::regclass) as filtered',[relation])
    if(visibility.rows[0]?.filtered!==false)throw Error('RECOVERY_FULL_VIEW_REQUIRED')
    const rows = (await db.query(sql)).rows
    for(const row of rows){
      const id=uuid.parse(row.id)
      if(db===saas && row.purged===true)purged.add(id)
      expected.add(id)
    }
  }
  // Purged SaaS tombstones cannot be served or replayed. Never infer a
  // purge from a missing row, or excuse an ordinary archived workspace.
  for(const id of purged)expected.delete(id)
  const cleared=new Set(state.clearedWorkspaceIds)
  if(state.phase!=='restricted'||cleared.size!==expected.size||
    [...expected].some(id=>!cleared.has(id))||before!==fs.readFileSync(file,'utf8'))
    throw Error('RECOVERY_INCOMPLETE')
  return {incidentId:state.incidentId,verified:cleared.size}
}

module.exports={lock:file=>update(file,'lock'),replay:(file,id)=>update(file,'replay',id),
  hold:(file,id)=>update(file,'hold',id),inspectQueues,release,assertAllCleared}
if(require.main===module){
  const [action,file,id]=process.argv.slice(2)
  if(!['lock','replay','hold'].includes(action)) throw Error('Use lock, replay or hold. Release requires an audited database check.')
  const result=module.exports[action](file,id)
  console.log(JSON.stringify({incidentId:result.incidentId,phase:result.phase,
    released:result.clearedWorkspaceIds.length,replay:result.replayWorkspaceIds.length}))
}
