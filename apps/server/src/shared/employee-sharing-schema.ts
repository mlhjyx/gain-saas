import { Prisma, type PrismaClient } from '@prisma/client';
import { employeeOrganizationSchemaReady } from './prisma.service.js';

// Shared with the administrative principal check. The first four routines
// are the only entry points for the tenant application. None are for admin.
export const sharingRoutines = Prisma.sql`VALUES
  ('app_employee_sharing_enrolled()',true,true,'boolean'),
  ('app_employee_visible_shares(uuid)',true,true,'record'),
  ('app_employee_share_catalog(uuid,text)',true,true,'record'),
  ('app_employee_share(uuid,text,uuid,text,uuid,uuid,uuid,timestamptz,text,text,text,timestamptz)',true,true,'jsonb'),
  ('employee_sharing_project_allowed(uuid,uuid)',false,false,'boolean'),
  ('employee_sharing_member(uuid)',false,false,'record'),
  ('employee_sharing_issuer()',false,false,'uuid'),
  ('employee_sharing_resource(text,uuid)',false,false,'record'),
  ('lock_employee_sharing_resource(text,uuid)',false,false,'void'),
  ('guard_employee_sharing()',false,true,'trigger'),
  ('bind_employee_sharing_authority()',false,true,'trigger'),
  ('cascade_employee_share_revocation()',false,true,'trigger'),
  ('retire_employee_share_member(uuid,uuid)',false,false,'void'),
  ('retire_employee_shares()',false,true,'trigger'),
  ('retire_employee_share_duty()',false,true,'trigger'),
  ('employee_sharing_sources(uuid,uuid)',false,false,'record'),
  ('employee_share_revision(uuid,uuid,text)',false,false,'text'),
  ('employee_live_shares(uuid)',false,false,'record'),
  ('employee_sharing_actor(uuid,text)',false,false,'record')`;

// The organization gate authenticates the runtime principal and verifies
// the identity, employment and transfer evidence used by this expansion.
export async function employeeSharingSchemaReady(db: Pick<PrismaClient, '$queryRaw'>): Promise<boolean> {
  if (!(await employeeOrganizationSchemaReady(db))) return false;
  const [row] = await db.$queryRaw<{ ready: boolean }[]>`
    WITH installed AS (
      SELECT c.*,e.policy FROM (VALUES
        ('employee_sharing_authority','sharing_authority_owner'),
        ('employee_sharing_binding','sharing_binding_owner'),
        ('employee_share_grant','share_grant_owner'),
        ('employee_sharing_decision','sharing_decision_owner')
      ) e(rel,policy) JOIN pg_catalog.pg_class c ON c.oid=to_regclass('public.' || e.rel)
    ), routines(signature,exposed,definer,result) AS (${sharingRoutines})
    SELECT (SELECT count(DISTINCT relowner) FROM installed)=1 AND 4=(
      SELECT count(*) FROM installed c
      WHERE c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity
        AND c.relowner=(SELECT relowner FROM pg_catalog.pg_class WHERE oid=to_regclass('public.employee_department'))
        AND NOT has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
        AND NOT EXISTS (SELECT FROM aclexplode(c.relacl) acl WHERE acl.grantee<>c.relowner)
        AND NOT EXISTS (
          SELECT FROM pg_catalog.pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) acl
          WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND acl.grantee<>c.relowner
        )
        AND 1=(SELECT count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid)
        AND EXISTS (
          SELECT FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid AND p.polpermissive
            AND p.polname=c.policy AND p.polcmd='*' AND p.polroles=ARRAY[c.relowner]
            AND pg_get_expr(p.polqual,p.polrelid) IN
              ('(workspace_id = current_workspace_id())','(workspace_id = public.current_workspace_id())')
            AND pg_get_expr(p.polwithcheck,p.polrelid)=pg_get_expr(p.polqual,p.polrelid)
        )
    ) AND NOT EXISTS (
      SELECT FROM routines r WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_proc f
        WHERE f.oid=to_regprocedure('public.' || r.signature) AND f.proowner IN (SELECT relowner FROM installed)
          AND f.prosecdef=r.definer AND f.prorettype=r.result::regtype AND f.proretset=(r.result='record')
          AND f.prokind='f' AND NOT f.proleakproof
          AND has_function_privilege(f.oid,'EXECUTE')=r.exposed
          AND NOT has_function_privilege(f.oid,'EXECUTE WITH GRANT OPTION')
          AND NOT EXISTS (SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) acl
            WHERE acl.grantee<>f.proowner AND (NOT r.exposed OR acl.grantee<>current_user::regrole OR acl.is_grantable))
          AND cardinality(f.proconfig)=1 AND replace(f.proconfig[1],' ','')='search_path=pg_catalog,pg_temp'
      )
    ) AND EXISTS (
      SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_policy p ON p.polrelid=c.oid
      WHERE c.oid=to_regclass('public.purchase_project') AND c.relrowsecurity AND c.relforcerowsecurity
        AND c.relowner IN (SELECT relowner FROM installed) AND p.polname='sharing_project_evidence'
        AND p.polpermissive AND p.polcmd='r' AND p.polroles=ARRAY[c.relowner] AND p.polwithcheck IS NULL
        AND pg_get_expr(p.polqual,p.polrelid) IN ('employee_sharing_project_allowed(workspace_id, id)',
          'public.employee_sharing_project_allowed(workspace_id, id)')
        AND NOT EXISTS (
          SELECT FROM pg_catalog.pg_policy extra WHERE extra.polrelid=c.oid
            AND extra.polname NOT IN ('sharing_project_evidence','admin_count')
            AND extra.polpermissive AND extra.polcmd IN ('*','r')
            AND (c.relowner=ANY(extra.polroles) OR 0::oid=ANY(extra.polroles))
        )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_sharing_authority','uuid',true,ARRAY['workspace_id','id','issuer_id','resource_id']),
        ('employee_sharing_authority','uuid',false,ARRAY['department_id']),
        ('employee_sharing_authority','text',true,ARRAY['action','scope','decision_ref']),
        ('employee_sharing_authority','timestamptz',true,ARRAY['valid_from','expires_at']),
        ('employee_sharing_authority','timestamptz',false,ARRAY['history_from','revoked_at']),
        ('employee_sharing_binding','uuid',true,ARRAY['workspace_id','authority_id','owner_id']),
        ('employee_sharing_binding','uuid',false,ARRAY['task_responsibility_id','engagement_id']),
        ('employee_sharing_binding','int4',true,ARRAY['responsibility_version']),
        ('employee_sharing_binding','text',true,ARRAY['issuer_binding','owner_binding']),
        ('employee_share_grant','uuid',true,ARRAY['workspace_id','id','authority_id','membership_id','request_id']),
        ('employee_share_grant','uuid',false,ARRAY['task_grant_id','revocation_id']),
        ('employee_share_grant','text',true,ARRAY['member_binding']),
        ('employee_share_grant','timestamptz',true,ARRAY['valid_from','expires_at']),
        ('employee_share_grant','timestamptz',false,ARRAY['history_from','revoked_at']),
        ('employee_sharing_decision','uuid',true,ARRAY['workspace_id','request_id','issuer_id','grant_id']),
        ('employee_sharing_decision','text',true,ARRAY['operation','fingerprint']),
        ('employee_sharing_decision','timestamptz',true,ARRAY['created_at'])
      ) expected(rel,kind,required,cols) CROSS JOIN LATERAL unnest(expected.cols) col
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid=to_regclass('public.' || expected.rel)
          AND a.attname=col AND NOT a.attisdropped AND a.atttypid=expected.kind::regtype
          AND a.attnotnull=expected.required
      )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_sharing_authority','pkey',ARRAY['workspace_id','id'],NULL),
        ('employee_sharing_authority','decision',ARRAY['workspace_id','decision_ref'],NULL),
        ('employee_sharing_binding','pkey',ARRAY['workspace_id','authority_id'],NULL),
        ('employee_share_grant','pkey',ARRAY['workspace_id','id'],NULL),
        ('employee_share_grant','active',ARRAY['workspace_id','authority_id','membership_id'],'(revoked_at IS NULL)'),
        ('employee_sharing_decision','pkey',ARRAY['workspace_id','request_id'],NULL),
        ('employee_sharing_decision','once',ARRAY['workspace_id','grant_id','operation'],NULL)
      ) expected(rel,suffix,cols,predicate)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_index i
        WHERE i.indrelid=to_regclass('public.' || expected.rel)
          AND i.indexrelid=to_regclass('public.' || expected.rel || '_' || expected.suffix)
          AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AND i.indisunique
          AND i.indnkeyatts=cardinality(expected.cols) AND i.indnatts=i.indnkeyatts AND i.indexprs IS NULL
          AND pg_get_expr(i.indpred,i.indrelid) IS NOT DISTINCT FROM expected.predicate
          AND NOT EXISTS (SELECT FROM generate_subscripts(expected.cols,1) n
            WHERE pg_get_indexdef(i.indexrelid,n,false) IS DISTINCT FROM expected.cols[n])
      )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_sharing_authority','sharing_enterprise','enterprise',NULL,NULL),
        ('employee_sharing_authority','sharing_issuer','membership','issuer_id','id'),
        ('employee_sharing_authority','sharing_department','employee_department','department_id','id'),
        ('employee_sharing_binding','sharing_source','employee_sharing_authority','authority_id','id'),
        ('employee_sharing_binding','sharing_responsible','membership','owner_id','id'),
        ('employee_share_grant','share_grant_source','employee_sharing_binding','authority_id','authority_id'),
        ('employee_share_grant','share_grant_member','membership','membership_id','id'),
        ('employee_share_grant','share_grant_task','employee_share_grant','task_grant_id','id'),
        ('employee_sharing_decision','share_decision_issuer','membership','issuer_id','id'),
        ('employee_sharing_decision','share_decision_grant','employee_share_grant','grant_id','id')
      ) expected(rel,name,parent,local_id,parent_id)
      WHERE NOT EXISTS (
        SELECT FROM installed c JOIN pg_catalog.pg_constraint f ON f.conrelid=c.oid
        WHERE c.relname=expected.rel AND f.conname=expected.name
          AND f.contype='f' AND f.convalidated AND f.confupdtype='r' AND f.confdeltype='r'
          AND f.confrelid=to_regclass('public.' || expected.parent)
          AND ARRAY(SELECT a.attname::text FROM unnest(f.conkey) WITH ORDINALITY k(num,ord)
            JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.num ORDER BY k.ord)
            =array_remove(ARRAY['workspace_id',expected.local_id],NULL)
          AND ARRAY(SELECT a.attname::text FROM unnest(f.confkey) WITH ORDINALITY k(num,ord)
            JOIN pg_catalog.pg_attribute a ON a.attrelid=f.confrelid AND a.attnum=k.num ORDER BY k.ord)
            =array_remove(ARRAY['workspace_id',expected.parent_id],NULL)
      )
    ) AND 5=(
      SELECT count(*) FROM installed c JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid
      WHERE k.contype='c' AND k.convalidated AND k.conname IN
        ('sharing_ceiling','sharing_validity','sharing_binding_shape','share_grant_validity','share_decision_shape')
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_sharing_authority','protect_sharing_authority',31,'guard_employee_sharing'),
        ('employee_sharing_binding','protect_sharing_binding',31,'guard_employee_sharing'),
        ('employee_share_grant','protect_share_grant',31,'guard_employee_sharing'),
        ('employee_sharing_decision','protect_sharing_decision',31,'guard_employee_sharing'),
        ('employee_sharing_authority','bind_sharing_authority',5,'bind_employee_sharing_authority'),
        ('employee_sharing_authority','cascade_sharing_authority',17,'cascade_employee_share_revocation'),
        ('employee_share_grant','cascade_share_grant',17,'cascade_employee_share_revocation'),
        ('admin_application_review','retire_sharing_dispute',21,'retire_employee_shares'),
        ('membership','retire_sharing_appointment',21,'retire_employee_shares'),
        ('users','retire_sharing_account',17,'retire_employee_shares'),
        ('workspace','retire_sharing_workspace',17,'retire_employee_shares'),
        ('enterprise','retire_sharing_enterprise',17,'retire_employee_shares'),
        ('enterprise_owner_activation','retire_sharing_owner_activation',25,'retire_employee_shares'),
        ('employee_activation','retire_sharing_employee_activation',25,'retire_employee_shares'),
        ('workspace_employee_policy','retire_sharing_policy',25,'retire_employee_shares'),
        ('purchase_project','retire_sharing_project',25,'retire_employee_share_duty'),
        ('purchase_mode','retire_sharing_mode',25,'retire_employee_share_duty'),
        ('employee_task_responsibility','retire_sharing_task',25,'retire_employee_share_duty'),
        ('followup_engagement','retire_sharing_engagement',25,'retire_employee_share_duty'),
        ('followup_delivery','retire_sharing_delivery',25,'retire_employee_share_duty')
      ) required(rel,name,bits,fn)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid=to_regclass('public.' || required.rel) AND t.tgname=required.name
          AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=required.bits
          AND t.tgqual IS NULL AND t.tgattr=''::int2vector AND NOT t.tgdeferrable
          AND t.tgfoid=to_regprocedure('public.' || required.fn || '()')
      )
    ) AS ready`;
  return row?.ready === true;
}
