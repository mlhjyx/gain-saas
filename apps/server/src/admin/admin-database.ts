import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { DATABASE_PRINCIPAL_QUERY, employeeSchemaReady, type AppDatabasePrincipalEvidence } from '../shared/prisma.service.js';
import { resourceRoutines } from '../shared/employee-resource-schema.js';
import { sharingRoutines } from '../shared/employee-sharing-schema.js';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';

@Injectable()
export class AdminDatabase extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(@Inject(ADMIN_CONFIG) private readonly config: AdminConfig) {
    super({ datasourceUrl: config.databaseUrl });
  }

  async onModuleInit() {
    await this.verify();
  }

  async verify() {
    const [p] = await this.$queryRawUnsafe<AppDatabasePrincipalEvidence[]>(DATABASE_PRINCIPAL_QUERY);
    if (!p || p.currentUser !== 'gain_saas_admin' || p.sessionUser !== p.currentUser ||
        p.rolSuper || p.rolBypassRls || p.rolCreateDb || p.rolCreateRole || p.rolReplication ||
        p.memberships.length !== 0) {
      throw new Error('Invalid admin principal');
    }
    // Match the dedicated role's effective privileges, including grants inherited from PUBLIC.
    // PostgreSQL treats a comma-separated privilege list as ANY, so check each required right separately.
    const [permissions] = await this.$queryRaw<{ ready: boolean }[]>`
      WITH routines(signature, allowed) AS (VALUES
        ('public.current_workspace_id()', true),
        ('public.admin_locked_grants(uuid)', true),
        ('public.admin_login_account(text)', true),
        ('public.admin_support_people(text)', true),
        ('public.admin_directory_people(text,uuid)', true),
        ('public.admin_directory_companies(uuid)', true),
        ('public.admin_support_owners()', true),
        ('public.admin_acquisition_read(uuid,uuid)', true),
        ('public.app_employee_authority()', false),
        ('public.app_pending_employee_is_unique(uuid)', false),
        ('public.app_employee_activation_step(text,text,text,text,uuid)', false),
        ('public.app_owner_activation_step(text,text,text,text,uuid)', false),
        ('public.admin_support_scope()', false),
        ('public.admin_rotate_revision()', false)
      ), expected(name, rights, update_columns) AS (VALUES
        ('admin_identity', ARRAY['SELECT'], ARRAY['last_counter']),
        ('admin_session', ARRAY['SELECT','INSERT'], ARRAY['revoked_at']),
        ('admin_login_throttle', ARRAY['SELECT','INSERT','UPDATE','DELETE'], ARRAY[]::text[]),
        ('admin_document_entitlement', ARRAY['SELECT'], ARRAY[]::text[]),
        ('admin_document_change', ARRAY['SELECT','INSERT','UPDATE'], ARRAY[]::text[]),
        ('workspace_storage_quota', ARRAY['SELECT','INSERT','UPDATE'], ARRAY[]::text[]),
        ('admin_document_audit', ARRAY['SELECT','INSERT'], ARRAY[]::text[]),
        ('admin_member_storage_snapshot', ARRAY['SELECT'], ARRAY[]::text[]),
        ('admin_support_case', ARRAY['SELECT','INSERT'],
          ARRAY['owner_id','state','next_step','review_at','version','updated_at']),
        ('admin_support_audit', ARRAY['SELECT','INSERT'], ARRAY[]::text[]),
        ('admin_evidence', ARRAY['SELECT'], ARRAY[]::text[])
      ), protected(name) AS (
        -- Read only through the scoped projection functions. Never grant direct access to these sources.
        SELECT unnest(ARRAY[
          'admin_workspace_grant','admin_acquisition_evidence','ops_user','workspace','users','membership',
          'employee_activation','workspace_employee_policy','employee_operation','enterprise_owner_activation','enterprise','enterprise_application','enterprise_supplement','enterprise_execution_clearance',
          'session','auth_throttle','audit_log','cooperation_intent','task_run','acquisition_task','dispatch_review',
          'qualified_lead','followup_delivery','followup_engagement','purchase_mode','purchase_project',
          'purchase_source','purchase_link','purchase_event'
        ])
      ), objects AS (
        SELECT ('public.' || name)::regclass AS rel, rights, update_columns,
               name NOT IN ('admin_identity','admin_session','admin_login_throttle') AS scoped
        FROM expected
        UNION ALL
        SELECT ('public.' || name)::regclass, ARRAY[]::text[], ARRAY[]::text[], false FROM protected
        UNION ALL
        -- Older databases do not have this table. Once installed it must be
        -- isolated, including from column-level grants to this connection.
        SELECT oid::regclass, ARRAY[]::text[], ARRAY[]::text[], true
        FROM pg_catalog.pg_class WHERE oid=to_regclass('public.employee_customer_access')
      )
      SELECT has_schema_privilege('public', 'USAGE')
        AND NOT has_schema_privilege('public', 'CREATE, USAGE WITH GRANT OPTION')
        -- Task and organization readiness belong to their optional endpoints. At
        -- management startup enforce only the absence of direct or PUBLIC
        -- privileges, including column grants and version-specific rights.
        AND NOT EXISTS (
          SELECT FROM pg_catalog.pg_class c
          WHERE c.oid IN (to_regclass('public.employee_task_responsibility'),to_regclass('public.employee_task_access'),
            to_regclass('public.employee_department'),to_regclass('public.employee_organization_member'),
            to_regclass('public.employee_management_scope'),to_regclass('public.employee_organization_decision'),
            to_regclass('public.employee_sharing_authority'),to_regclass('public.employee_sharing_binding'),
            to_regclass('public.employee_share_grant'),to_regclass('public.employee_sharing_decision'),
            to_regclass('public.employee_resource_authority'),to_regclass('public.employee_resource_grant'),
            to_regclass('public.employee_resource_decision'))
            AND (c.relowner=current_user::regrole OR has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
              OR has_table_privilege(c.oid,'DELETE,TRUNCATE,TRIGGER')
              OR EXISTS (SELECT FROM aclexplode(c.relacl) acl WHERE acl.grantee IN (0::oid,current_user::regrole)))
        )
        AND NOT EXISTS (
          SELECT FROM (${sharingRoutines} UNION ALL ${resourceRoutines}) sharing(signature,exposed,definer,result)
          WHERE has_function_privilege(to_regprocedure('public.' || sharing.signature),'EXECUTE')
        )
        AND NOT EXISTS (
          SELECT FROM routines WHERE has_function_privilege(signature, 'EXECUTE') IS DISTINCT FROM allowed
            OR has_function_privilege(signature, 'EXECUTE WITH GRANT OPTION')
        )
        AND NOT EXISTS (
          SELECT FROM unnest(ARRAY['public.app_employee_can_resume(uuid)','public.app_employee_handover(uuid)',
            'public.app_employee_undisputed()', 'public.guard_employee_customer_access()',
            'public.retire_employee_customer_access()', 'public.guard_employee_task_decision()',
            'public.retire_employee_task_access()', 'public.app_employee_department_version(uuid)',
            'public.app_employee_organization_version(uuid)', 'public.guard_employee_organization()',
            'public.mark_employee_department_change()', 'public.retire_employee_management_scope()',
            'public.organization_department_occupied(uuid)',
            'public.organization_subject_binding(uuid,uuid,uuid,text,text,text,text,uuid)',
            'public.app_employee_organization(uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,text,text)']) sig
          WHERE has_function_privilege(to_regprocedure(sig),'EXECUTE')
        )
        AND NOT EXISTS (
          SELECT FROM objects o CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p(priv)
          WHERE has_table_privilege(o.rel, priv) IS DISTINCT FROM (priv = ANY(o.rights))
            OR has_table_privilege(o.rel, priv || ' WITH GRANT OPTION')
        )
        AND NOT EXISTS (
          SELECT FROM objects o JOIN pg_catalog.pg_class c ON c.oid = o.rel
          WHERE (o.scoped AND NOT (c.relrowsecurity AND c.relforcerowsecurity))
            OR has_table_privilege(o.rel, 'TRUNCATE, TRIGGER')
            OR has_any_column_privilege(o.rel, 'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')
            OR (NOT 'SELECT' = ANY(o.rights) AND has_any_column_privilege(o.rel, 'SELECT'))
            OR (NOT 'INSERT' = ANY(o.rights) AND has_any_column_privilege(o.rel, 'INSERT'))
            OR (NOT 'UPDATE' = ANY(o.rights) AND (
              EXISTS (SELECT FROM unnest(o.update_columns) AS columns_to_check(col)
                      WHERE NOT has_column_privilege(o.rel, col, 'UPDATE'))
              OR EXISTS (SELECT FROM pg_catalog.pg_attribute a
                         WHERE a.attrelid = o.rel AND a.attnum > 0 AND NOT a.attisdropped
                           AND NOT a.attname::text = ANY(o.update_columns)
                           AND has_column_privilege(o.rel, a.attnum, 'UPDATE'))
            ))
        ) AS ready`;
    if (this.config.intakeKeys) {
      const [review] = await this.$queryRaw<{ok:boolean}[]>`
        WITH rights(rel,updatable) AS (VALUES
          ('public.admin_application_review'::regclass,ARRAY['stage','kind','version','handler_id','handler_revision','evidence','reason','subject_key','target_workspace_id','target_revision','updated_at']),
          ('public.admin_application_audit'::regclass,ARRAY[]::text[])
        )
        SELECT NOT EXISTS (
          SELECT FROM unnest(ARRAY['public.admin_intake_actor(uuid)','public.admin_intake_source(uuid)',
            'public.admin_intake_target(uuid,text,text)']) f
          WHERE NOT has_function_privilege(f,'EXECUTE') OR has_function_privilege(f,'EXECUTE WITH GRANT OPTION')
        ) AND NOT EXISTS (
          SELECT FROM rights r JOIN pg_class c ON c.oid=r.rel JOIN pg_attribute a ON a.attrelid=r.rel
          WHERE a.attnum>0 AND NOT a.attisdropped AND (
            NOT (c.relrowsecurity AND c.relforcerowsecurity AND has_table_privilege(r.rel,'SELECT'))
            OR has_any_column_privilege(r.rel,'INSERT') <> (r.rel='public.admin_application_audit'::regclass)
            OR has_table_privilege(r.rel,'DELETE,TRUNCATE,TRIGGER,UPDATE')
            OR has_any_column_privilege(r.rel,'REFERENCES, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION, SELECT WITH GRANT OPTION')
            OR has_column_privilege(r.rel,a.attnum,'UPDATE') <> (a.attname::text=ANY(r.updatable)))
        ) AS ok`;
      if (!review?.ok) throw new Error('Invalid enterprise review permissions');
    }
    if (this.config.enterpriseExecution) {
      const [execution] = await this.$queryRaw<{ok:boolean}[]>`
        SELECT NOT EXISTS (
          SELECT FROM unnest(ARRAY['public.admin_execution_candidate(uuid,text,text)',
            'public.admin_execution_state(uuid)',
            'public.admin_execute_enterprise(uuid,integer,text,text,text,text,text,text[],boolean)']) f
          WHERE NOT has_function_privilege(f,'EXECUTE') OR has_function_privilege(f,'EXECUTE WITH GRANT OPTION')
        ) AND EXISTS (SELECT FROM pg_index WHERE indexrelid='public.enterprise_verified_subject'::regclass
          AND indrelid='public.enterprise'::regclass AND indisvalid AND indisunique)
        AND EXISTS (SELECT FROM pg_class WHERE oid='public.enterprise_execution_clearance'::regclass
          AND relrowsecurity AND relforcerowsecurity)
        -- A partially migrated database must not accept execution. Verify the
        -- actual table, function, firing mode and deferred audit constraint.
        AND NOT EXISTS (
          SELECT FROM (VALUES
            ('bind_execution_clearance','public.bind_execution_clearance()',false),
            ('execution_receipt_required','public.check_execution_receipt()',true),
            ('guard_execution_receipt','public.guard_execution_receipt()',false)
          ) required(name,signature,deferred_check)
          WHERE NOT EXISTS (
            SELECT FROM pg_catalog.pg_trigger t
            WHERE t.tgrelid='public.enterprise_execution_clearance'::regclass
              AND t.tgname=required.name AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')
              AND t.tgfoid=to_regprocedure(required.signature)
              AND t.tgdeferrable=required.deferred_check AND t.tginitdeferred=required.deferred_check
          )
        ) AS ok`;
      if (!execution?.ok || !await employeeSchemaReady(this)) throw new Error('Invalid enterprise execution permissions');
    }
    if (this.config.internalBridge) {
      const [platform] = await this.$queryRaw<{ ok: boolean }[]>`
        SELECT has_function_privilege('public.admin_platform_actor(uuid)', 'EXECUTE')
          AND NOT has_function_privilege('public.admin_platform_actor(uuid)', 'EXECUTE WITH GRANT OPTION') AS ok`;
      if (!platform?.ok) throw new Error('Invalid platform bridge permissions');
    }
    if (!permissions?.ready) throw new Error('Invalid admin database permissions');
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
