import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { DATABASE_PRINCIPAL_QUERY, type AppDatabasePrincipalEvidence } from '../shared/prisma.service.js';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';

@Injectable()
export class AdminDatabase extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(@Inject(ADMIN_CONFIG) config: AdminConfig) {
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
    const [permissions] = await this.$queryRaw<{ready: boolean}[]>`
      SELECT has_function_privilege('public.admin_locked_grants(uuid)', 'EXECUTE')
        AND has_function_privilege('public.admin_login_account(text)', 'EXECUTE')
        AND has_table_privilege('public.admin_session', 'SELECT')
        AND has_column_privilege('public.admin_session', 'revoked_at', 'UPDATE')
        AND has_table_privilege('public.admin_login_throttle', 'SELECT')
        AND has_table_privilege('public.admin_login_throttle', 'INSERT')
        AND has_table_privilege('public.admin_login_throttle', 'UPDATE')
        AND has_table_privilege('public.admin_login_throttle', 'DELETE')
        AND has_table_privilege('public.admin_identity', 'SELECT')
        AND has_table_privilege('public.admin_session', 'INSERT')
        AND has_column_privilege('public.admin_identity', 'last_counter', 'UPDATE')
        AND NOT has_any_column_privilege('public.ops_user', 'SELECT, UPDATE')
        AND NOT has_any_column_privilege('public.workspace', 'UPDATE')
        AND NOT has_column_privilege('public.admin_identity', 'factor_jwe', 'UPDATE')
        AND NOT has_column_privilege('public.admin_identity', 'revoked_at', 'UPDATE')
        AND NOT has_table_privilege('public.admin_identity', 'INSERT, DELETE')
        AND NOT has_table_privilege('public.admin_workspace_grant', 'INSERT, UPDATE, DELETE')
        AS ready`;
    if (!permissions?.ready) throw new Error('Invalid admin database permissions');
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
