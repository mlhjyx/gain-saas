import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const codex = process.argv.includes('--codex');

function stop(reason) {
  if (codex) return reason ? { systemMessage: reason } : {};
  return { decision: 'stop', reason: reason ?? 'agent-check passed at fast level (diff & JS syntax only).' };
}

function hasLocalChanges() {
  try {
    const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000,
    });
    return out.trim().length > 0;
  } catch {
    return null;
  }
}

function check(input) {
  // Both hosts may deliver a second Stop. Never continue it again, even on failure.
  const active = codex ? input?.stop_hook_active : input?.continuationActive;
  const event = codex ? input?.hook_event_name : input?.hookEventName;
  if (event !== 'Stop' || typeof active !== 'boolean') {
    return stop('agent-check unavailable. Invalid Stop event.');
  }
  if (!codex && (!input.fullyIdle || input.error ||
      !['NO_TOOL_CALL', 'TERMINAL_STEP_TYPE'].includes(input.terminationReason))) {
    return stop('agent-check skipped. The turn is not idle or did not end normally.');
  }

  // Skip cleanly with zero receipt writes on read-only / clean working trees.
  const dirty = hasLocalChanges();
  if (dirty === false) {
    return codex
      ? stop()
      : stop('agent-check skipped. Clean working tree (no uncommitted changes; fast checks uncommitted diff and JS syntax only).');
  }

  const dir = process.env.AGENT_CHECK_RECEIPT_DIR || '/tmp/gainos-agent-check';
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const host = codex ? 'codex' : 'antigravity';
  const phase = active ? 'continued' : 'initial';
  const receipt = join(dir, `${host}-${phase}-${process.version}-${randomUUID()}.json`);
  const result = spawnSync(process.execPath, [
    join(root, 'scripts/agent-check.mjs'), '--mode', 'fast', '--json', '--out', receipt,
  ], { cwd: root, encoding: 'utf8', timeout: 35_000, maxBuffer: 2 * 1024 * 1024 });
  const evidence = existsSync(receipt) ? `receipt=${receipt}` : 'No receipt written.';
  const report = JSON.parse(result.stdout || 'null');
  if (result.error || result.signal || report?.schema !== 'gainos-agent-check/v1' ||
      report.mode !== 'fast' || !existsSync(receipt) ||
      !['passed', 'failed', 'incomplete'].includes(report.overall) ||
      result.status !== { passed: 0, failed: 1, incomplete: 2 }[report.overall]) {
    return stop(`agent-check unavailable or inconsistent. Verify manually. ${evidence}`);
  }
  if (report.overall === 'incomplete') return stop(`agent-check incomplete. Verify manually. ${evidence}`);
  const required = report.checks?.filter(item => item.required);
  if (report.overall === 'passed') {
    if (!required?.length || !required.every(item => item.status === 'passed' && item.exitCode === 0)) {
      return stop(`agent-check inconsistent. Verify manually. ${evidence}`);
    }
    return codex ? stop() : stop(`agent-check passed at fast level only (diff & JS syntax; TS/Vue/Prisma not checked). ${evidence}`);
  }
  if (!required?.some(item => item.status === 'failed') || active || (!codex && input.executionNum !== 0)) {
    return stop(`agent-check failed. Do not claim success. ${evidence}`);
  }
  const reason = `agent-check failed. Inspect the fast checks once. Only fix failures caused by this task within its original authorization. Respect read-only requests. Report remaining failures. ${evidence}`;
  return { decision: codex ? 'block' : 'continue', reason };
}

let response;
try {
  response = check(JSON.parse(readFileSync(0, 'utf8')));
} catch {
  response = stop('agent-check unavailable. Verify the event, checker and receipt manually.');
}
process.stdout.write(JSON.stringify(response) + '\n');
