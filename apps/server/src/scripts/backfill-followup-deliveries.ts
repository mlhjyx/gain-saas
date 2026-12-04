import { parseArgs } from 'node:util';
import { loadConfig } from '../config/configuration.js';
import { backfillFollowupDeliveries, liveQualification } from '../followup/backfill-deliveries.js';
import { followupUuid } from '../followup/delivery-projection.js';
import { EngineTokenSigner } from '../service/engine-token.signer.js';
import { PrismaService } from '../shared/prisma.service.js';

async function main() {
  const { values } = parseArgs({ options: { workspace: { type: 'string' }, 'page-size': { type: 'string' } } });
  const workspace = followupUuid(values.workspace);
  const pageSize = Number(values['page-size'] ?? '50');
  if ((values.workspace !== undefined && !workspace) || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
    throw new Error('INVALID_BACKFILL_ARGUMENTS');
  }

  const config = loadConfig();
  if (!config.FOLLOWUP_ENGAGEMENTS_ENABLED) throw new Error('FOLLOWUP_PROJECTION_DISABLED');
  const prisma = new PrismaService({ enforcePrincipal: true });
  const signer = new EngineTokenSigner(config);
  try {
    await prisma.verifyPrincipal();
    await signer.init();
    const workspaces = workspace ? [{ id: workspace }] : await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public.app_ops_list_workspaces() WHERE status = 'ACTIVE' ORDER BY id
    `;
    const total = { total: 0, linked: 0, erased: 0, missingKeys: 0, conflicts: 0, ineligible: 0, linkedUnverified: 0 };
    for (const { id } of workspaces) {
      const counts = await backfillFollowupDeliveries(prisma, id, pageSize, async (candidate) => {
        try {
          const token = await signer.mint({
            subjectId: 'saas-event-consumer', workspaceId: id, roles: ['saas-event-consumer'],
          });
          const url = new URL(`/api/v1/leads/${candidate.leadId}/package`, config.ENGINE_ORIGIN);
          const response = await fetch(url, {
            headers: { authorization: `Bearer ${token}` },
            redirect: 'error', signal: AbortSignal.timeout(5_000),
          });
          return liveQualification(response.status, await response.json().catch(() => null), candidate);
        } catch {
          return 'unverified';
        }
      });
      for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += counts[key];
    }
    console.log(JSON.stringify({ workspaces: workspaces.length, ...total }));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(() => {
  console.error('跟进档案回填中止。核对迁移、运行角色和参数后可重跑。');
  process.exitCode = 1;
});
