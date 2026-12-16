import '../shared/load-env.js';
/**
 * 存量回放准备(SD4 / PRD G4):把引擎 outbox_event 中出现过的工作空间登记进
 * SaaS workspace_registry,使 worker 能拉取这些 workspace 的存量事件。
 *
 * 运行:pnpm bootstrap:backfill（只读引擎库，SaaS 端需要迁移属主身份）。
 * 连接必须是能看到 outbox_event 的角色:引擎对 app_user 启用 RLS,只给 app_user
 * 会静默读到 0 行;用 OPS_BACKFILL_DATABASE_URL / ENGINE_DATABASE_URL 指向 owner
 * (或带 BYPASSRLS 的只读角色)。
 * 注意:消费还需要引擎侧 saas-event-consumer 角色映射(deploy/engine-integration.md)。
 */
import { Pool } from 'pg';
import { PrismaClient } from '@prisma/client';
import { lockFollowupClass } from '../shared/followup-classification.js';

async function readEngineWorkspaces(pool: Pool, workspaceId?: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    // An empty or partial result under row security cannot establish the import scope.
    const visibility = await client.query<{ filtered: boolean }>(
      "SELECT row_security_active('public.outbox_event'::regclass) AS filtered",
    );
    if (visibility.rows[0]?.filtered !== false) {
      throw new Error('无法确认 outbox_event 的完整可见性，已停止回填。请核对获准的引擎只读连接。');
    }
    const { rows } = await client.query<{ workspace_id: string; events: string; name: string | null }>(
      `SELECT e.workspace_id::text, count(*)::text AS events, w.name
       FROM public.outbox_event e
       LEFT JOIN public.workspace w ON w.id = e.workspace_id
       WHERE e.workspace_id IS NOT NULL AND ($1::uuid IS NULL OR e.workspace_id = $1::uuid)
       GROUP BY e.workspace_id, w.name
       ORDER BY count(*) DESC`,
      [workspaceId ?? null],
    );
    await client.query('COMMIT');
    client.release();
    return rows;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release(true);
    throw error;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const [mode, workspaceId] = args;
  const provision = mode === '--test' || mode === '--demo';
  const validUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (args.length !== 0 && !(provision && args.length === 2 && validUuid.test(workspaceId))) {
    throw new Error('用法：bootstrap:backfill [--test <workspace-uuid> | --demo <workspace-uuid>]');
  }
  const dataClass = provision ? mode.slice(2) : 'unclassified';
  const connectionString =
    process.env.OPS_BACKFILL_DATABASE_URL ??
    process.env.ENGINE_DATABASE_URL ??
    process.env.OPS_OWNER_DATABASE_URL ??
    '';
  if (!connectionString) {
    console.error('缺少引擎库连接串(OPS_BACKFILL_DATABASE_URL / ENGINE_DATABASE_URL / OPS_OWNER_DATABASE_URL),无法回填。');
    process.exit(1);
  }
  const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5000 });
  const prisma = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
  try {
    const rows = await readEngineWorkspaces(pool, workspaceId);
    console.log(`引擎侧共 ${rows.length} 个有事件的工作空间`);
    if (rows.length === 0) {
      console.warn('本次范围内没有包含引擎事件的工作空间。');
    }
    let created = 0;
    for (const row of rows) {
      const registered = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${row.workspace_id}, true)`;
        await lockFollowupClass(tx, row.workspace_id, 'exclusive');
        const existingWorkspace = await tx.workspace.findUnique({
          where: { id: row.workspace_id },
          select: { status: true },
        });
        if (existingWorkspace?.status === 'ARCHIVED') return false;

        if (!existingWorkspace) {
          const inserted = await tx.workspace.createMany({
            data: {
              id: row.workspace_id,
              name: row.name ?? `引擎存量工作空间 ${row.workspace_id.slice(0, 8)}`,
            },
            skipDuplicates: true,
          });
          if (inserted.count === 1) {
            await tx.followupWorkspaceClass.create({
              data: {
                workspaceId: row.workspace_id,
                dataClass,
                version: 1,
                basisCode: provision ? 'provisioning' : 'import_unverified',
              },
            });
          }
        }
        const existing = await tx.workspaceRegistry.findUnique({ where: { workspaceId: row.workspace_id } });
        await tx.workspaceRegistry.upsert({
          where: { workspaceId: row.workspace_id },
          create: { workspaceId: row.workspace_id },
          update: { enabled: true },
        });
        return !existing;
      });
      if (registered) created += 1;
    }
    console.log(`回填完成:新建 ${created},核对 ${rows.length} 个 workspace。`);
  } finally {
    await pool.end().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
  }
}

void main();
