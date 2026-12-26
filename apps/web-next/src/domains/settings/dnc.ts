import { canonicalizeSuppressionChannel } from '../../../../../packages/shared/src/outreach-t0';

type Row = Record<string, unknown>;

export async function verifiedChannel(response: Row, type: string, value: string,
  workspaceId: string | null | undefined, requestId?: string): Promise<Row | null> {
  if (!Array.isArray(response.results) || response.results.length !== 1) return null;
  const row = response.results[0];
  if (row?.type !== type || typeof row.suppressed !== 'boolean') return null;
  if (type !== 'email') return row;
  const email = canonicalizeSuppressionChannel('email', value);
  const proof = response.emailCheck as Row | undefined;
  if (!email || !requestId || !workspaceId || proof?.verified !== true ||
    proof.requestId !== requestId || proof.workspaceId !== workspaceId || !globalThis.crypto?.subtle) return null;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email));
  const hex = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  return proof.valueHash === hex && row.valueHash === hex ? row : null;
}

export function mayRevoke(item: Row) {
  if (item.active === false) return false;
  if (item.type === 'email') return typeof item.targetSignalId === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item.targetSignalId);
  return (item.type === 'phone' || item.type === 'whatsapp') && item.revocable === true;
}

export function remainingReasons(result: Row): string[] {
  const suppression = result.suppression as Row | undefined;
  const reasons = suppression?.activeReasons ?? result.activeReasons;
  return Array.isArray(reasons) ? reasons.filter(r => typeof r === 'string') : [];
}
