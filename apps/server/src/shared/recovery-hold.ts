import { readFileSync, lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

// This manifest lives outside both restored databases. Set the same absolute
// path on every process before the restore, while all workers are stopped.
const uuid = z.string().uuid().transform(id => id.toLowerCase());
const manifest = z.object({
  version: z.literal(1),
  incidentId: z.string().uuid(),
  phase: z.enum(['locked', 'restricted']),
  clearedWorkspaceIds: z.array(uuid),
  replayWorkspaceIds: z.array(uuid),
}).strict();

function recovery() {
  const path = process.env.GAIN_SAAS_RECOVERY_FILE;
  if (path === undefined) return null;
  try {
    if (!isAbsolute(path)) return false;
    const st = lstatSync(path);
    if (!st.isFile() || st.size > 1024 * 1024 || (st.mode & 0o022) !== 0) return false;
    return manifest.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return false;
  }
}

export function requireRecoveryStartup(): void {
  const state = recovery();
  if (state !== null && (!state || state.phase !== 'restricted')) {
    throw new Error('RECOVERY_LOCKED: recovery manifest missing, invalid or locked');
  }
}

export function isRecoveryHeld(workspaceId?: string): boolean {
  const state = recovery();
  return state !== null && (!state || state.phase !== 'restricted' ||
    !workspaceId || !state.clearedWorkspaceIds.includes(workspaceId.toLowerCase()));
}

export function mayReplayWorkspace(workspaceId: string): boolean {
  const state = recovery();
  return state === null || (!!state && state.phase === 'restricted' &&
    (state.replayWorkspaceIds.includes(workspaceId.toLowerCase()) ||
      state.clearedWorkspaceIds.includes(workspaceId.toLowerCase())));
}

// While reconciling a restore, the ordinary Web process serves only the
// engine's key lookup. A webhook must retry, never receive a false success.
export function recoveryConfigured(): boolean {
  return process.env.GAIN_SAAS_RECOVERY_FILE !== undefined;
}

export function recoveryWebAllows(method: string, path: string): boolean {
  const state = recovery();
  return state === null || (!!state && state.phase === 'restricted' &&
    method === 'GET' && path === '/.well-known/jwks.json');
}
