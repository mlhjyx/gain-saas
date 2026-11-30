import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactName, checkArchiveEvidence, checkAttempt, checkReceipt, github, readExpectedMigrations, readMainPair, repository } from './patrol.mjs';

const [runId, ...assertions] = process.argv.slice(2);
const repo = `repos/${repository}`;
const base = `${repo}/actions/runs/${runId}`;
function requireFact(ok, reason) {
  if (!ok) throw new Error(reason);
}

function zipCommand(args) {
  return execFileSync('unzip', args, { timeout: 10000, maxBuffer: 512 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function checkArchive(artifact, run, current, expectedMigrations) {
  const bytes = execFileSync('gh', ['api', `${repo}/actions/artifacts/${artifact.id}/zip`],
    { timeout: 30000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  requireFact(digest === artifact.digest, 'artifact archive digest mismatch');
  const dir = mkdtempSync(join(tmpdir(), 'dual-main-patrol-'));
  try {
    const archive = join(dir, 'artifact.zip');
    writeFileSync(archive, bytes);
    const files = zipCommand(['-Z1', archive]).toString().trimEnd().split('\n');
    requireFact(new Set(files).size === files.length && files.includes('patrol.json'), 'unexpected artifact entries');
    const receipt = JSON.parse(zipCommand(['-p', archive, 'patrol.json']));
    checkReceipt(receipt, run, artifact, current, Date.now(), assertions);
    checkArchiveEvidence(receipt, files, path => zipCommand(['-p', archive, path]).toString('utf8'), { expectedMigrations });
    return receipt;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  requireFact(/^[1-9][0-9]{0,15}$/.test(runId ?? '') && assertions.every(id => /^A(0[1-9]|1[0-4])$/.test(id)),
    'usage: node verify-patrol.mjs <GitHub run id> [required A01–A14 ...]');
  const run = github(base);
  requireFact(Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0 && run.run_attempt <= 100 &&
    run.id === Number(runId) && run.status === 'completed' && run.conclusion === 'success', 'invalid or unsuccessful run');
  for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
    const response = github(`${base}/attempts/${attempt}/jobs?per_page=2`);
    requireFact(response.total_count === 1 && response.jobs?.length === 1, 'unexpected patrol job count');
    const [job] = response.jobs;
    requireFact(Number.isSafeInteger(job.id) && job.id > 0, 'invalid job id');
    checkAttempt(run, [job], [github(`${repo}/check-runs/${job.id}`)], attempt);
  }
  const expected = artifactName(run.id, run.run_attempt);
  const response = github(`${base}/artifacts?name=${expected}&per_page=2`);
  requireFact(response.total_count === 1 && response.artifacts?.length === 1, 'missing or ambiguous patrol artifact');
  const [artifact] = response.artifacts;
  requireFact(Number.isSafeInteger(artifact.id) && artifact.id > 0 && artifact.name === expected &&
    artifact.expired === false && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 8 * 1024 * 1024,
    'invalid artifact metadata');
  const current = readMainPair();
  const expectedMigrations = readExpectedMigrations(current);
  const receipt = checkArchive(artifact, run, current, expectedMigrations);
  // A rerun begun during readback invalidates the earlier attempt.
  const latest = github(base);
  requireFact(latest.status === 'completed' && latest.conclusion === 'success' && latest.run_attempt === run.run_attempt,
    'run attempt changed during verification');
  checkReceipt(receipt, latest, artifact, readMainPair(), Date.now(), assertions);
  console.log(JSON.stringify({ verdict: 'verified', artifactId: artifact.id, artifactDigest: artifact.digest, receipt }));
} catch (error) {
  console.error('Patrol rejected:', error.status === undefined ? error.message : 'GitHub or ZIP read failed');
  process.exitCode = 1;
}
