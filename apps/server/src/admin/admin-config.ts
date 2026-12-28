import { assertLoopbackBridgeOrigin, parseBridgeSecret } from '../shared/admin-bridge-protocol.js';
import { parsePiiKeyring, type PiiKeyring } from '../shared/pii-crypto.js';
export const ADMIN_CONFIG = Symbol('ADMIN_CONFIG');

export interface AdminInternalBridgeConfig {
  origin: string;
  secret: Buffer;
}

export interface AdminConfig {
  origin: string;
  databaseUrl: string;
  signingKey: Buffer;
  factorKey: Buffer;
  enterpriseExecution?: boolean;
  intakeKeys?: PiiKeyring | null;
  internalBridge?: AdminInternalBridgeConfig | null;
}

function readKey(value: string | undefined) {
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new Error('Expected an independent base64url-encoded admin key');
  }
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== value) {
    throw new Error('Invalid admin key encoding');
  }
  return bytes;
}

/** No fallback to the customer application, its database settings or its environment loader. */
export function readAdminConfig(env: NodeJS.ProcessEnv) {
  const raw = env.ADMIN_PORT ?? '0';
  if (!/^(?:0|[1-9]\d{0,4})$/.test(raw) || Number(raw) > 65535) {
    throw new Error('ADMIN_PORT must be a port number (0 selects a free port)');
  }
  const listener = { host: '127.0.0.1', port: Number(raw) };
  if (env.ADMIN_ENABLED === undefined || env.ADMIN_ENABLED === 'false') {
    return { ...listener, auth: null };
  }
  if (env.ADMIN_ENABLED !== 'true') throw new Error('Invalid ADMIN_ENABLED');

  const site = new URL(env.ADMIN_ORIGIN ?? '');
  const local = env.NODE_ENV === 'test' && site.protocol === 'http:' && site.hostname === '127.0.0.1';
  if (site.origin !== env.ADMIN_ORIGIN || (site.protocol !== 'https:' && !local)) {
    throw new Error('Expected a canonical HTTPS admin origin');
  }

  const database = new URL(env.ADMIN_DATABASE_URL ?? '');
  if (!['postgresql:', 'postgres:'].includes(database.protocol) || database.username !== 'gain_saas_admin') {
    throw new Error('Invalid admin database principal');
  }
  database.searchParams.set('connection_limit', '4');
  database.searchParams.set('pool_timeout', '3');
  database.searchParams.set('connect_timeout', '3');
  const signingKey = readKey(env.ADMIN_SIGNING_KEY);
  const factorKey = readKey(env.ADMIN_FACTOR_KEY);
  if (signingKey.equals(factorKey)) throw new Error('Admin keys must be independent');
  // Explicit opt-in only. Do not load the Web environment or inherit customer credentials.
  const intakeKeys = parsePiiKeyring(env.ADMIN_INTAKE_KEYRING_JSON, env.ADMIN_INTAKE_KEY);
  const executionFlag = env.ADMIN_ENTERPRISE_EXECUTION_ENABLED ?? 'false';
  if (!['true','false'].includes(executionFlag) || (executionFlag === 'true' && !intakeKeys)) {
    throw new Error('Enterprise execution requires explicit configuration and intake keys');
  }
  if (intakeKeys && [...intakeKeys.keys.values()].some(k => k.equals(signingKey) || k.equals(factorKey))) {
    throw new Error('Intake material must be independent of the management keys');
  }
  const bridgeOriginRaw = env.ADMIN_INTERNAL_BRIDGE_ORIGIN?.trim() || undefined;
  const bridgeSecretRaw = env.ADMIN_INTERNAL_BRIDGE_SECRET?.trim() || undefined;
  let internalBridge: AdminInternalBridgeConfig | null = null;
  if (bridgeOriginRaw || bridgeSecretRaw) {
    if (!bridgeOriginRaw || !bridgeSecretRaw) {
      throw new Error('Both ADMIN_INTERNAL_BRIDGE_ORIGIN and ADMIN_INTERNAL_BRIDGE_SECRET are required together');
    }
    const bridgeOrigin = assertLoopbackBridgeOrigin(bridgeOriginRaw);
    const bridgeSecret = parseBridgeSecret(bridgeSecretRaw);
    if (
      bridgeSecret.equals(signingKey) ||
      bridgeSecret.equals(factorKey) ||
      (intakeKeys && [...intakeKeys.keys.values()].some(k => k.equals(bridgeSecret)))
    ) {
      throw new Error('Internal bridge secret must be independent of admin and intake keys');
    }
    internalBridge = { origin: bridgeOrigin, secret: bridgeSecret };
  }
  return {
    ...listener,
    auth: {
      origin: site.origin,
      databaseUrl: database.href,
      signingKey,
      factorKey,
      intakeKeys,
      enterpriseExecution: executionFlag === 'true',
      internalBridge,
    } satisfies AdminConfig,
  };
}
