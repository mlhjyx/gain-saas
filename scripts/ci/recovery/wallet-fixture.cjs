const assert = require('node:assert/strict');
const { PrismaService } = require('/workspace/apps/server/dist/shared/prisma.service.js');
const { AuditService } = require('/workspace/apps/server/dist/shared/audit.service.js');
const { WalletService } = require('/workspace/apps/server/dist/wallet/wallet.service.js');

async function main() {
  const [mode, workspace, taskRun] = process.argv.slice(2);
  const prisma = new PrismaService({ enforcePrincipal: true });
  const wallet = new WalletService({ WALLET_BILLING_ENABLED: true }, prisma, new AuditService(prisma));
  try {
    await prisma.verifyPrincipal();
    if (mode === 'seed') {
      const grant = await wallet.grantBonus(workspace, { credits: 100, externalOrderId: 'ci-recovery' }, 'ci-recovery');
      assert.equal(grant.idempotent, false);
      const held = await wallet.holdCredits(workspace, {
        idempotencyKey: 'ci-recovery-hold', actionCode: 'ci_recovery', refType: 'discovery_task_run',
        refId: taskRun, credits: 20, actorId: 'ci-recovery',
      });
      assert.equal(held.hold?.status, 'HELD');
    } else if (mode === 'compatibility') {
      assert.equal((await wallet.listHolds(workspace)).length, 1);
    } else {
      throw new Error('unknown wallet fixture operation');
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(error => {
  const code = error?.code;
  console.error(/^P[0-9]{4}$/.test(code) ? code : 'WALLET_FIXTURE_FAILED');
  process.exitCode = code === 'P2022' ? 42 : 1;
});
