import { parseArgs } from 'node:util';
import { followupUuid } from '../followup/delivery-projection.js';
import { adoptOutcomeIntents, redriveOutcome, summarizeFollowupOutbox } from '../followup/outcome-cutover.js';
import { FollowupServicePrincipals } from '../followup/service-principals.service.js';
import { PrismaService } from '../shared/prisma.service.js';

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: {
      workspace: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, event: { type: 'string' },
    },
  });
  const workspaceId = followupUuid(values.workspace);
  const operation = positionals.length === 1 ? positionals[0] : null;
  if (!workspaceId || !operation || !['summary', 'adopt-a2', 'redrive'].includes(operation)) {
    throw new Error('INVALID_FOLLOWUP_OUTBOX_ARGUMENTS');
  }
  const prisma = new PrismaService({ enforcePrincipal: true });
  try {
    await prisma.verifyPrincipal();
    if (operation === 'summary') {
      console.log(JSON.stringify(await summarizeFollowupOutbox(prisma, workspaceId)));
      return;
    }
    const actor = await new FollowupServicePrincipals(prisma).resolve(workspaceId, 'outcome_dispatch');
    if (!actor) throw new Error('FOLLOWUP_DISPATCHER_INACTIVE');
    if (operation === 'adopt-a2') {
      const from = new Date(values.from ?? '');
      const to = new Date(values.to ?? '');
      const utcTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
      if (!utcTime.test(values.from ?? '') || !utcTime.test(values.to ?? '') ||
          !(from.getTime() < to.getTime()) || to.getTime() > Date.now()) throw new Error('INVALID_CUTOVER_WINDOW');
      console.log(JSON.stringify(await adoptOutcomeIntents(prisma, actor, from, to)));
    } else {
      const eventId = followupUuid(values.event);
      if (!eventId) throw new Error('INVALID_FOLLOWUP_EVENT');
      console.log(JSON.stringify({ redriven: await redriveOutcome(prisma, actor, eventId) }));
    }
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch(() => {
  console.error('跟进出箱运维命令失败，请核对操作、参数、运行角色与迁移。');
  process.exitCode = 1;
});
