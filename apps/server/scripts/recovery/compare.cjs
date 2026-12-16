'use strict'
const {createHash}=require('node:crypto')
const {z}=require('zod')
// Closed list of relations. No table names or identifiers from a request.
// The caller holds consistent, tenant-scoped transactions with writers stopped.
const scope = {
  engine:['icp_definition','claim','offering','seller_document','canonical_contact','contact_point','suppression_record',
    'company_profile','evidence','claim_document_evidence','knowledge_conflict','seller_document_chunk','outbox_delivery'],
  saas:['outreach_send','outreach_consent','outreach_recipient_review','outreach_bounce_writeback','purchase_quote_dispatch',
    'purchase_quote_version','purchase_quote_attachment','content_evidence_draft','outreach_draft','outreach_batch',
    'outreach_unsubscribe_token','outreach_global_suppression_pending','event_inbox','workspace_registry','followup_outbox','membership'],
  channels:['publish_attempts','chat_commands','chat_platform_deliveries',
    'workspace_bindings','channel_accounts','channel_device_sessions','publish_tasks','chat_platform_delivery_items','webhook_receipts'],
}

async function fingerprint(db,kind,workspaceId,unbound=false){
  if(!Object.hasOwn(scope,kind))throw Error('UNKNOWN_STORE')
  const id=z.string().uuid().parse(workspaceId).toLowerCase()
  const schema=kind==='channels'?'channels':'public'
  // No privilege escalation. Refuse an ambiguous partial view, including
  // non-bypass owners subject to FORCE ROW LEVEL SECURITY.
  await db.query('SAVEPOINT recovery_snapshot')
  await db.query('RELEASE SAVEPOINT recovery_snapshot')
  const view=await db.query(`select current_user as role,
    current_setting('transaction_read_only') as ro,current_setting('transaction_isolation') as level,
    lower(current_setting('app.current_workspace_id',true)) as ws,
    (select rolsuper or rolbypassrls from pg_roles where rolname=current_user) as full_view`)
  const v=view.rows[0]
  if(v.ro!=='on'||!['repeatable read','serializable'].includes(v.level))throw Error('CONSISTENT_READ_REQUIRED')
  if(kind!=='channels' && !v.full_view && (v.ws!==id || v.role!==(kind==='saas'?'gain_saas_app':'app_user')))
    throw Error('RECOVERY_SCOPE_UNPROVED')
  if(kind==='channels'){
    const identity=await db.query("select to_regclass('channels.schema_migrations') is not null and to_regclass('public.workspace') is null as dedicated")
    if(identity.rows[0]?.dedicated!==true)throw Error('INVALID_CHANNEL_STORE')
  }
  const check=await db.query(kind==='channels'?
    'select workspace_id from channels.workspace_bindings where workspace_id=$1':
    'select id from public.workspace where id=$1::uuid',[id])
  const empty=kind==='channels' && unbound===true
  if(check.rowCount!==(empty?0:1))throw Error('MISSING_RECOVERY_WORKSPACE')
  const tables=empty?[...scope.channels,'cleanup_requests','chat_messages']:scope[kind]
  if(kind==='channels'&&!v.full_view){
    const rls=await db.query("select row_security_active(c) as active from unnest($1::regclass[]) c",
      [tables.map(name=>'channels.'+name)])
    if(rls.rows.some(r=>r.active))throw Error('CHANNEL_VISIBILITY_UNPROVED')
  }
  const hash=createHash('sha256').update(JSON.stringify({id,kind,version:1}))
  for(const table of tables){
    // The app role cannot read the encrypted outbox. Use the same scoped
    // status as the dispatch gate. A non-empty queue is never a release point.
    if(table==='outreach_global_suppression_pending' && !v.full_view){
      const status=await db.query('select pending_count::text as n from public.app_global_unsubscribe_status()')
      if(status.rowCount!==1 || status.rows[0].n!=='0')throw Error('PENDING_SUPPRESSION_UNRESOLVED')
      hash.update(JSON.stringify([table,'0',createHash('sha256').digest('hex')]))
      continue
    }
    const column=table==='outreach_global_suppression_pending'?'crypto_workspace_id':'workspace_id'
    // Hash within PostgreSQL. No plaintext, addresses, payloads or identifiers in the report.
    const result=await db.query(`select count(*)::text as n,
      encode(sha256(convert_to(coalesce(string_agg(h,'' order by h collate "C"),''),'UTF8')),'hex') as digest
      from (select encode(sha256(convert_to(to_jsonb(r)::text,'UTF8')),'hex') as h
      from ${schema}.${table} r where r.${column}=$1) data`,[id])
    if(result.rowCount!==1||!result.rows[0].digest)throw Error('RECOVERY_SNAPSHOT_UNAVAILABLE')
    if(empty && result.rows[0].n!=='0')throw Error('ORPHAN_CHANNEL_RECORDS')
    hash.update(JSON.stringify([table,result.rows[0].n,result.rows[0].digest]))
  }
  return hash.digest('hex')
}

async function checkpoint(clients,workspaceId,channelUnbound=false){
  const stores={}
  for(const k of Object.keys(scope))stores[k]=await fingerprint(clients[k],k,workspaceId,channelUnbound)
  return createHash('sha256').update(JSON.stringify(stores)).digest('hex')
}
module.exports={fingerprint,checkpoint}
