import { createHash, randomUUID } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';

export const ADMIN_BRIDGE_HEADER = 'x-gain-admin-bridge-token';
export const ADMIN_BRIDGE_ISSUER = 'gain-saas:admin-process';
export const ADMIN_BRIDGE_AUDIENCE = 'gain-saas:internal-bridge';
export const ADMIN_BRIDGE_TYP = 'gain-admin-bridge+jwt';
export const ADMIN_BRIDGE_TTL_SECONDS = 15;
export const ADMIN_BRIDGE_MAX_AGE_SECONDS = 20;

export const ADMIN_BRIDGE_ACTIONS = [
  'cooperation.list',
  'cooperation.update',
  'cooperation.erase.preview',
  'cooperation.erase.execute',
  'provider_health.read',
  'provider_health.refresh',
  'evaluation.sets.list',
  'evaluation.runs.list',
  'evaluation.set.create',
  'evaluation.labels.upsert',
  'evaluation.report.read',
  'evaluation.coverage.compute',
  'workspace.list.read',
  'workspace.detail.read',
  'workspace.diagnose.read',
  'workspace.status.update',
  'resources.read',
  'resources.manage',
  'resources.channel.review',
  'resources.workspace.read',
  'resources.dispatch.review',
  'governance.read',
  'governance.manage',
  'operations.read',
  'operations.export',
  'operations.account',
  'operations.classify',
  'operations.replay',
] as const;

export type AdminBridgeActionName = (typeof ADMIN_BRIDGE_ACTIONS)[number];
const ALLOWED_ACTIONS = new Set<string>(ADMIN_BRIDGE_ACTIONS);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BASE64URL_32_RE = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function parseBridgeSecret(value: string | undefined): Buffer {
  if (!value || !BASE64URL_32_RE.test(value)) {
    throw new Error('Expected a canonical 32-byte base64url ADMIN_INTERNAL_BRIDGE_SECRET');
  }
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== value) {
    throw new Error('Invalid ADMIN_INTERNAL_BRIDGE_SECRET encoding');
  }
  return bytes;
}

export function assertLoopbackBridgeOrigin(value: string | undefined): string {
  if (!value) throw new Error('Expected a loopback ADMIN_INTERNAL_BRIDGE_ORIGIN');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid ADMIN_INTERNAL_BRIDGE_ORIGIN URL');
  }
  if (parsed.origin !== value || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('ADMIN_INTERNAL_BRIDGE_ORIGIN must be a canonical loopback origin');
  }
  return parsed.origin;
}

export function isLoopbackRemoteAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : stableJson(item))).join(',') + ']';
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + stableJson(v)).join(',') + '}';
}

export function bridgeBodyDigest(method: string, body: unknown): string {
  const upper = method.toUpperCase();
  if (upper === 'GET' || upper === 'HEAD' || body === undefined) {
    return createHash('sha256').update('').digest('hex');
  }
  return createHash('sha256').update(stableJson(body)).digest('hex');
}

export function canonicalBridgePath(rawUrl: string): string {
  const parsed = new URL(rawUrl, 'http://127.0.0.1');
  const sorted = [...parsed.searchParams.entries()].sort(([ak, av], [bk, bv]) =>
    ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
  );
  const query = new URLSearchParams(sorted).toString();
  return query ? `${parsed.pathname}?${query}` : parsed.pathname;
}

export async function signBridgeToken(params: {
  secret: Buffer;
  actorId: string;
  action: AdminBridgeActionName;
  method: string;
  path: string;
  body?: unknown;
  ttlSeconds?: number;
}): Promise<{ token: string; jti: string }> {
  const method = params.method.toUpperCase();
  const path = canonicalBridgePath(params.path);
  const bodySha256 = bridgeBodyDigest(method, params.body);
  const jti = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const ttl = params.ttlSeconds ?? ADMIN_BRIDGE_TTL_SECONDS;
  const token = await new SignJWT({
    action: params.action,
    method,
    path,
    bodySha256,
  })
    .setProtectedHeader({ alg: 'HS256', typ: ADMIN_BRIDGE_TYP })
    .setIssuer(ADMIN_BRIDGE_ISSUER)
    .setAudience(ADMIN_BRIDGE_AUDIENCE)
    .setSubject(params.actorId)
    .setJti(jti)
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .sign(params.secret);
  return { token, jti };
}

export interface VerifiedBridgeClaims {
  actorId: string;
  jti: string;
  action: AdminBridgeActionName;
  expiresAtMs: number;
}

export async function verifyBridgeToken(params: {
  secret: Buffer;
  token: string;
  expectedAction: AdminBridgeActionName;
  expectedMethod: string;
  expectedPath: string;
  body?: unknown;
}): Promise<VerifiedBridgeClaims | null> {
  if (!params.token) return null;
  try {
    const { payload } = await jwtVerify(params.token, params.secret, {
      algorithms: ['HS256'],
      typ: ADMIN_BRIDGE_TYP,
      issuer: ADMIN_BRIDGE_ISSUER,
      audience: ADMIN_BRIDGE_AUDIENCE,
      maxTokenAge: ADMIN_BRIDGE_MAX_AGE_SECONDS,
      requiredClaims: ['sub', 'jti', 'iat', 'exp', 'action', 'method', 'path', 'bodySha256'],
    });
    const actorId = typeof payload.sub === 'string' ? payload.sub.toLowerCase() : '';
    const jti = typeof payload.jti === 'string' ? payload.jti : '';
    const action = typeof payload.action === 'string' ? payload.action : '';
    const method = typeof payload.method === 'string' ? payload.method : '';
    const path = typeof payload.path === 'string' ? payload.path : '';
    const bodySha256 = typeof payload.bodySha256 === 'string' ? payload.bodySha256 : '';
    if (!UUID_RE.test(actorId) || !UUID_RE.test(jti) || !ALLOWED_ACTIONS.has(action)) return null;
    if (action !== params.expectedAction) return null;
    const expectedMethod = params.expectedMethod.toUpperCase();
    if (method !== expectedMethod) return null;
    if (path !== canonicalBridgePath(params.expectedPath)) return null;
    if (bodySha256 !== bridgeBodyDigest(expectedMethod, params.body)) return null;
    return {
      actorId,
      jti,
      action: action as AdminBridgeActionName,
      expiresAtMs: (payload.exp ?? 0) * 1000,
    };
  } catch {
    return null;
  }
}
