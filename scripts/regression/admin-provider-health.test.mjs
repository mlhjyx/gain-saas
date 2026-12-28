// Exercise PR 03 (Provider Health) end-to-end against isolated PostgreSQL 18:
// - platform_role (super_admin / ops_support) vs workspace diagnose vs finance / intake / unauthorized isolation
// - strict query-only workspaceId validation (reject empty, duplicate, invalid UUID, nil UUID, OPS_ENGINE_WORKSPACE sentinel, body workspaceId)
// - RS256 saas-ops token verification against loopback mock engine
// - strict DTO projection, scope mismatch rejection, real-zero/null preservation, and text secret/PII redaction
// - two-phase strictly persisted refresh audit (requested committed BEFORE engine call; completed records SUCCEEDED / FAILED / UNKNOWN)
// - full fault matrix: probe timeout, engine HTTP 502, truncated JSON, headers timeout, HTTP 200 body timeout, outer bridge timeout with requestId continuity, and audit-write failure (0 engine calls).
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { api, createEmployeeFixture, migration } from './employee-postgres-fixture.mjs';

const { NestFactory } = api('@nestjs/core');
const { Module } = api('@nestjs/common');
const express = api('express');
const { EncryptJWT, createLocalJWKSet, jwtVerify } = api('jose');
const argon2 = api('argon2');
const { TOTP } = api('otpauth');

const { AdminAccessService } = api('./dist/admin/access.service.js');
const { AdminBridgeClient } = api('./dist/admin/admin-bridge.client.js');
const {
  ADMIN_PROVIDER_HEALTH_TIMEOUTS,
  AdminProviderHealthService,
} = api('./dist/admin/provider-health.service.js');
const { AdminSessionService } = api('./dist/admin/session.service.js');
const { AdminBridgeGuard } = api('./dist/admin-bridge/admin-bridge.guard.js');
const { AdminBridgeProviderHealthController } = api('./dist/admin-bridge/admin-bridge-provider-health.controller.js');
const {
  ADMIN_BRIDGE_PROVIDER_HEALTH_TIMEOUTS,
  AdminBridgeProviderHealthService,
  classifyUpstreamEngineErrorCode,
  resolveRefreshAuditState,
} = api('./dist/admin-bridge/admin-bridge-provider-health.service.js');
const { OpsEngineClient } = api('./dist/ops/ops-engine.client.js');
const { EngineTokenSigner, OPS_ENGINE_WORKSPACE } = api('./dist/service/engine-token.signer.js');
const {
  ADMIN_BRIDGE_HEADER,
  signBridgeToken,
} = api('./dist/shared/admin-bridge-protocol.js');
const { APP_CONFIG } = api('./dist/shared/config.module.js');
const { GlobalHttpExceptionFilter } = api('./dist/shared/http-exception.filter.js');
const { parsePiiKeyring } = api('./dist/shared/pii-crypto.js');
const { PrismaService } = api('./dist/shared/prisma.service.js');

const httpError = (status, code) => error =>
  error?.getStatus?.() === status &&
  (error?.getResponse?.()?.code === code || error?.getResponse?.()?.error?.code === code);

async function enrollOperator(db, config, { email, password, grants = [], intakeRole = null, platformRole = null }) {
  const opsUserId = randomUUID();
  const passwordHash = await argon2.hash(password);
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const factorJwe = await new EncryptJWT({ secret })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: 'gain-admin-factor+jwt' })
    .setIssuer('gain-saas:admin-enrollment')
    .setAudience(config.origin)
    .setSubject(opsUserId)
    .encrypt(config.factorKey);
  await db.query(
    `INSERT INTO public.ops_user(id, email, password_hash, status) VALUES ($1, $2, $3, 'active')`,
    [opsUserId, email, passwordHash],
  );
  await db.query(
    `INSERT INTO public.admin_identity(ops_user_id, factor_jwe, intake_role, intake_expires_at, platform_role, platform_expires_at)
     VALUES (
       $1, $2,
       $3, CASE WHEN $3::text IS NULL THEN NULL ELSE now() + interval '2 hours' END,
       $4, CASE WHEN $4::text IS NULL THEN NULL ELSE now() + interval '2 hours' END
     )`,
    [opsUserId, factorJwe, intakeRole, platformRole],
  );
  for (const grant of grants) {
    await db.scoped(grant.workspaceId, async () => {
      await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [opsUserId]);
      await db.query(
        `INSERT INTO public.admin_workspace_grant(ops_user_id, workspace_id, role, expires_at)
         VALUES ($1, $2, $3, now() + interval '2 hours')`,
        [opsUserId, grant.workspaceId, grant.role],
      );
    });
  }
  const otp = new TOTP({ secret, period: 30, digits: 6 });
  return { opsUserId, email, password, code: (offsetMs = 0) => otp.generate({ timestamp: Date.now() + offsetMs }) };
}

function makeSnapshot({
  workspaceId = null,
  checkedAt = new Date().toISOString(),
  fromCache = false,
  cacheTtlSeconds = 300,
  probeTimeout = false,
  injectLeaks = false,
  overrideScope = null,
  overrideWorkspaceId = undefined,
} = {}) {
  const fakeJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3OCJ9', 'sigpart1234567890'].join('.');
  const fakeKey = ['sk', 'live', 'secret999999'].join('-');
  const fakeLeakKey = ['sk', 'leak', '8888888888'].join('-');
  const fakeUrl = ['https://ops', ':superpass@api.provider.invalid/check?api_key=mv_secret_987654321&token=tok_hidden'].join('');
  const structuredJsonLeak = JSON.stringify({
    ['api' + '_key']: ['json', '_val_', 'alpha99'].join(''),
    ['access' + '_token']: ['json', '_tok_', 'beta88'].join(''),
    ['x-api' + '-key']: ['hdr', '_key_', 'gamma77'].join(''),
    ['client_' + 'secret']: ['inner', "'", 'quote_val99'].join(''),
    ['auth_' + 'token']: ['esc', '"', 'quote_val88'].join(''),
    ['secret_' + 'key']: 918273645,
  });
  const numericJsonLeak = '{"' + ['sec', 'ret'].join('') + '":827364519}';
  const singleQuotedLeak = ['api', 'Key', "='", 'single', '_quoted_delta66', "'"].join('');
  const authHeaderBearerLeak = ['Authori', 'zation: ', 'Bear', 'er ', 'hdrBearerSecret777'].join('');
  const authHeaderShortLeak = ['Authori', 'zation: ', 'Bear', 'er ', 's9k2'].join('');
  const proxyAuthBasicLeak = ['Proxy-Authori', 'zation: ', 'Bas', 'ic ', 'dXNlcjpwYXNzOTk='].join('');
  const leakSummary = injectLeaks
    ? `正常 ${fakeUrl} Bearer topSecretToken999 ${authHeaderBearerLeak} ${authHeaderShortLeak} ${proxyAuthBasicLeak} ${fakeKey} ${fakeJwt} ${structuredJsonLeak} ${numericJsonLeak} ${singleQuotedLeak} contact@private.invalid`
    : '探针正常，余额充足';
  const prospeoRed = probeTimeout;
  return {
    checkedAt,
    fromCache,
    cacheTtlSeconds,
    telemetryScope: overrideScope ?? (workspaceId ? 'workspace' : 'platform_circuit_only'),
    workspaceId: overrideWorkspaceId !== undefined ? overrideWorkspaceId : workspaceId,
    fxRateCnyPerUsd: 7.25,
    ...(injectLeaks ? { rawConfig: { secret: 'do-not-expose' }, debugHeaders: { authorization: 'Bearer hidden' } } : {}),
    summary: {
      overallSeverity: prospeoRed ? 'red' : 'green',
      totalProviders: 2,
      enabledProviders: 2,
      greenCount: prospeoRed ? 1 : 2,
      warnCount: 0,
      redCount: prospeoRed ? 1 : 0,
      sanctionsTotal: 1,
      sanctionsGreenCount: 1,
      sanctionsWarnCount: 0,
      sanctionsRedCount: 0,
      totalHttp402Last24h: 0,
      totalHttp429Last24h: 0,
      totalHttp5xxLast24h: prospeoRed ? 1 : 0,
      totalCircuitOpenLast24h: 0,
      zhHeadline: injectLeaks ? '摘要 ' + leakSummary : (prospeoRed ? '1 个服务商探针超时' : '全部服务商运行正常'),
      ...(injectLeaks ? { extraSecretKey: 'should-be-stripped' } : {}),
    },
    providers: [
      {
        key: 'millionverifier',
        displayName: 'MillionVerifier（邮箱主验）',
        category: 'email_verifier',
        enabled: true,
        configured: true,
        severity: 'green',
        probeStatus: 'ok',
        probeLatencyMs: 0,
        remainingCredits: 0,
        remainingUnit: 'credits',
        estimatedRemainingCalls: null,
        unitCostCny: 0.0129,
        estimatedRemainingValueCny: 0,
        circuitStatus: 'CLOSED',
        circuitOpenedAt: null,
        telemetry24h: {
          http402Count: 0,
          http429Count: 0,
          http5xxCount: 0,
          circuitOpenCount: 0,
          totalErrors: 0,
          totalCalls: 12,
        },
        failoverHint: {
          fallbackProviderKey: 'emailable',
          fallbackAvailable: true,
          zhHint: injectLeaks ? ['备源含 ', 'key', '=', 'demo', '_val_123', ' 与 user@hidden.invalid'].join('') : '备源 Emailable 可用',
        },
        zhSummary: leakSummary,
        checkedAt,
        ...(injectLeaks ? { rawApiKey: fakeLeakKey, rawProbeBody: { secret: true } } : {}),
      },
      {
        key: 'prospeo',
        displayName: 'Prospeo（联系人邮箱查找）',
        category: 'email_finder',
        enabled: true,
        configured: true,
        severity: prospeoRed ? 'red' : 'green',
        probeStatus: prospeoRed ? 'error' : 'ok',
        probeLatencyMs: prospeoRed ? 3500 : 120,
        remainingCredits: prospeoRed ? null : 240,
        remainingUnit: 'credits',
        estimatedRemainingCalls: prospeoRed ? null : 240,
        unitCostCny: 0.1435,
        estimatedRemainingValueCny: prospeoRed ? null : 34.44,
        circuitStatus: 'CLOSED',
        circuitOpenedAt: null,
        telemetry24h: {
          http402Count: 0,
          http429Count: 0,
          http5xxCount: prospeoRed ? 1 : 0,
          circuitOpenCount: 0,
          totalErrors: prospeoRed ? 1 : 0,
          totalCalls: 8,
        },
        failoverHint: null,
        zhSummary: prospeoRed ? '探针超时（3500ms）' : '运行正常',
        checkedAt,
      },
    ],
    sanctions: [
      {
        key: 'ofac_sdn',
        label: 'OFAC SDN',
        enabled: true,
        severity: 'green',
        lastFetchStatus: 'ok',
        recordCount: 15200,
        publishDate: '2026-12-27',
        lastRefreshedAt: checkedAt,
        staleDays: 0,
        zhSummary: injectLeaks ? ['制裁源同步成功 https://u', ':p@sanctions.invalid/?token=abc999'].join('') : '制裁名单同步正常',
        ...(injectLeaks ? { internalToken: 'sanctions-secret' } : {}),
      },
    ],
  };
}

test('admin provider health enforces platform/workspace auth, strict DTO redaction, two-phase audit and timeout semantics', async () => {
  const db = createEmployeeFixture();
  const { owner, app, admin } = await db.prepareDatabase('20261228190000_admin_platform_role');
  await owner.query(`
    GRANT EXECUTE ON FUNCTION public.admin_intake_actor(uuid), public.admin_intake_source(uuid),
      public.admin_intake_target(uuid,text,text) TO gain_saas_admin;
    GRANT SELECT, UPDATE(stage,kind,version,handler_id,handler_revision,evidence,reason,subject_key,target_workspace_id,target_revision,updated_at)
      ON public.admin_application_review TO gain_saas_admin;
    GRANT SELECT, INSERT ON public.admin_application_audit TO gain_saas_admin`);
  await owner.query(migration('20261228190000_admin_platform_role'));
  await owner.query(migration('20261228190100_validate_admin_platform_role'));
  await owner.query(`GRANT EXECUTE ON FUNCTION public.admin_platform_actor(uuid) TO gain_saas_admin`);

  const wsA = randomUUID();
  const wsB = randomUUID();
  for (const [id, name] of [[wsA, 'Alpha Health Corp'], [wsB, 'Beta Health Corp']]) {
    await db.scoped(id, async () => {
      await db.query(
        `INSERT INTO public.workspace(id, name, onboarding_company_id, onboarding_completed_at, updated_at)
         VALUES ($1, $2, gen_random_uuid(), now(), now())`,
        [id, name],
      );
    });
  }

  // Real RS256 keypair for EngineTokenSigner -> loopback mock engine verification.
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  let engineHits = 0;
  let lastEngineMode = 'normal';
  let customEngineHttp = null;
  let customSnapshotTransform = null;
  let onEngineRefreshHook = null;
  let engineJwks = null;
  let sweepCount = 0;
  const cachedByScope = new Map();
  const inflightByScope = new Map();

  const mockEngine = createServer(async (req, res) => {
    engineHits++;
    const auth = req.headers.authorization ?? '';
    assert.ok(auth.startsWith('Bearer '), 'engine call must carry Bearer JWT');
    const { payload } = await jwtVerify(auth.slice(7), engineJwks, {
      issuer: 'gain-saas-test',
      audience: 'gain-engine-test',
    });
    assert.deepEqual(payload.roles, ['saas-ops']);
    assert.equal(payload.workspace, OPS_ENGINE_WORKSPACE);

    const parsed = new URL(req.url, 'http://127.0.0.1');
    const wsQuery = parsed.searchParams.get('workspaceId');
    const isRefresh = req.method === 'POST' && parsed.pathname === '/api/v1/ops/provider-health/refresh';
    const isRead = req.method === 'GET' && parsed.pathname === '/api/v1/ops/provider-health';
    assert.ok(isRefresh || isRead, `unexpected mock engine route: ${req.method} ${req.url}`);

    if (isRefresh && onEngineRefreshHook) {
      await onEngineRefreshHook({ wsQuery, subject: payload.sub });
    }

    if (lastEngineMode === 'headers_timeout') {
      await new Promise(resolve => setTimeout(resolve, 1_850));
      if (!res.destroyed) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: makeSnapshot({ workspaceId: wsQuery }) }));
      }
      return;
    }
    if (lastEngineMode === 'body_timeout') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":');
      await new Promise(resolve => setTimeout(resolve, 1_850));
      if (!res.destroyed) res.end();
      return;
    }
    if (lastEngineMode === 'truncated_json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":{"checkedAt":"2026-12-28T00:00:00Z"');
      return;
    }
    if (lastEngineMode === 'http_502') {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'ENGINE_SWEEP_FAILED', message: 'upstream failed' } }));
      return;
    }
    if (lastEngineMode === 'custom_http' && customEngineHttp) {
      res.writeHead(customEngineHttp.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: customEngineHttp.code, message: 'explicit engine error' } }));
      return;
    }
    if (lastEngineMode === 'custom_snapshot' && customSnapshotTransform) {
      const snap = makeSnapshot({ workspaceId: wsQuery, fromCache: isRead });
      customSnapshotTransform(snap);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: snap }));
      return;
    }
    if (lastEngineMode === 'coalesce_and_cold_cache') {
      const scopeKey = wsQuery ?? 'platform';
      if (isRead && cachedByScope.has(scopeKey)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { ...cachedByScope.get(scopeKey), fromCache: true } }));
        return;
      }
      let inflight = inflightByScope.get(scopeKey);
      if (!inflight) {
        inflight = (async () => {
          sweepCount++;
          await new Promise(resolve => setTimeout(resolve, 120));
          const fresh = makeSnapshot({ workspaceId: wsQuery, fromCache: false });
          cachedByScope.set(scopeKey, fresh);
          return fresh;
        })();
        inflightByScope.set(scopeKey, inflight);
        inflight.finally(() => inflightByScope.delete(scopeKey));
      }
      const data = await inflight;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data }));
      return;
    }
    if (lastEngineMode === 'wrong_workspace') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: makeSnapshot({ workspaceId: wsB }) }));
      return;
    }
    if (lastEngineMode === 'probe_timeout') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: makeSnapshot({ workspaceId: wsQuery, probeTimeout: true }) }));
      return;
    }
    if (lastEngineMode === 'leaks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: makeSnapshot({ workspaceId: wsQuery, injectLeaks: true, fromCache: true }) }));
      return;
    }
    if (lastEngineMode === 'slow_for_outer_timeout') {
      await new Promise(resolve => setTimeout(resolve, 420));
      if (!res.destroyed) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: makeSnapshot({ workspaceId: wsQuery }) }));
      }
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: makeSnapshot({ workspaceId: wsQuery, fromCache: isRead }) }));
  });

  await new Promise(resolve => mockEngine.listen(0, '127.0.0.1', resolve));
  const engineOrigin = `http://127.0.0.1:${mockEngine.address().port}`;

  const signingKey = randomBytes(32);
  const factorKey = randomBytes(32);
  const bridgeSecret = randomBytes(32);
  const bridgeSecretB64 = bridgeSecret.toString('base64url');
  const mockAppConfig = {
    NODE_ENV: 'test',
    ENGINE_ORIGIN: engineOrigin,
    ENGINE_JWT_PRIVATE_KEY: privatePem,
    ENGINE_JWT_KEY_ID: 'test-kid-03',
    ENGINE_JWT_ISSUER: 'gain-saas-test',
    ENGINE_JWT_AUDIENCE: 'gain-engine-test',
    ADMIN_INTERNAL_BRIDGE_SECRET: bridgeSecretB64,
  };
  const signer = new EngineTokenSigner(mockAppConfig);
  await signer.init();
  engineJwks = createLocalJWKSet(await signer.publicJwks());

  let bridgeHits = 0;
  const bridgeTimeouts = { readMs: 1_500, refreshMs: 1_500 };
  class BridgeHealthModule {}
  Module({
    controllers: [AdminBridgeProviderHealthController],
    providers: [
      { provide: APP_CONFIG, useValue: mockAppConfig },
      { provide: PrismaService, useValue: app },
      { provide: EngineTokenSigner, useValue: signer },
      OpsEngineClient,
      { provide: ADMIN_BRIDGE_PROVIDER_HEALTH_TIMEOUTS, useValue: bridgeTimeouts },
      AdminBridgeProviderHealthService,
      AdminBridgeGuard,
    ],
  })(BridgeHealthModule);

  const nestApp = await NestFactory.create(BridgeHealthModule, { logger: false, bodyParser: false });
  nestApp.useGlobalFilters(new GlobalHttpExceptionFilter());
  const expressApp = nestApp.getHttpAdapter().getInstance();
  expressApp.use((_req, _res, next) => {
    bridgeHits++;
    next();
  });
  expressApp.use(express.json({ limit: '64kb' }));
  await nestApp.listen(0, '127.0.0.1');
  const bridgeOrigin = `http://127.0.0.1:${nestApp.getHttpServer().address().port}`;

  try {
    const config = {
      origin: 'http://127.0.0.1:18449',
      databaseUrl: 'unused',
      signingKey,
      factorKey,
      intakeKeys: parsePiiKeyring(undefined, randomBytes(32).toString('base64url')),
      enterpriseExecution: false,
      internalBridge: { origin: bridgeOrigin, secret: bridgeSecret },
    };
    admin.config.internalBridge = config.internalBridge;
    await admin.verify();

    const access = new AdminAccessService(config);
    const sessions = new AdminSessionService(config, admin, access);
    await sessions.onModuleInit();
    const bridgeClient = new AdminBridgeClient(config);
    const health = new AdminProviderHealthService(admin, access, bridgeClient, { readMs: 2_500, refreshMs: 2_500 });

    const platSuper = await enrollOperator(db, config, { email: 'plat-super-ph@example.invalid', password: 'Password!123', platformRole: 'super_admin' });
    const platSupport = await enrollOperator(db, config, { email: 'plat-support-ph@example.invalid', password: 'Password!123', platformRole: 'ops_support' });
    const wsOpsA = await enrollOperator(db, config, { email: 'ws-ops-a@example.invalid', password: 'Password!123', grants: [{ workspaceId: wsA, role: 'operator' }] });
    const financeA = await enrollOperator(db, config, { email: 'finance-a@example.invalid', password: 'Password!123', grants: [{ workspaceId: wsA, role: 'finance' }] });
    const intakeOnly = await enrollOperator(db, config, { email: 'intake-only-ph@example.invalid', password: 'Password!123', intakeRole: 'handler' });

    const loginAs = async (op) => {
      const res = await sessions.login({ email: op.email, password: op.password, code: op.code() }, '127.0.0.1');
      const claims = await sessions.claims(res.token);
      assert.ok(claims);
      return { claims, identity: res.data };
    };
    const platSuperSess = await loginAs(platSuper);
    const platSupportSess = await loginAs(platSupport);
    const wsOpsASess = await loginAs(wsOpsA);
    const financeASess = await loginAs(financeA);
    const intakeOnlySess = await loginAs(intakeOnly);
    assert.equal(intakeOnlySess.identity.intakeRole, 'handler');
    assert.equal(intakeOnlySess.identity.platformRole, undefined);

    // 1. Unauthorized roles MUST fail with 403 and ZERO bridge / engine calls.
    const hitsBeforeAuth = { bridgeHits, engineHits };
    await assert.rejects(health.getSnapshot(financeASess.claims, {}), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(health.refreshSnapshot(financeASess.claims, {}, {}), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(health.getSnapshot(financeASess.claims, { workspaceId: wsA }), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(health.refreshSnapshot(financeASess.claims, { workspaceId: wsA }, {}), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(health.getSnapshot(intakeOnlySess.claims, {}), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(health.getSnapshot(intakeOnlySess.claims, { workspaceId: wsA }), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(health.getSnapshot(wsOpsASess.claims, {}), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(health.refreshSnapshot(wsOpsASess.claims, {}, {}), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(health.getSnapshot(wsOpsASess.claims, { workspaceId: wsB }), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(health.refreshSnapshot(wsOpsASess.claims, { workspaceId: wsB }, {}), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(health.getSnapshot(platSupportSess.claims, { workspaceId: wsA }), httpError(403, 'ADMIN_ACCESS_DENIED'));
    assert.equal(bridgeHits, hitsBeforeAuth.bridgeHits);
    assert.equal(engineHits, hitsBeforeAuth.engineHits);

    // 2. Strict query & body validation (0 bridge / engine calls).
    for (const badQuery of [
      { workspaceId: '' },
      { workspaceId: '   ' },
      { workspaceId: [wsA, wsB] },
      { workspaceId: 'not-a-uuid' },
      { workspaceId: '00000000-0000-0000-0000-000000000000' },
      { workspaceId: OPS_ENGINE_WORKSPACE },
    ]) {
      await assert.rejects(health.getSnapshot(platSuperSess.claims, badQuery), httpError(400, 'VALIDATION_FAILED'));
      await assert.rejects(health.refreshSnapshot(platSuperSess.claims, badQuery, {}), httpError(400, 'VALIDATION_FAILED'));
    }
    await assert.rejects(
      health.refreshSnapshot(wsOpsASess.claims, { workspaceId: wsA }, { workspaceId: wsA }),
      httpError(400, 'VALIDATION_FAILED'),
    );
    await assert.rejects(
      health.refreshSnapshot(platSuperSess.claims, {}, { workspaceId: wsA }),
      httpError(400, 'VALIDATION_FAILED'),
    );
    assert.equal(bridgeHits, hitsBeforeAuth.bridgeHits);
    assert.equal(engineHits, hitsBeforeAuth.engineHits);

    // 3. Direct bridge tamper checks (wrong action, replayed jti, sentinel workspaceId).
    const badAction = await signBridgeToken({
      secret: bridgeSecret,
      actorId: platSuper.opsUserId,
      action: 'cooperation.list',
      method: 'GET',
      path: '/api/internal/admin-bridge/ops/provider-health',
    });
    const badActionRes = await fetch(`${bridgeOrigin}/api/internal/admin-bridge/ops/provider-health`, {
      headers: { [ADMIN_BRIDGE_HEADER]: badAction.token },
    });
    assert.equal(badActionRes.status, 401);

    const sentinelToken = await signBridgeToken({
      secret: bridgeSecret,
      actorId: platSuper.opsUserId,
      action: 'provider_health.read',
      method: 'GET',
      path: `/api/internal/admin-bridge/ops/provider-health?workspaceId=${OPS_ENGINE_WORKSPACE}`,
    });
    const sentinelRes = await fetch(
      `${bridgeOrigin}/api/internal/admin-bridge/ops/provider-health?workspaceId=${OPS_ENGINE_WORKSPACE}`,
      { headers: { [ADMIN_BRIDGE_HEADER]: sentinelToken.token } },
    );
    assert.equal(sentinelRes.status, 400);
    // Replaying the same jti must be rejected with 401.
    const replayRes = await fetch(
      `${bridgeOrigin}/api/internal/admin-bridge/ops/provider-health?workspaceId=${OPS_ENGINE_WORKSPACE}`,
      { headers: { [ADMIN_BRIDGE_HEADER]: sentinelToken.token } },
    );
    assert.equal(replayRes.status, 401);
    assert.equal(engineHits, hitsBeforeAuth.engineHits);

    // 4. Platform global read with secret redaction, unknown-field stripping & real-zero preservation.
    lastEngineMode = 'leaks';
    const leakedRes = await health.getSnapshot(platSupportSess.claims, {});
    assert.equal(leakedRes.data.telemetryScope, 'platform_circuit_only');
    assert.equal(leakedRes.data.workspaceId, null);
    assert.equal(leakedRes.data.fromCache, true);
    const mv = leakedRes.data.providers.find(p => p.key === 'millionverifier');
    assert.equal(mv.remainingCredits, 0);
    assert.equal(mv.probeLatencyMs, 0);
    assert.equal(mv.estimatedRemainingValueCny, 0);
    assert.equal(mv.estimatedRemainingCalls, null);
    assert.equal(mv.circuitOpenedAt, null);
    const serialized = JSON.stringify(leakedRes);
    const rawSnapshot = makeSnapshot({ workspaceId: null, fromCache: true, injectLeaks: true });
    const rawLeakedInput = JSON.stringify(rawSnapshot);
    const leakValues = [
      'superpass',
      'mv_secret_987654321',
      'tok_hidden',
      'topSecretToken999',
      'hdrBearerSecret777',
      's9k2',
      'dXNlcjpwYXNzOTk=',
      ['sk', 'live', 'secret999999'].join('-'),
      'sigpart1234567890',
      'contact@private.invalid',
      'user@hidden.invalid',
      ['demo', '_val_123'].join(''),
      ['json', '_val_', 'alpha99'].join(''),
      ['json', '_tok_', 'beta88'].join(''),
      ['hdr', '_key_', 'gamma77'].join(''),
      ['inner', "'", 'quote_val99'].join(''),
      'quote_val88',
      '918273645',
      '827364519',
      ['single', '_quoted_delta66'].join(''),
      ['sk', 'leak', '8888888888'].join('-'),
      'do-not-expose',
      'should-be-stripped',
      'sanctions-secret',
      'rawApiKey',
      'debugHeaders',
      'internalToken',
    ];
    assert.ok(rawSnapshot.summary.zhHeadline.includes(['esc', '\\"', 'quote_val88'].join('')));
    for (const forbidden of leakValues) {
      assert.ok(rawLeakedInput.includes(forbidden), `test input must actually include: ${forbidden}`);
      assert.ok(!serialized.includes(forbidden), `response leaked forbidden string: ${forbidden}`);
    }
    assert.ok(!serialized.includes('[REDACTED]]'), 'double DTO projection must keep redaction markers idempotent');

    // 5. Scope mismatch & truncated JSON rejected with 502.
    lastEngineMode = 'wrong_workspace';
    await assert.rejects(
      health.getSnapshot(wsOpsASess.claims, { workspaceId: wsA }),
      httpError(502, 'PROVIDER_HEALTH_INVALID_SNAPSHOT'),
    );
    lastEngineMode = 'truncated_json';
    await assert.rejects(
      health.getSnapshot(platSuperSess.claims, {}),
      httpError(502, 'PROVIDER_HEALTH_INVALID_SNAPSHOT'),
    );

    // 6. Two-phase persistent refresh audit: requested row MUST exist BEFORE engine finishes.
    lastEngineMode = 'normal';
    let requestedRowSeenDuringEngineCall = false;
    onEngineRefreshHook = async ({ wsQuery }) => {
      assert.equal(wsQuery, wsA);
      const rows = await db.query(
        `SELECT id, action, target, workspace_id, detail
         FROM public.audit_log
         WHERE action = 'admin.provider_health.refresh.requested' AND workspace_id = $1::uuid
         ORDER BY at DESC LIMIT 1`,
        [wsA],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0].target, wsA);
      requestedRowSeenDuringEngineCall = true;
    };
    const wsRefresh = await health.refreshSnapshot(wsOpsASess.claims, { workspaceId: wsA }, {});
    onEngineRefreshHook = null;
    assert.equal(requestedRowSeenDuringEngineCall, true);
    assert.equal(wsRefresh.data.telemetryScope, 'workspace');
    assert.equal(wsRefresh.data.workspaceId, wsA);
    assert.ok(wsRefresh.requestId);
    const wsAudits = await db.query(
      `SELECT id, action, actor_id, workspace_id, target, detail
       FROM public.audit_log
       WHERE detail->>'requestId' = $1
       ORDER BY at ASC, action DESC`,
      [wsRefresh.requestId],
    );
    assert.equal(wsAudits.length, 2);
    const reqAudit = wsAudits.find(r => r.action === 'admin.provider_health.refresh.requested');
    const doneAudit = wsAudits.find(r => r.action === 'admin.provider_health.refresh.completed');
    assert.equal(reqAudit.id, wsRefresh.requestId);
    assert.equal(reqAudit.actor_id, wsOpsA.opsUserId);
    assert.equal(doneAudit.detail.outcome, 'SUCCEEDED');
    assert.equal(doneAudit.detail.overallSeverity, 'green');

    // 7. Single-provider probe timeout still succeeds as full snapshot (redCount=1, outcome=SUCCEEDED).
    lastEngineMode = 'probe_timeout';
    const probeRes = await health.refreshSnapshot(platSuperSess.claims, {}, {});
    assert.equal(probeRes.data.summary.overallSeverity, 'red');
    assert.equal(probeRes.data.summary.redCount, 1);
    const prospeo = probeRes.data.providers.find(p => p.key === 'prospeo');
    assert.equal(prospeo.probeStatus, 'error');
    const [probeDone] = await db.query(
      `SELECT detail FROM public.audit_log
       WHERE action = 'admin.provider_health.refresh.completed' AND detail->>'requestId' = $1`,
      [probeRes.requestId],
    );
    assert.equal(probeDone.detail.outcome, 'SUCCEEDED');
    assert.equal(probeDone.detail.redCount, 1);

    // 8. Explicit engine HTTP 502 error -> FAILED completion audit linked by requestId, closed upstream code.
    lastEngineMode = 'http_502';
    let failedRequestId = null;
    await assert.rejects(
      health.refreshSnapshot(platSuperSess.claims, {}, {}),
      err => {
        assert.equal(err?.getStatus?.(), 502);
        const resp = err.getResponse();
        assert.equal(resp?.code, 'ENGINE_UPSTREAM_ERROR');
        failedRequestId = resp?.requestId;
        return Boolean(failedRequestId);
      },
    );
    const [failedDone] = await db.query(
      `SELECT detail FROM public.audit_log
       WHERE action = 'admin.provider_health.refresh.completed' AND detail->>'requestId' = $1`,
      [failedRequestId],
    );
    assert.equal(failedDone.detail.outcome, 'FAILED');
    assert.equal(failedDone.detail.engineStatus, 502);
    assert.equal(failedDone.detail.errorCode, 'ENGINE_UPSTREAM_ERROR');

    // 9. Engine headers timeout & HTTP 200 body timeout -> 504 + requestId + UNKNOWN completion audit.
    const shortHealth = new AdminProviderHealthService(admin, access, bridgeClient, { readMs: 3_000, refreshMs: 3_000 });
    for (const [mode, expectedPhase] of [['headers_timeout', 'headers'], ['body_timeout', 'body']]) {
      lastEngineMode = mode;
      let timeoutReqId = null;
      await assert.rejects(
        shortHealth.refreshSnapshot(platSuperSess.claims, {}, {}),
        err => {
          assert.equal(err?.getStatus?.(), 504);
          const resp = err.getResponse();
          assert.equal(resp?.code, 'PROVIDER_HEALTH_REFRESH_TIMEOUT');
          timeoutReqId = resp?.requestId;
          return Boolean(timeoutReqId);
        },
      );
      const rows = await db.query(
        `SELECT id, action, detail FROM public.audit_log WHERE detail->>'requestId' = $1`,
        [timeoutReqId],
      );
      assert.equal(rows.length, 2);
      const done = rows.find(r => r.action === 'admin.provider_health.refresh.completed');
      assert.equal(done.detail.outcome, 'UNKNOWN');
      assert.equal(done.detail.phase, expectedPhase);
    }

    // 10. Outer bridge timeout (1000ms) before inner engine (1250ms < 1500ms bridge budget) -> 504 ADMIN_BRIDGE_TIMEOUT with exact jti requestId!
    const outerTimeoutHealth = new AdminProviderHealthService(admin, access, bridgeClient, { readMs: 1_000, refreshMs: 1_000 });
    const origHandler = onEngineRefreshHook;
    onEngineRefreshHook = async () => {
      await new Promise(resolve => setTimeout(resolve, 1_250));
    };
    lastEngineMode = 'normal';
    let outerReqId = null;
    await assert.rejects(
      outerTimeoutHealth.refreshSnapshot(platSuperSess.claims, {}, {}),
      err => {
        assert.equal(err?.getStatus?.(), 504);
        const resp = err.getResponse();
        assert.equal(resp?.code, 'ADMIN_BRIDGE_TIMEOUT');
        outerReqId = resp?.requestId;
        return Boolean(outerReqId);
      },
    );
    onEngineRefreshHook = origHandler;
    // Wait briefly for in-flight bridge handler to finish writing completion audit.
    await new Promise(resolve => setTimeout(resolve, 500));
    const outerRows = await db.query(
      `SELECT id, action, detail FROM public.audit_log WHERE detail->>'requestId' = $1`,
      [outerReqId],
    );
    assert.equal(outerRows.length, 2);
    assert.equal(outerRows.find(r => r.action === 'admin.provider_health.refresh.requested')?.id, outerReqId);
    assert.equal(outerRows.find(r => r.action === 'admin.provider_health.refresh.completed')?.detail?.outcome, 'SUCCEEDED');

    // 11. Audit-write failure before engine call -> 503 PROVIDER_HEALTH_AUDIT_UNAVAILABLE and ZERO engine calls!
    const engineHitsBeforeAuditFail = engineHits;
    await owner.query(`
      CREATE OR REPLACE FUNCTION public._test_fail_ph_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'admin.provider_health.refresh.requested' THEN
          RAISE EXCEPTION 'simulated audit failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER _test_fail_ph_audit_trg BEFORE INSERT ON public.audit_log
      FOR EACH ROW EXECUTE FUNCTION public._test_fail_ph_audit();
    `);
    try {
      await assert.rejects(
        health.refreshSnapshot(platSuperSess.claims, {}, {}),
        httpError(503, 'PROVIDER_HEALTH_AUDIT_UNAVAILABLE'),
      );
      assert.equal(engineHits, engineHitsBeforeAuditFail, 'engine must NOT be called when request audit fails');
    } finally {
      await owner.query(`
        DROP TRIGGER IF EXISTS _test_fail_ph_audit_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_ph_audit();
      `);
    }

    // 11b. Completion audit write failure (P1-01) -> MUST NOT return 200; returns 503 PROVIDER_HEALTH_AUDIT_INCOMPLETE
    // with requestId, ZERO automatic retry, and resolveRefreshAuditState returns PENDING before deadline & UNKNOWN after!
    lastEngineMode = 'normal';
    const engineHitsBeforeCompFail = engineHits;
    await owner.query(`
      CREATE OR REPLACE FUNCTION public._test_fail_ph_comp_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'admin.provider_health.refresh.completed' THEN
          RAISE EXCEPTION 'simulated completion audit failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER _test_fail_ph_comp_audit_trg BEFORE INSERT ON public.audit_log
      FOR EACH ROW EXECUTE FUNCTION public._test_fail_ph_comp_audit();
    `);
    let incompleteReqId = null;
    try {
      await assert.rejects(
        health.refreshSnapshot(platSuperSess.claims, {}, {}),
        err => {
          assert.equal(err?.getStatus?.(), 503);
          const resp = err.getResponse();
          assert.equal(resp?.code, 'PROVIDER_HEALTH_AUDIT_INCOMPLETE');
          incompleteReqId = resp?.requestId;
          return Boolean(incompleteReqId);
        },
      );
      assert.equal(engineHits, engineHitsBeforeCompFail + 1, 'must call engine once with zero automatic retries');
    } finally {
      await owner.query(`
        DROP TRIGGER IF EXISTS _test_fail_ph_comp_audit_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_ph_comp_audit();
      `);
    }
    const incompleteRows = await db.query(
      `SELECT id, action, detail FROM public.audit_log WHERE detail->>'requestId' = $1`,
      [incompleteReqId],
    );
    assert.equal(incompleteRows.length, 1);
    assert.equal(incompleteRows[0].action, 'admin.provider_health.refresh.requested');
    const deadlineMs = Date.parse(incompleteRows[0].detail.deadlineAt);
    assert.equal(resolveRefreshAuditState(incompleteRows[0], null, deadlineMs - 10), 'PENDING');
    assert.equal(resolveRefreshAuditState(incompleteRows[0], null, deadlineMs + 10), 'UNKNOWN');

    // Also verify completion audit failure on an engine error branch surfaces 503 PROVIDER_HEALTH_AUDIT_INCOMPLETE.
    lastEngineMode = 'http_502';
    await owner.query(`
      CREATE OR REPLACE FUNCTION public._test_fail_ph_comp_audit2() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'admin.provider_health.refresh.completed' THEN
          RAISE EXCEPTION 'simulated completion audit failure on error branch';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER _test_fail_ph_comp_audit2_trg BEFORE INSERT ON public.audit_log
      FOR EACH ROW EXECUTE FUNCTION public._test_fail_ph_comp_audit2();
    `);
    try {
      await assert.rejects(
        health.refreshSnapshot(platSuperSess.claims, {}, {}),
        err => err?.getStatus?.() === 503 && err?.getResponse?.()?.code === 'PROVIDER_HEALTH_AUDIT_INCOMPLETE' && Boolean(err?.getResponse?.()?.requestId),
      );
    } finally {
      await owner.query(`
        DROP TRIGGER IF EXISTS _test_fail_ph_comp_audit2_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_ph_comp_audit2();
      `);
    }

    // Real business read path consumes resolveRefreshAuditState(): when latest requested row has no
    // completed row and its deadlineAt has elapsed, GET /ops/provider-health surfaces outcome=UNKNOWN!
    lastEngineMode = 'normal';
    const pastDeadline = new Date(Date.now() - 60_000).toISOString();
    await owner.query(
      `UPDATE public.audit_log SET detail = jsonb_set(detail, '{deadlineAt}', to_jsonb($1::text))
       WHERE action = 'admin.provider_health.refresh.requested' AND target = 'platform'`,
      [pastDeadline],
    );
    const afterIncompleteRead = await health.getSnapshot(platSuperSess.claims, {});
    assert.ok(afterIncompleteRead.lastRefreshAudit);
    assert.equal(afterIncompleteRead.lastRefreshAudit.outcome, 'UNKNOWN');
    assert.equal(afterIncompleteRead.lastRefreshAudit.completedAt, null);

    // 11c. Explicit engine HTTP errors MUST preserve requestId (for BOTH GET and POST), record FAILED audit
    // on POST, and use strict closed-alphabet classification (ENGINE_UPSTREAM_FORBIDDEN on 401/403,
    // ENGINE_UPSTREAM_GATEWAY_TIMEOUT on 504, ENGINE_UPSTREAM_ERROR on all other non-2xx) so NO local
    // admin/bridge/recovery/domain error code can ever be spoofed into HTTP responses or completion audit.
    lastEngineMode = 'custom_http';
    for (const [status, code] of [[401, 'ENGINE_TOKEN_REJECTED'], [403, 'SUPPORT_OWNER_REQUIRED']]) {
      customEngineHttp = { status, code };
      await assert.rejects(
        health.getSnapshot(platSupportSess.claims, {}),
        err => {
          assert.equal(err?.getStatus?.(), 502);
          const resp = err.getResponse();
          assert.equal(resp?.code, 'ENGINE_UPSTREAM_FORBIDDEN');
          return Boolean(resp?.requestId);
        },
      );
    }
    for (const [status, code, expectedStatus, expectedCode, expectedAuditCode] of [
      [500, 'ENGINE_INTERNAL', 500, 'ADMIN_BRIDGE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [429, 'ENGINE_RATE_LIMITED', 429, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [422, 'ENGINE_UNPROCESSABLE', 422, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [401, 'ENGINE_TOKEN_REJECTED', 502, 'ENGINE_UPSTREAM_FORBIDDEN', 'ENGINE_UPSTREAM_FORBIDDEN'],
      [403, 'SUPPORT_OWNER_REQUIRED', 502, 'ENGINE_UPSTREAM_FORBIDDEN', 'ENGINE_UPSTREAM_FORBIDDEN'],
      [503, 'ENGINE_DOWN', 503, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [503, 'RECOVERY_HOLD', 503, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [503, 'ADMIN_BRIDGE_TIMEOUT', 503, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [503, 'ADMIN_BRIDGE_BUSY', 503, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [503, 'ADMIN_BRIDGE_UPSTREAM_ERROR', 503, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [503, 'ADMIN_NOT_ENABLED', 503, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [503, 'ENGINE_UPSTREAM_FORBIDDEN', 503, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [503, 'DOCUMENT_RECEIPT_UNKNOWN', 503, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [409, 'RECEIPT_MISMATCH', 409, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [400, 'INVALID_CONTENT', 400, 'ENGINE_UPSTREAM_ERROR', 'ENGINE_UPSTREAM_ERROR'],
      [504, 'UPSTREAM_GATEWAY_TIMEOUT', 504, 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT', 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT'],
      [504, 'PROVIDER_HEALTH_REFRESH_TIMEOUT', 504, 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT', 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT'],
      [504, 'PROVIDER_HEALTH_AUDIT_INCOMPLETE', 504, 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT', 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT'],
    ]) {
      customEngineHttp = { status, code };
      let errReqId = null;
      await assert.rejects(
        health.refreshSnapshot(platSuperSess.claims, {}, {}),
        err => {
          assert.equal(err?.getStatus?.(), expectedStatus);
          const resp = err.getResponse();
          assert.equal(resp?.code, expectedCode);
          errReqId = resp?.requestId;
          return Boolean(errReqId);
        },
      );
      const rows = await db.query(
        `SELECT action, detail FROM public.audit_log WHERE detail->>'requestId' = $1`,
        [errReqId],
      );
      assert.equal(rows.length, 2);
      const done = rows.find(r => r.action === 'admin.provider_health.refresh.completed');
      assert.equal(done.detail.outcome, 'FAILED');
      assert.equal(done.detail.engineStatus, status);
      assert.equal(done.detail.errorCode, expectedAuditCode);
    }
    // Verify closed-alphabet isolation across every admin/bridge/recovery/domain error code class on GET 503 & POST 504.
    assert.equal(classifyUpstreamEngineErrorCode(401), 'ENGINE_UPSTREAM_FORBIDDEN');
    assert.equal(classifyUpstreamEngineErrorCode(403), 'ENGINE_UPSTREAM_FORBIDDEN');
    assert.equal(classifyUpstreamEngineErrorCode(504), 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT');
    assert.equal(classifyUpstreamEngineErrorCode(503), 'ENGINE_UPSTREAM_ERROR');
    for (const spoofedCode of [
      'RECOVERY_HOLD',
      'RECOVERY_UNVERIFIED',
      'ADMIN_ACCESS_DENIED',
      'ADMIN_SESSION_INVALID',
      'ADMIN_NOT_ENABLED',
      'ADMIN_BRIDGE_BUSY',
      'ADMIN_BRIDGE_TIMEOUT',
      'PROVIDER_HEALTH_AUDIT_INCOMPLETE',
      'ENGINE_UPSTREAM_FORBIDDEN',
      'ENGINE_INVALID_ACK',
      'ACQUISITION_REFERENCE_INVALID',
      'ENTERPRISE_EXECUTION_CONFLICT',
      'ENTERPRISE_REVIEW_CONFLICT',
      'ENTERPRISE_ALREADY_VERIFIED',
      'INVALID_APPLICATION_INPUT',
      'APPLICATION_NOT_FOUND',
      'INVALID_CONTENT',
      'RECEIPT_MISMATCH',
      'DOCUMENT_RECEIPT_UNKNOWN',
      'INVALID_SEARCH_INPUT',
      'INVALID_SUPPORT_INPUT',
      'SUPPORT_REFERENCE_NOT_FOUND',
      'SUPPORT_CASE_CHANGED',
      'SUPPORT_OWNER_UNAVAILABLE',
      'REVIEW_TIME_REQUIRED',
      'NO_FOLLOWUP_NEEDED',
      'REJECTION_KNOWN',
      'SUPPORT_OWNER_REQUIRED',
      'FUTURE_UNKNOWN_LOCAL_CODE',
    ]) {
      customEngineHttp = { status: 503, code: spoofedCode };
      await assert.rejects(
        health.getSnapshot(platSupportSess.claims, {}),
        err => err?.getStatus?.() === 503 && err?.getResponse?.()?.code === 'ENGINE_UPSTREAM_ERROR' && Boolean(err?.getResponse?.()?.requestId),
      );
      customEngineHttp = { status: 504, code: spoofedCode };
      let spoofReqId = null;
      await assert.rejects(
        health.refreshSnapshot(platSuperSess.claims, {}, {}),
        err => {
          spoofReqId = err?.getResponse?.()?.requestId;
          return err?.getStatus?.() === 504 && err?.getResponse?.()?.code === 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT' && Boolean(spoofReqId);
        },
      );
      const [doneRow] = await db.query(
        `SELECT detail FROM public.audit_log WHERE action = 'admin.provider_health.refresh.completed' AND detail->>'requestId' = $1`,
        [spoofReqId],
      );
      assert.equal(doneRow.detail.errorCode, 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT');
    }
    customEngineHttp = null;

    // 11d. Incomplete / invalid calendar date / invalid identifier / contradictory summary snapshots rejected with 502 + FAILED (P1-02 & P2-01).
    lastEngineMode = 'custom_snapshot';
    const invalidTransforms = [
      (s) => { delete s.providers[0].remainingCredits; },
      (s) => { delete s.workspaceId; },
      (s) => { s.checkedAt = '0'; },
      (s) => { s.checkedAt = '2026-02-29T12:00:00.000Z'; },
      (s) => { s.providers[0].checkedAt = '2026-04-31T12:00:00Z'; },
      (s) => { s.providers = []; }, // summary still declares totalProviders: 2
      (s) => { s.summary.overallSeverity = 'red'; }, // contradicts all-green providers
      (s) => { s.providers[0].key = 'bad key=leak'; },
      (s) => { s.providers[0].failoverHint.fallbackProviderKey = 'bad/key'; },
      (s) => { s.sanctions[0].key = 'bad key'; },
    ];
    for (const transform of invalidTransforms) {
      customSnapshotTransform = transform;
      let badSnapReqId = null;
      await assert.rejects(
        health.refreshSnapshot(platSuperSess.claims, {}, {}),
        err => {
          assert.equal(err?.getStatus?.(), 502);
          const resp = err.getResponse();
          assert.equal(resp?.code, 'PROVIDER_HEALTH_INVALID_SNAPSHOT');
          badSnapReqId = resp?.requestId;
          return Boolean(badSnapReqId);
        },
      );
      const [badDone] = await db.query(
        `SELECT detail FROM public.audit_log WHERE action = 'admin.provider_health.refresh.completed' AND detail->>'requestId' = $1`,
        [badSnapReqId],
      );
      assert.equal(badDone.detail.outcome, 'FAILED');
    }
    customSnapshotTransform = null;

    // 11e. Cold-cache GET triggers sweep (fromCache=false) followed by warm cache hit (fromCache=true),
    // and concurrent same-scope refreshes coalesce downstream sweep while auditing both requests distinctly.
    lastEngineMode = 'coalesce_and_cold_cache';
    sweepCount = 0;
    cachedByScope.clear();
    const coldGet = await health.getSnapshot(platSuperSess.claims, {});
    assert.equal(coldGet.data.fromCache, false);
    assert.equal(sweepCount, 1);
    const warmGet = await health.getSnapshot(platSuperSess.claims, {});
    assert.equal(warmGet.data.fromCache, true);
    assert.equal(sweepCount, 1);
    const [co1, co2] = await Promise.all([
      health.refreshSnapshot(platSuperSess.claims, {}, {}),
      health.refreshSnapshot(platSupportSess.claims, {}, {}),
    ]);
    assert.equal(sweepCount, 2, 'concurrent same-scope refreshes coalesce to one downstream sweep');
    assert.notEqual(co1.requestId, co2.requestId);
    assert.equal(co1.data.checkedAt, co2.data.checkedAt);
    lastEngineMode = 'normal';

    // 12. Revoked platform role -> 401 ADMIN_SESSION_INVALID even on invalid query, ZERO bridge/engine calls!
    const hitsBeforeRevoke = { bridgeHits, engineHits };
    await db.query(
      `UPDATE public.admin_identity SET platform_role = NULL, platform_expires_at = NULL WHERE ops_user_id = $1::uuid`,
      [platSupport.opsUserId],
    );
    await assert.rejects(health.getSnapshot(platSupportSess.claims, {}), httpError(401, 'ADMIN_SESSION_INVALID'));
    await assert.rejects(health.getSnapshot(platSupportSess.claims, { workspaceId: 'bad' }), httpError(401, 'ADMIN_SESSION_INVALID'));
    assert.equal(bridgeHits, hitsBeforeRevoke.bridgeHits);
    assert.equal(engineHits, hitsBeforeRevoke.engineHits);
  } finally {
    await nestApp.close();
    await new Promise(resolve => mockEngine.close(resolve));
    await db.close();
  }
});
