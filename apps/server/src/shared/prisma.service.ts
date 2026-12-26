import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

// Both the customer Web process and the management execution mode rely on
// these guards. A review-only operator can still inspect pending requests.
export async function employeeSchemaReady(db: Pick<PrismaClient, '$queryRaw'>) {
  const [row] = await db.$queryRaw<{ ready: boolean }[]>`
    SELECT NOT EXISTS (
      SELECT FROM (VALUES
        ('users','revoke_initial_owner_email'),
        ('users','revoke_employee_email'),
        ('admin_application_review','freeze_employee_dispute'),
        ('membership','freeze_employee_conflict'),
        ('employee_operation','invalidate_employee_attempt'),
        ('workspace_registry','keep_owner_registry_closed'),
        ('enterprise_execution_clearance','reserve_initial_owner'),
        ('enterprise_execution_clearance','register_employee_policy')
      ) expected(rel,fn)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_trigger t WHERE t.tgrelid=to_regclass('public.' || expected.rel)
          AND t.tgname=expected.fn AND t.tgfoid=to_regprocedure('public.' || expected.fn || '()')
          AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')
      )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('users','account_authority_change'),
        ('membership','employment_authority_change'),
        ('workspace','workspace_authority_change')
      ) expected(rel,trigger_name)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_attribute a ON a.attrelid=t.tgrelid
          AND a.attname='personal_authority_after' AND NOT a.attisdropped
          AND a.atttypid='timestamptz'::regtype
        WHERE t.tgrelid=to_regclass('public.' || expected.rel)
          AND t.tgname=expected.trigger_name
          AND t.tgfoid=to_regprocedure('public.mark_personal_authority_change()')
          AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')
          AND t.tgtype=23 AND t.tgqual IS NULL AND t.tgattr=''::int2vector
          -- BEFORE INSERT OR UPDATE FOR EACH ROW, without a column or WHEN filter.
      )
    ) AND to_regprocedure('public.app_employee_can_resume(uuid)') IS NOT NULL
    AND to_regprocedure('public.app_employee_handover(uuid)') IS NOT NULL
    AND to_regprocedure('public.app_employee_undisputed()') IS NOT NULL
    AND EXISTS (SELECT FROM pg_catalog.pg_index WHERE indexrelid=to_regclass('public.employee_assignment_once')
      AND indrelid='public.employee_operation'::regclass AND indisunique AND indisvalid)
    AND EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE conrelid='public.employee_operation'::regclass
      AND conname='employee_operation_action_check' AND convalidated)
    AND 4=(
      SELECT count(*) FROM pg_catalog.pg_class
      WHERE oid IN ('public.workspace_employee_policy'::regclass,'public.employee_operation'::regclass,
        'public.employee_activation'::regclass,'public.enterprise_owner_activation'::regclass) AND relrowsecurity AND relforcerowsecurity
    ) AS ready`;
  return row?.ready === true;
}

// Called at the employee customer boundary only. A preceding deployment can
// still serve the existing application without this optional expansion.
export async function employeeCustomerSchemaReady(db: Pick<PrismaClient, '$queryRaw'>): Promise<boolean> {
  const [row] = await db.$queryRaw<{ ready: boolean }[]>`
    SELECT EXISTS (
      SELECT FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles app ON app.rolname=current_user
      WHERE c.oid=to_regclass('public.employee_customer_access') AND c.relkind='r'
        AND current_user='gain_saas_app' AND session_user=current_user
        AND NOT app.rolsuper AND NOT app.rolbypassrls AND c.relowner<>app.oid
        AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member=app.oid)
        AND c.relrowsecurity AND c.relforcerowsecurity
        AND has_table_privilege(c.oid,'SELECT')
        AND NOT has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,SELECT WITH GRANT OPTION')
        AND NOT has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
        AND NOT EXISTS (
          SELECT FROM aclexplode(c.relacl) acl
          WHERE acl.grantee NOT IN (app.oid,c.relowner)
        )
        AND NOT EXISTS (
          SELECT FROM pg_catalog.pg_attribute a
          CROSS JOIN LATERAL aclexplode(a.attacl) acl
          WHERE a.attrelid=c.oid AND NOT a.attisdropped AND a.attnum>0 AND acl.grantee<>c.relowner
        )
        AND 2=(SELECT count(*) FROM pg_catalog.pg_policy WHERE polrelid=c.oid)
        AND EXISTS (
          SELECT FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid AND p.polname='customer_access_owner'
            AND p.polpermissive AND p.polcmd='*' AND p.polroles=ARRAY[c.relowner]
            AND pg_get_expr(p.polqual,p.polrelid)='true' AND pg_get_expr(p.polwithcheck,p.polrelid)='true'
        )
        AND EXISTS (
          SELECT FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid AND p.polname='customer_access_read'
            AND p.polpermissive AND p.polcmd='r' AND p.polroles=ARRAY[app.oid]
            AND pg_get_expr(p.polqual,p.polrelid) IN
              ('(workspace_id = current_workspace_id())','(workspace_id = public.current_workspace_id())')
        )
        AND EXISTS (
          SELECT FROM pg_catalog.pg_index i WHERE i.indrelid=c.oid
            AND i.indexrelid=to_regclass('public.employee_customer_access_current')
            AND i.indisunique AND i.indisvalid AND i.indisready AND i.indnkeyatts=3
            AND pg_get_indexdef(i.indexrelid,1,false)='workspace_id'
            AND pg_get_indexdef(i.indexrelid,2,false)='membership_id'
            AND pg_get_indexdef(i.indexrelid,3,false)='action'
            AND pg_get_expr(i.indpred,c.oid)='(revoked_at IS NULL)'
        )
        AND 2=(
          SELECT count(*) FROM pg_catalog.pg_constraint f WHERE f.conrelid=c.oid
            AND f.contype='f' AND f.convalidated AND f.confupdtype='r' AND f.confdeltype='r'
            AND ((f.conname='customer_access_enterprise' AND f.confrelid=to_regclass('public.enterprise'))
              OR (f.conname='customer_access_appointment' AND f.confrelid=to_regclass('public.membership')))
        )
        AND NOT EXISTS (
          SELECT FROM (VALUES
            ('membership','membership_definer_helper_select'),
            ('admin_application_review','review_definer'),
            ('enterprise_execution_clearance','execution_owner')
          ) required(rel,policy)
          WHERE NOT EXISTS (
            SELECT FROM pg_catalog.pg_policies p
            WHERE p.schemaname='public' AND p.tablename=required.rel
              AND p.policyname=required.policy AND pg_get_userbyid(c.relowner)=ANY(p.roles)
              AND p.cmd IN ('ALL','SELECT') AND p.permissive='PERMISSIVE' AND p.qual='true'
          )
        )
        AND NOT EXISTS (
          -- pg_trigger row/event bits: row=1, before=2, insert=4, delete=8, update=16.
          SELECT FROM (VALUES
            ('employee_customer_access','protect_customer_access',31,'guard_employee_customer_access'),
            ('admin_application_review','retire_customer_dispute',21,'retire_employee_customer_access'),
            ('membership','retire_customer_appointment',21,'retire_employee_customer_access'),
            ('users','retire_customer_account',17,'retire_employee_customer_access'),
            ('workspace','retire_customer_onboarding',17,'retire_employee_customer_access'),
            ('enterprise','retire_customer_enterprise',17,'retire_employee_customer_access'),
            ('enterprise_owner_activation','retire_customer_owner_activation',25,'retire_employee_customer_access'),
            ('employee_activation','retire_customer_employee_activation',25,'retire_employee_customer_access'),
            ('workspace_employee_policy','retire_customer_policy',25,'retire_employee_customer_access')
          ) required(rel,name,bits,fn)
          WHERE NOT EXISTS (
            SELECT FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc f ON f.oid=t.tgfoid
            WHERE t.tgrelid=to_regclass('public.' || required.rel) AND t.tgname=required.name
              AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=required.bits
              AND t.tgattr=''::int2vector AND t.tgqual IS NULL
              AND f.oid=to_regprocedure('public.' || required.fn || '()')
              AND f.prosecdef AND f.proowner=c.relowner AND NOT has_function_privilege(f.oid,'EXECUTE')
              AND EXISTS (SELECT FROM unnest(f.proconfig) setting
                WHERE replace(setting,' ','')='search_path=pg_catalog,pg_temp')
          )
        )
    ) AS ready`;
  return row?.ready === true;
}

// Only the task endpoints depend on this expansion. Use nullable catalog
// lookups so an old database or an interrupted index build fails closed here.
export async function employeeTaskSchemaReady(db: Pick<PrismaClient, '$queryRaw'>): Promise<boolean> {
  const [row] = await db.$queryRaw<{ ready: boolean }[]>`
    WITH installed AS (
      SELECT c.*, expected.prefix, expected.readable
      FROM (VALUES
        ('employee_task_access','task_access',
          ARRAY['id','workspace_id','membership_id','position','action','scope','issued_at','expires_at','revoked_at']),
        ('employee_task_responsibility','task_responsibility',
          ARRAY['id','workspace_id','task_id','owner_membership_id','version','accepted_at','lookback_from','ended_at'])
      ) expected(rel,prefix,readable)
      JOIN pg_catalog.pg_class c ON c.oid=to_regclass('public.' || expected.rel)
    ), app AS (
      SELECT oid FROM pg_catalog.pg_roles r
      WHERE rolname=current_user AND current_user='gain_saas_app' AND current_user=session_user
        AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
        AND rolinherit AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member=r.oid)
    )
    SELECT (SELECT count(DISTINCT relowner) FROM installed)=1 AND 2=(
      SELECT count(*) FROM installed c CROSS JOIN app
      WHERE c.relkind='r' AND c.relowner<>app.oid AND c.relrowsecurity AND c.relforcerowsecurity
        AND NOT has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
        AND NOT EXISTS (SELECT FROM aclexplode(c.relacl) acl WHERE acl.grantee<>c.relowner)
        AND NOT EXISTS (
          SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
            AND (has_column_privilege(c.oid,a.attnum,'SELECT') IS DISTINCT FROM (a.attname::text=ANY(c.readable))
              OR EXISTS (SELECT FROM aclexplode(a.attacl) acl
                WHERE acl.grantee<>c.relowner AND (acl.grantee<>app.oid OR acl.privilege_type<>'SELECT' OR acl.is_grantable)))
        )
        AND 2=(SELECT count(*) FROM pg_catalog.pg_policy WHERE polrelid=c.oid)
        AND 2=(
          SELECT count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid AND p.polpermissive
            AND pg_get_expr(p.polqual,p.polrelid) IN
              ('(workspace_id = current_workspace_id())','(workspace_id = public.current_workspace_id())')
            AND ((p.polname=c.prefix || '_owner' AND p.polcmd='*' AND p.polroles=ARRAY[c.relowner]
                    AND pg_get_expr(p.polwithcheck,p.polrelid)=pg_get_expr(p.polqual,p.polrelid))
              OR (p.polname=c.prefix || '_read' AND p.polcmd='r' AND p.polroles=ARRAY[app.oid]
                    AND p.polwithcheck IS NULL))
        )
    ) AND 2=(
      SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_policy p ON p.polrelid=c.oid
      WHERE c.oid IN (to_regclass('public.acquisition_task'),to_regclass('public.task_run'))
        AND c.relrowsecurity AND c.relforcerowsecurity AND p.polname=c.relname || '_tenant_isolation'
        AND p.polpermissive AND p.polcmd='*' AND p.polroles=ARRAY[0::oid]
        AND pg_get_expr(p.polqual,p.polrelid) IN
          ('(workspace_id = current_workspace_id())','(workspace_id = public.current_workspace_id())')
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_task_access','uuid',true,ARRAY['id','workspace_id','membership_id']),
        ('employee_task_access','text',true,ARRAY['action','position','scope','decision_ref']),
        ('employee_task_access','timestamptz',true,ARRAY['issued_at','expires_at']),
        ('employee_task_access','timestamptz',false,ARRAY['revoked_at']),
        ('employee_task_responsibility','uuid',true,ARRAY['id','workspace_id','task_id','owner_membership_id']),
        ('employee_task_responsibility','int4',true,ARRAY['version']),
        ('employee_task_responsibility','text',true,ARRAY['decision_ref']),
        ('employee_task_responsibility','timestamptz',true,ARRAY['accepted_at','lookback_from']),
        ('employee_task_responsibility','timestamptz',false,ARRAY['ended_at','end_owner_authority_after']),
        ('employee_task_responsibility','text',false,ARRAY['end_decision_ref','end_owner_status']),
        ('employee_task_responsibility','uuid',false,ARRAY['end_owner_pause_request_id'])
      ) expected(rel,kind,required,cols) CROSS JOIN LATERAL unnest(expected.cols) col
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid=to_regclass('public.' || expected.rel)
          AND a.attname=col AND NOT a.attisdropped AND a.atttypid=expected.kind::regtype
          AND a.attnotnull=expected.required
      )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('acquisition_task','acquisition_task_workspace_id_id_key',true,ARRAY['workspace_id','id'],NULL),
        ('employee_task_access','employee_task_access_pkey',true,ARRAY['id'],NULL),
        ('employee_task_access','employee_task_access_current',true,ARRAY['workspace_id','membership_id','action'],'(revoked_at IS NULL)'),
        ('employee_task_access','employee_task_access_decision',true,ARRAY['workspace_id','decision_ref'],NULL),
        ('employee_task_access','employee_task_access_history',false,ARRAY['workspace_id','membership_id','action','revoked_at'],NULL),
        ('employee_task_responsibility','employee_task_responsibility_pkey',true,ARRAY['id'],NULL),
        ('employee_task_responsibility','employee_task_responsibility_current',true,ARRAY['workspace_id','task_id'],'(ended_at IS NULL)'),
        ('employee_task_responsibility','employee_task_responsibility_version',true,ARRAY['workspace_id','task_id','version'],NULL),
        ('employee_task_responsibility','employee_task_responsibility_decision',true,ARRAY['workspace_id','decision_ref'],NULL),
        ('employee_task_responsibility','employee_task_responsibility_end',true,ARRAY['workspace_id','end_decision_ref'],NULL),
        ('employee_task_responsibility','employee_task_responsibility_owner',false,ARRAY['workspace_id','owner_membership_id'],NULL)
      ) expected(rel,name,is_unique,cols,predicate)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_index i
        WHERE i.indrelid=to_regclass('public.' || expected.rel) AND i.indexrelid=to_regclass('public.' || expected.name)
          AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AND i.indisunique=expected.is_unique
          AND i.indexprs IS NULL AND i.indnkeyatts=cardinality(expected.cols)
          AND pg_get_expr(i.indpred,i.indrelid) IS NOT DISTINCT FROM expected.predicate
          AND NOT EXISTS (SELECT FROM generate_subscripts(expected.cols,1) n
            WHERE pg_get_indexdef(i.indexrelid,n,false) IS DISTINCT FROM expected.cols[n])
      )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('task_access','enterprise','enterprise',NULL),
        ('task_access','appointment','membership','membership_id'),
        ('task_responsibility','enterprise','enterprise',NULL),
        ('task_responsibility','appointment','membership','owner_membership_id'),
        ('task_responsibility','task','acquisition_task','task_id')
      ) expected(prefix,suffix,parent,local_id)
      WHERE NOT EXISTS (
        SELECT FROM installed c JOIN pg_catalog.pg_constraint f ON f.conrelid=c.oid
        WHERE c.prefix=expected.prefix AND f.conname=c.prefix || '_' || expected.suffix
          AND f.contype='f' AND f.convalidated AND f.confupdtype='r' AND f.confdeltype='r'
          AND f.confrelid=to_regclass('public.' || expected.parent)
          AND ARRAY(SELECT a.attname::text FROM unnest(f.conkey) WITH ORDINALITY k(num,ord)
            JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.num ORDER BY k.ord)
            =array_remove(ARRAY['workspace_id',expected.local_id],NULL)
          AND ARRAY(SELECT a.attname::text FROM unnest(f.confkey) WITH ORDINALITY k(num,ord)
            JOIN pg_catalog.pg_attribute a ON a.attrelid=f.confrelid AND a.attnum=k.num ORDER BY k.ord)
            =CASE WHEN expected.local_id IS NULL THEN ARRAY['workspace_id'] ELSE ARRAY['workspace_id','id'] END
      )
    ) AND 4=(
      SELECT count(*) FROM installed c JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid
      WHERE k.contype='c' AND k.convalidated AND k.conname IN (
        'task_access_ceiling','task_access_lifetime','task_responsibility_origin','task_responsibility_termination')
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('membership','membership_definer_helper_select'),
        ('admin_application_review','review_definer'),
        ('enterprise_execution_clearance','execution_owner'),
        ('enterprise_owner_activation','owner_activation_definer')
      ) required(rel,policy)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_policies p JOIN installed c ON pg_get_userbyid(c.relowner)=ANY(p.roles)
        WHERE p.schemaname='public' AND p.tablename=required.rel AND p.policyname=required.policy
          AND p.cmd IN ('ALL','SELECT') AND p.permissive='PERMISSIVE' AND p.qual='true'
      )
    ) AND NOT EXISTS (
      -- pg_trigger bits: row=1, before=2, insert=4, delete=8, update=16.
      SELECT FROM (VALUES
        ('employee_task_responsibility','protect_task_responsibility',31,'guard_employee_task_decision'),
        ('employee_task_access','protect_task_access',31,'guard_employee_task_decision'),
        ('admin_application_review','retire_task_dispute',21,'retire_employee_task_access'),
        ('membership','retire_task_appointment',21,'retire_employee_task_access'),
        ('users','retire_task_account',17,'retire_employee_task_access'),
        ('workspace','retire_task_onboarding',17,'retire_employee_task_access'),
        ('enterprise','retire_task_enterprise',17,'retire_employee_task_access'),
        ('enterprise_owner_activation','retire_task_owner_activation',25,'retire_employee_task_access'),
        ('employee_activation','retire_task_employee_activation',25,'retire_employee_task_access'),
        ('workspace_employee_policy','retire_task_policy',25,'retire_employee_task_access')
      ) required(rel,name,bits,fn)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc f ON f.oid=t.tgfoid
        WHERE t.tgrelid=to_regclass('public.' || required.rel) AND t.tgname=required.name
          AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=required.bits
          AND t.tgattr=''::int2vector AND t.tgqual IS NULL AND NOT t.tgdeferrable
          AND f.oid=to_regprocedure('public.' || required.fn || '()')
          AND f.prosecdef AND f.proowner IN (SELECT relowner FROM installed)
          AND NOT has_function_privilege(f.oid,'EXECUTE')
          AND NOT EXISTS (SELECT FROM aclexplode(f.proacl) acl WHERE acl.grantee<>f.proowner)
          AND EXISTS (SELECT FROM unnest(f.proconfig) setting
            WHERE replace(setting,' ','')='search_path=pg_catalog,pg_temp')
      )
    ) AS ready`;
  return row?.ready === true;
}

// This expansion is optional for the existing Web and management processes.
// Check the local database on each selected request, including column grants,
// the exact user context and enabled invalidation triggers. Never cache a
// successful check across a rollback or operator change.
export async function employeeOrganizationSchemaReady(db: Pick<PrismaClient, '$queryRaw'>): Promise<boolean> {
  const [row] = await db.$queryRaw<{ ready: boolean }[]>`
    WITH app AS (
      SELECT oid FROM pg_catalog.pg_roles r
      WHERE rolname=current_user AND current_user='gain_saas_app' AND current_user=session_user
        AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
        AND rolinherit AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member=r.oid)
    ), installed AS (
      SELECT c.*,expected.prefix,expected.readable
      FROM (VALUES
        ('employee_department','department',ARRAY['workspace_id','id','name','disabled_at']),
        ('employee_organization_member','organization_member',
          ARRAY['workspace_id','membership_id','department_id','request_id','subject_binding','handover_ref']),
        ('employee_management_scope','management_scope',
          ARRAY['workspace_id','request_id','owner_id','manager_id','membership_id','granted_at','revoked_at']),
        ('employee_organization_decision','organization_decision',ARRAY['workspace_id','request_id'])
      ) expected(rel,prefix,readable)
      JOIN pg_catalog.pg_class c ON c.oid=to_regclass('public.' || expected.rel)
    ), routines(signature,exposed,definer,result) AS (VALUES
      ('app_employee_organization(uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,text,text)',true,true,'jsonb'),
      ('app_employee_organization_version(uuid)',true,true,'text'),
      ('app_employee_department_version(uuid)',true,true,'text'),
      ('organization_subject_binding(uuid,uuid,uuid,text,text,text,text,uuid)',false,false,'text'),
      ('organization_department_occupied(uuid)',false,false,'boolean'),
      ('guard_employee_organization()',false,true,'trigger'),
      ('mark_employee_department_change()',false,true,'trigger'),
      ('retire_employee_management_scope()',false,true,'trigger')
    )
    SELECT (SELECT count(DISTINCT relowner) FROM installed)=1 AND 4=(
      SELECT count(*) FROM installed c CROSS JOIN app
      WHERE c.relkind='r' AND c.relowner<>app.oid AND c.relrowsecurity AND c.relforcerowsecurity
        AND NOT has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
        AND NOT EXISTS (SELECT FROM aclexplode(c.relacl) acl WHERE acl.grantee<>c.relowner)
        AND NOT EXISTS (
          SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
            AND (has_column_privilege(c.oid,a.attnum,'SELECT') IS DISTINCT FROM (a.attname::text=ANY(c.readable))
              OR EXISTS (SELECT FROM aclexplode(a.attacl) acl
                WHERE acl.grantee<>c.relowner AND (acl.grantee<>app.oid OR acl.privilege_type<>'SELECT' OR acl.is_grantable)))
        )
        AND 2=(SELECT count(*) FROM pg_catalog.pg_policy WHERE polrelid=c.oid)
        AND 2=(
          SELECT count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid AND p.polpermissive
            AND pg_get_expr(p.polqual,p.polrelid) IN
              ('(workspace_id = current_workspace_id())','(workspace_id = public.current_workspace_id())')
            AND ((p.polname=c.prefix || '_owner' AND p.polcmd='*' AND p.polroles=ARRAY[c.relowner]
                    AND pg_get_expr(p.polwithcheck,p.polrelid)=pg_get_expr(p.polqual,p.polrelid))
              OR (p.polname=c.prefix || '_read' AND p.polcmd='r' AND p.polroles=ARRAY[app.oid]
                    AND p.polwithcheck IS NULL))
        )
    ) AND NOT EXISTS (
      -- A missing writer policy can silently turn a revocation into a
      -- zero-row UPDATE. Keep this separate from the task/customer read gates.
      SELECT FROM (VALUES
        ('employee_project_access','project_access_owner',false),
        ('employee_project_collaboration','project_collaboration_owner',false),
        ('employee_customer_access','customer_access_owner',false),
        ('employee_task_access','task_access_owner',true)
      ) expected(rel,policy,scoped)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_policy p ON p.polrelid=c.oid
        WHERE c.oid=to_regclass('public.' || expected.rel) AND c.relrowsecurity AND c.relforcerowsecurity
          AND c.relowner IN (SELECT relowner FROM installed)
          AND p.polname=expected.policy AND p.polpermissive AND p.polcmd='*' AND p.polroles=ARRAY[c.relowner]
          AND pg_get_expr(p.polwithcheck,p.polrelid)=pg_get_expr(p.polqual,p.polrelid)
          AND CASE WHEN expected.scoped THEN pg_get_expr(p.polqual,p.polrelid) IN
              ('(workspace_id = current_workspace_id())','(workspace_id = public.current_workspace_id())')
            ELSE pg_get_expr(p.polqual,p.polrelid)='true' END
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_policy extra
            WHERE extra.polrelid=c.oid AND NOT extra.polpermissive AND extra.polcmd IN ('*','r','w'))
      )
    ) AND NOT EXISTS (
      SELECT FROM routines r WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_proc f CROSS JOIN app
        WHERE f.oid=to_regprocedure('public.' || r.signature) AND f.proowner IN (SELECT relowner FROM installed)
          AND f.prosecdef=r.definer AND f.prorettype=r.result::regtype AND NOT f.proretset
          AND f.prokind='f' AND NOT f.proleakproof
          AND has_function_privilege(f.oid,'EXECUTE')=r.exposed
          AND NOT has_function_privilege(f.oid,'EXECUTE WITH GRANT OPTION')
          AND NOT EXISTS (SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) acl
            WHERE acl.grantee<>f.proowner AND (NOT r.exposed OR acl.grantee<>app.oid OR acl.is_grantable))
          AND EXISTS (SELECT FROM unnest(f.proconfig) setting
            WHERE replace(setting,' ','')='search_path=pg_catalog,pg_temp')
      )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_department','uuid',true,ARRAY['workspace_id','id']),
        ('employee_department','text',true,ARRAY['name']),
        ('employee_department','timestamptz',true,ARRAY['created_at']),
        ('employee_department','timestamptz',false,ARRAY['disabled_at']),
        ('employee_organization_member','uuid',true,ARRAY['workspace_id','membership_id','request_id']),
        ('employee_organization_member','uuid',false,ARRAY['department_id','handover_ref']),
        ('employee_organization_member','text',true,ARRAY['subject_binding']),
        ('employee_organization_member','timestamptz',true,ARRAY['changed_at']),
        ('employee_management_scope','uuid',true,ARRAY['workspace_id','request_id','owner_id','manager_id','membership_id']),
        ('employee_management_scope','uuid',false,ARRAY['revocation_id']),
        ('employee_management_scope','timestamptz',true,ARRAY['granted_at']),
        ('employee_management_scope','timestamptz',false,ARRAY['revoked_at']),
        ('employee_organization_decision','uuid',true,ARRAY['workspace_id','request_id','actor_id']),
        ('employee_organization_decision','uuid',false,
          ARRAY['membership_id','manager_id','department_id','previous_department_id','handover_ref']),
        ('employee_organization_decision','text',true,ARRAY['action','fingerprint']),
        ('employee_organization_decision','text',false,ARRAY['previous_position','position','subject_binding']),
        ('employee_organization_decision','timestamptz',true,ARRAY['created_at'])
      ) expected(rel,kind,required,cols) CROSS JOIN LATERAL unnest(expected.cols) col
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_attribute a WHERE a.attrelid=to_regclass('public.' || expected.rel)
          AND a.attname=col AND NOT a.attisdropped AND a.atttypid=expected.kind::regtype
          AND a.attnotnull=expected.required
      )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_department','pkey',ARRAY['workspace_id','id'],NULL),
        ('employee_department','active_name',ARRAY['workspace_id','lower(name)'],'(disabled_at IS NULL)'),
        ('employee_organization_member','pkey',ARRAY['workspace_id','membership_id'],NULL),
        ('employee_organization_decision','pkey',ARRAY['workspace_id','request_id'],NULL),
        ('employee_management_scope','pkey',ARRAY['workspace_id','request_id'],NULL),
        ('employee_management_scope','active',ARRAY['workspace_id','manager_id','membership_id'],'(revoked_at IS NULL)')
      ) expected(rel,suffix,cols,predicate)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_index i
        WHERE i.indrelid=to_regclass('public.' || expected.rel)
          AND i.indexrelid=to_regclass('public.' || expected.rel || '_' || expected.suffix)
          AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AND i.indisunique
          AND i.indnkeyatts=cardinality(expected.cols) AND i.indnatts=i.indnkeyatts
          AND pg_get_expr(i.indpred,i.indrelid) IS NOT DISTINCT FROM expected.predicate
          AND NOT EXISTS (SELECT FROM generate_subscripts(expected.cols,1) n
            WHERE pg_get_indexdef(i.indexrelid,n,false) IS DISTINCT FROM expected.cols[n])
      )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('department','department_enterprise','enterprise',NULL),
        ('organization_decision','organization_actor','membership','actor_id'),
        ('organization_decision','organization_target','membership','membership_id'),
        ('organization_decision','organization_manager','membership','manager_id'),
        ('organization_decision','organization_department','employee_department','department_id'),
        ('organization_decision','organization_previous_department','employee_department','previous_department_id'),
        ('organization_member','organization_member_appointment','membership','membership_id'),
        ('organization_member','organization_member_department','employee_department','department_id'),
        ('organization_member','organization_member_decision','employee_organization_decision','request_id'),
        ('management_scope','management_owner','membership','owner_id'),
        ('management_scope','management_manager','membership','manager_id'),
        ('management_scope','management_target','membership','membership_id'),
        ('management_scope','management_grant','employee_organization_decision','request_id'),
        ('management_scope','management_revocation','employee_organization_decision','revocation_id')
      ) expected(prefix,name,parent,local_id)
      WHERE NOT EXISTS (
        SELECT FROM installed c JOIN pg_catalog.pg_constraint f ON f.conrelid=c.oid
        WHERE c.prefix=expected.prefix AND f.conname=expected.name
          AND f.contype='f' AND f.convalidated AND f.confupdtype='r' AND f.confdeltype='r'
          AND f.confrelid=to_regclass('public.' || expected.parent)
          AND ARRAY(SELECT a.attname::text FROM unnest(f.conkey) WITH ORDINALITY k(num,ord)
            JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.num ORDER BY k.ord)
            =array_remove(ARRAY['workspace_id',expected.local_id],NULL)
          AND ARRAY(SELECT a.attname::text FROM unnest(f.confkey) WITH ORDINALITY k(num,ord)
            JOIN pg_catalog.pg_attribute a ON a.attrelid=f.confrelid AND a.attnum=k.num ORDER BY k.ord)
            =CASE WHEN expected.local_id IS NULL THEN ARRAY['workspace_id']
                  WHEN expected.parent='employee_organization_decision' THEN ARRAY['workspace_id','request_id']
                  ELSE ARRAY['workspace_id','id'] END
      )
    ) AND 4=(
      SELECT count(*) FROM installed c JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid
      WHERE k.contype='c' AND k.convalidated AND k.conname IN
        ('department_lifetime','organization_decision_shape','organization_member_subject','management_lifetime')
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('membership','membership_definer_helper_select'),
        ('admin_application_review','review_definer'),
        ('enterprise_execution_clearance','execution_owner'),
        ('enterprise_owner_activation','owner_activation_definer'),
        ('employee_activation','employee_activation_owner')
      ) required(rel,policy)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_policies p JOIN installed c ON pg_get_userbyid(c.relowner)=ANY(p.roles)
        WHERE p.schemaname='public' AND p.tablename=required.rel AND p.policyname=required.policy
          AND p.cmd IN ('ALL','SELECT') AND p.permissive='PERMISSIVE' AND p.qual='true'
      )
    ) AND NOT EXISTS (
      SELECT FROM (VALUES
        ('employee_organization_decision','protect_organization_decision',31,'guard_employee_organization'),
        ('employee_department','protect_department',31,'guard_employee_organization'),
        ('employee_organization_member','protect_organization_member',31,'guard_employee_organization'),
        ('employee_management_scope','protect_management_scope',31,'guard_employee_organization'),
        ('membership','organization_authority_change',19,'mark_employee_department_change'),
        ('admin_application_review','retire_management_dispute',21,'retire_employee_management_scope'),
        ('membership','retire_management_appointment',21,'retire_employee_management_scope'),
        ('users','retire_management_account',17,'retire_employee_management_scope'),
        ('workspace','retire_management_workspace',17,'retire_employee_management_scope'),
        ('enterprise','retire_management_enterprise',17,'retire_employee_management_scope'),
        ('enterprise_owner_activation','retire_management_owner_activation',25,'retire_employee_management_scope'),
        ('employee_activation','retire_management_employee_activation',25,'retire_employee_management_scope'),
        ('workspace_employee_policy','retire_management_policy',25,'retire_employee_management_scope')
      ) required(rel,name,bits,fn)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc f ON f.oid=t.tgfoid
        WHERE t.tgrelid=to_regclass('public.' || required.rel) AND t.tgname=required.name
          AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=required.bits
          AND t.tgqual IS NULL AND NOT t.tgdeferrable
          AND t.tgattr::text=CASE WHEN required.name='organization_authority_change'
            THEN (SELECT a.attnum::text FROM pg_catalog.pg_attribute a
              WHERE a.attrelid=t.tgrelid AND a.attname='personal_authority_after' AND NOT a.attisdropped)
            ELSE '' END
          AND f.oid=to_regprocedure('public.' || required.fn || '()')
      )
    ) AS ready`;
  return row?.ready === true;
}

export const PRISMA_SERVICE_OPTIONS = Symbol('PRISMA_SERVICE_OPTIONS');

export interface PrismaServiceOptions {
  datasourceUrl?: string;
  enforcePrincipal?: boolean;
}

export interface AppDatabasePrincipalEvidence {
  currentUser: string;
  sessionUser: string;
  rolSuper: boolean;
  rolBypassRls: boolean;
  rolCreateDb: boolean;
  rolCreateRole: boolean;
  rolReplication: boolean;
  rolInherit: boolean;
  memberships: string[];
}

export const DATABASE_PRINCIPAL_QUERY = `
  SELECT
    current_user::text AS "currentUser",
    session_user::text AS "sessionUser",
    r.rolsuper AS "rolSuper",
    r.rolbypassrls AS "rolBypassRls",
    r.rolcreatedb AS "rolCreateDb",
    r.rolcreaterole AS "rolCreateRole",
    r.rolreplication AS "rolReplication",
    r.rolinherit AS "rolInherit",
    COALESCE(
      ARRAY(
        SELECT g.rolname::text
        FROM pg_auth_members m
        JOIN pg_roles g ON g.oid = m.roleid
        WHERE m.member = r.oid
      ),
      ARRAY[]::text[]
    ) AS "memberships"
  FROM pg_roles r
  WHERE r.rolname = current_user
`;

export function isAuthorizedAppDatabasePrincipal(
  evidence: AppDatabasePrincipalEvidence | null | undefined,
): boolean {
  if (!evidence) return false;
  return (
    evidence.sessionUser === 'gain_saas_app' &&
    evidence.currentUser === 'gain_saas_app' &&
    !evidence.rolSuper &&
    !evidence.rolBypassRls &&
    !evidence.rolCreateDb &&
    !evidence.rolCreateRole &&
    !evidence.rolReplication &&
    evidence.rolInherit &&
    Array.isArray(evidence.memberships) &&
    evidence.memberships.length === 0
  );
}

const UNAVAILABLE_APP_DATABASE_URL = 'postgresql://gain_saas_app@127.0.0.1:0/gain_saas';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface WorkspaceScope {
  workspaceId: string;
  tx: Prisma.TransactionClient;
}

const workspaceStorage = new AsyncLocalStorage<WorkspaceScope>();

export function hasWorkspaceTransaction(): boolean {
  return workspaceStorage.getStore() !== undefined;
}

const OWN_METHODS = new Set([
  'withWorkspace',
  'health',
  'verifyPrincipal',
  'onModuleInit',
  'onModuleDestroy',
]);

/**
 * SaaS 自有库连接（运行时优先 APP_DATABASE_URL = gain_saas_app 非 owner 角色）。
 * 生产环境强制校验 principal 与 APP_DATABASE_URL；租户表查询/写入经 withWorkspace()
 * 在单事务内通过 set_config('app.current_workspace_id', wid, true) 注入 RLS 上下文，
 * 并由 AsyncLocalStorage + Proxy 透明绑定同上下文内的嵌套服务调用。
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private readonly shouldEnforcePrincipal: boolean;
  private principalVerified = false;

  constructor(
    @Optional()
    @Inject(PRISMA_SERVICE_OPTIONS)
    options?: PrismaServiceOptions,
  ) {
    const appUrl = options?.datasourceUrl?.trim() || process.env.APP_DATABASE_URL?.trim();
    const fallbackUrl =
      process.env.NODE_ENV !== 'production' ? process.env.DATABASE_URL?.trim() : undefined;
    const datasourceUrl = appUrl || fallbackUrl || UNAVAILABLE_APP_DATABASE_URL;
    super({ datasourceUrl });

    this.shouldEnforcePrincipal =
      options?.enforcePrincipal ??
      (process.env.NODE_ENV === 'production' || Boolean(process.env.APP_DATABASE_URL?.trim()));

    const target = this;
    return new Proxy(this, {
      get(obj, prop) {
        if (prop === 'then') return undefined;
        if (typeof prop === 'string' && OWN_METHODS.has(prop)) {
          const val = Reflect.get(obj, prop, obj);
          return typeof val === 'function' ? val.bind(obj) : val;
        }
        const store = workspaceStorage.getStore();
        if (store) {
          if (prop === '$transaction') {
            return (arg: unknown) => {
              if (typeof arg === 'function') {
                return (arg as (tx: Prisma.TransactionClient) => Promise<unknown>)(store.tx);
              }
              if (Array.isArray(arg)) {
                return Promise.all(arg);
              }
              throw new Error('Unsupported $transaction argument inside withWorkspace');
            };
          }
          if (
            prop === '$queryRaw' ||
            prop === '$queryRawUnsafe' ||
            prop === '$executeRaw' ||
            prop === '$executeRawUnsafe'
          ) {
            const txVal = Reflect.get(store.tx, prop, store.tx);
            return typeof txVal === 'function' ? txVal.bind(store.tx) : txVal;
          }
          if (
            typeof prop === 'string' &&
            !prop.startsWith('$') &&
            !prop.startsWith('_') &&
            prop in store.tx
          ) {
            return Reflect.get(store.tx, prop, store.tx);
          }
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  }

  async onModuleInit(): Promise<void> {
    if (this.shouldEnforcePrincipal) {
      await this.verifyPrincipal();
      if (!await employeeSchemaReady(this)) throw new Error('EMPLOYEE_SCHEMA_NOT_READY');
    }
  }

  async verifyPrincipal(): Promise<AppDatabasePrincipalEvidence> {
    const rows = await PrismaClient.prototype.$queryRawUnsafe.call(
      this,
      DATABASE_PRINCIPAL_QUERY,
    ) as AppDatabasePrincipalEvidence[];
    const evidence = rows[0];
    if (!isAuthorizedAppDatabasePrincipal(evidence)) {
      throw new Error(
        `DATABASE_PRINCIPAL_INVALID: expected non-privileged role gain_saas_app, got ${JSON.stringify(evidence ?? null)}`,
      );
    }
    this.principalVerified = true;
    return evidence;
  }

  async withWorkspace<T>(
    workspaceId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel; requireTopLevel?: boolean },
  ): Promise<T> {
    if (typeof workspaceId !== 'string' || !UUID_RE.test(workspaceId)) {
      throw new Error('INVALID_WORKSPACE_ID: workspaceId must be a valid UUID');
    }
    const normalizedId = workspaceId.toLowerCase();
    const { requireTopLevel, ...transactionOptions } = options ?? {};
    const current = workspaceStorage.getStore();
    if (current) {
      if (requireTopLevel) throw new Error('WORKSPACE_TRANSACTION_MUST_BE_TOP_LEVEL');
      if (current.workspaceId !== normalizedId) {
        throw new Error(
          `CROSS_WORKSPACE_CONTEXT_VIOLATION: active=${current.workspaceId} requested=${normalizedId}`,
        );
      }
      return fn(current.tx);
    }
    if (this.shouldEnforcePrincipal && !this.principalVerified) {
      await this.verifyPrincipal();
    }
    return PrismaClient.prototype.$transaction.call(
      this,
      async (tx: Prisma.TransactionClient) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${normalizedId}, true)`;
        return workspaceStorage.run({ workspaceId: normalizedId, tx }, () => fn(tx));
      },
      transactionOptions,
    ) as Promise<T>;
  }

  async health(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const t0 = Date.now();
    try {
      await PrismaClient.prototype.$queryRaw.call(this, Prisma.sql`SELECT 1`);
      if (this.shouldEnforcePrincipal) {
        await this.verifyPrincipal();
      }
      return { ok: true, latencyMs: Date.now() - t0 };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async onModuleDestroy(): Promise<void> {
    await PrismaClient.prototype.$disconnect
      .call(this)
      .catch((err: unknown) => this.logger.warn(`断开数据库连接失败: ${String(err)}`));
  }
}
