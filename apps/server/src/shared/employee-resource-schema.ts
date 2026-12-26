import { Prisma, type PrismaClient } from '@prisma/client';
import { employeeSharingSchemaReady } from './employee-sharing-schema.js';

// The same signatures protect the management connection before and after
// this optional expansion. Only the first three are tenant entry points.
export const resourceRoutines = Prisma.sql`VALUES
  ('app_employee_resources(uuid)',true,true,'record'),
  ('app_employee_resource_catalog(uuid,text)',true,true,'record'),
  ('app_employee_resource_decide(uuid,text,uuid,text,uuid,uuid,uuid,timestamptz,text,text,text)',true,true,'jsonb'),
  ('guard_employee_resource()',false,true,'trigger'),
  ('retire_employee_resources()',false,true,'trigger'),
  ('retire_employee_resource_recipient()',false,true,'trigger'),
  ('employee_resource_sources(uuid,uuid)',false,false,'record'),
  ('employee_resource_reads(uuid,uuid)',false,false,'record'),
  ('employee_live_resources(uuid)',false,false,'record')`;

// Reuse the business-sharing gate for the issuer, object, department,
// underlying accounts and existing read policies. Check only the additional
// resource contracts here, without making them a global startup dependency.
export async function employeeResourceSchemaReady(db: Pick<PrismaClient, '$queryRaw'>): Promise<boolean> {
  if (!(await employeeSharingSchemaReady(db))) return false;
  const [row] = await db.$queryRaw<{ ready: boolean }[]>`
    WITH installed AS (
      SELECT c.*,e.policy FROM (VALUES
        ('employee_resource_authority','resource_authority_owner'),
        ('employee_resource_grant','resource_grant_owner'),
        ('employee_resource_decision','resource_decision_owner')
      ) e(rel,policy) JOIN pg_catalog.pg_class c ON c.oid=to_regclass('public.' || e.rel)
    ), routines(signature,exposed,definer,result) AS (${resourceRoutines})
    SELECT (SELECT count(DISTINCT relowner) FROM installed)=1 AND 3=(
      SELECT count(*) FROM installed c
      WHERE c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity
        AND c.relowner=(SELECT relowner FROM pg_catalog.pg_class WHERE oid=to_regclass('public.employee_sharing_authority'))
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
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_resource_authority','uuid',true,ARRAY['workspace_id','id','authority_id']),
        ('employee_resource_authority','uuid',false,
          ARRAY['quote_version_id','attachment_id','company_id','document_id','task_run_id']),
        ('employee_resource_authority','text',true,ARRAY['action','purpose','field_scope','decision_ref']),
        ('employee_resource_authority','text',false,ARRAY['content_hash']),
        ('employee_resource_authority','int4',false,ARRAY['parse_revision']),
        ('employee_resource_authority','timestamptz',true,ARRAY['valid_from','expires_at']),
        ('employee_resource_authority','timestamptz',false,ARRAY['revoked_at']),
        ('employee_resource_grant','uuid',true,ARRAY['workspace_id','id','authority_id','membership_id','request_id']),
        ('employee_resource_grant','uuid',false,ARRAY['share_grant_id','revocation_id']),
        ('employee_resource_grant','text',true,ARRAY['member_binding','read_binding']),
        ('employee_resource_grant','timestamptz',true,ARRAY['valid_from','expires_at']),
        ('employee_resource_grant','timestamptz',false,ARRAY['revoked_at']),
        ('employee_resource_decision','uuid',true,ARRAY['workspace_id','request_id','issuer_id','grant_id']),
        ('employee_resource_decision','text',true,ARRAY['operation','fingerprint']),
        ('employee_resource_decision','timestamptz',true,ARRAY['created_at'])
      ) expected(rel,kind,required,cols) CROSS JOIN LATERAL unnest(expected.cols) col
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid=to_regclass('public.' || expected.rel)
          AND a.attname=col AND NOT a.attisdropped AND a.atttypid=expected.kind::regtype
          AND a.attnotnull=expected.required
      )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_resource_authority','pkey',ARRAY['workspace_id','id'],NULL),
        ('employee_resource_authority','decision',ARRAY['workspace_id','decision_ref'],NULL),
        ('employee_resource_grant','pkey',ARRAY['workspace_id','id'],NULL),
        ('employee_resource_grant','active',ARRAY['workspace_id','authority_id','membership_id'],'(revoked_at IS NULL)'),
        ('employee_resource_decision','pkey',ARRAY['workspace_id','request_id'],NULL),
        ('employee_resource_decision','once',ARRAY['workspace_id','grant_id','operation'],NULL)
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
        ('employee_resource_authority','resource_authority_parent','employee_sharing_binding','authority_id','authority_id'),
        ('employee_resource_grant','resource_grant_authority','employee_resource_authority','authority_id','id'),
        ('employee_resource_grant','resource_grant_recipient','membership','membership_id','id'),
        ('employee_resource_grant','resource_grant_share','employee_share_grant','share_grant_id','id'),
        ('employee_resource_decision','resource_decision_issuer','membership','issuer_id','id'),
        ('employee_resource_decision','resource_decision_grant','employee_resource_grant','grant_id','id')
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
    ) AND 4=(
      SELECT count(*) FROM installed c JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid
      WHERE k.contype='c' AND k.convalidated AND k.conname IN
        ('resource_authority_shape','resource_authority_validity','resource_grant_validity','resource_decision_shape')
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_resource_authority','protect_resource_authority',31,'guard_employee_resource'),
        ('employee_resource_grant','protect_resource_grant',31,'guard_employee_resource'),
        ('employee_resource_decision','protect_resource_decision',31,'guard_employee_resource'),
        ('employee_sharing_authority','retire_resource_parent',17,'retire_employee_resources'),
        ('employee_resource_authority','retire_resource_source',17,'retire_employee_resources'),
        ('employee_share_grant','retire_resource_share',17,'retire_employee_resources'),
        ('employee_project_access','retire_resource_project_access',25,'retire_employee_resources'),
        ('employee_task_access','retire_resource_task_access',25,'retire_employee_resources'),
        ('task_run','retire_resource_run',25,'retire_employee_resources'),
        ('membership','retire_resource_conflict',21,'retire_employee_resource_recipient'),
        ('users','retire_resource_account',17,'retire_employee_resource_recipient'),
        ('employee_activation','retire_resource_activation',25,'retire_employee_resource_recipient')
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
