const assert = require('node:assert/strict');
const { SiteBuildBudgetGrantVerifier } = require('/app/apps/api/dist/site-builder/site-build-budget-grant');

async function verify() {
  const verifier = new SiteBuildBudgetGrantVerifier();
  try {
    const scope = {
      operation: 'intake',
      workspaceId: process.env.FIXTURE_WORKSPACE,
      requestSha256: 'a'.repeat(64),
    };
    const grant = await verifier.verify(process.env.FIXTURE_GRANT, scope);
    assert.equal(grant.capMicrousd, 1n);
    await assert.rejects(
      () => verifier.verify(process.env.FIXTURE_GRANT, { ...scope, requestSha256: 'b'.repeat(64) }),
      error => error.code === 'BUDGET_GRANT_SCOPE_MISMATCH' && error.getStatus?.() === 403,
    );
  } finally {
    verifier.onModuleDestroy();
  }
}

verify().catch(error => {
  console.error(error?.name ?? 'GRANT_PROBE_FAILED');
  process.exitCode = 1;
});
