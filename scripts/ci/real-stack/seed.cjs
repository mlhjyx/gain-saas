const path = require('node:path');
const { createRequire } = require('node:module');
const api = createRequire('/app/apps/api/package.json');
const { PrismaClient } = api('@prisma/client');
const runtime = name => require(path.join('/app/apps/api/dist', name));

async function seed() {
  const prisma = new PrismaClient();
  try {
    const { DiscoveryProviderRegistry } = runtime('discovery/provider.registry');
    await new DiscoveryProviderRegistry().seed(prisma);
    await runtime('compliance/jurisdiction-policy.seed').seedJurisdictionPolicy(prisma);
    await runtime('sanctions/sanctions-seed').seedSanctions(prisma);
    await runtime('skills/skill-catalog.seed').seedSkillCatalog(prisma);
    await runtime('skills/packs/pack-catalog.seed').seedPackCatalog(prisma);
    await runtime('agents/agent-catalog.seed').seedAgentCatalog(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

seed().catch(error => {
  console.error(error?.code ?? error?.name ?? 'SEED_FAILED');
  process.exitCode = 1;
});
