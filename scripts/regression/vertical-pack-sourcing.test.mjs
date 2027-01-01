import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';

const serverReq = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const webNextReq = createRequire(new URL('../../apps/web-next/package.json', import.meta.url));

const { BffGuard, BffHandler, registerBffMiddleware } = serverReq('./dist/bff/bff.module.js');
const { BFF_ROUTES } = serverReq('./dist/bff/routes.js');
const { EngineHttp } = serverReq('./dist/bff/engine-http.js');
const { confirmationResponse } = serverReq('./dist/shared/http-error.js');
const { TenantGuard } = serverReq('./dist/tenant/tenant.guard.js');
const { SESSION_COOKIE } = serverReq('./dist/tenant/session.service.js');
const { AdminGuard } = serverReq('./dist/tenant/admin.guard.js');
const {
  assertVerticalPackTenantAccess,
  parseVerticalPackListQuery,
  projectVerticalPackItem,
  projectVerticalPackSnapshot,
  projectVerticalPacksResponse,
  validateQueryPlanVerticalPackBody,
} = serverReq('./dist/bff/vertical-pack-contract.js');

const CLEAN_ENERGY_DIGEST = 'a'.repeat(64);
const THANGKA_DIGEST = '0123456789abcdef'.repeat(4);

const cleanEnergyPack = Object.freeze({
  packKey: 'industry.clean_energy',
  version: '1.2.0',
  digest: CLEAN_ENERGY_DIGEST,
  profileId: 'solar-pv',
  title: '光伏与工商业储能工程包',
  archetypeMode: 'engineering_spec',
});

const thangkaPack = Object.freeze({
  packKey: 'industry.tibetan_thangka',
  version: '1.0.0',
  digest: THANGKA_DIGEST,
  profileId: 'original-artwork',
  title: '西藏唐卡原作与来源核验包',
  archetypeMode: 'cultural_provenance',
});

function compileSetup(filename, resolve) {
  const { compileScript, parse } = webNextReq('vue/compiler-sfc');
  const ts = webNextReq('typescript');
  const source = readFileSync(new URL(`../../apps/web-next/src/views/sourcing/${filename}`, import.meta.url), 'utf8');
  const compiled = compileScript(parse(source, { filename }).descriptor, { id: filename });
  const transpiled = ts.transpileModule(compiled.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  compileFunction(transpiled, ['require', 'exports'], { filename })(resolve, exports);
  return exports.default;
}

function createMockHttpPair({
  method,
  path,
  originalUrl,
  query = '',
  headers = {},
  cookies = {},
  body,
  tenant,
}) {
  const lowerHeaders = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const resHeaders = new Map();
  let statusCode = 200;
  let jsonBody;
  let ended = false;

  const req = {
    method,
    path,
    originalUrl: originalUrl ?? `${path}${query}`,
    headers: lowerHeaders,
    cookies,
    body,
    tenant,
    get(name) {
      return lowerHeaders[name.toLowerCase()];
    },
  };

  const res = {
    get statusCode() {
      return statusCode;
    },
    get headersSent() {
      return ended;
    },
    get writableEnded() {
      return ended;
    },
    destroyed: false,
    setHeader(name, value) {
      resHeaders.set(name.toLowerCase(), String(value));
    },
    getHeader(name) {
      return resHeaders.get(name.toLowerCase());
    },
    cookie() {},
    clearCookie() {},
    once() {},
    status(code) {
      statusCode = code;
      return this;
    },
    type() {
      return this;
    },
    json(payload) {
      jsonBody = payload;
      ended = true;
      return this;
    },
    send(payload) {
      jsonBody = payload;
      ended = true;
      return this;
    },
    end() {
      ended = true;
      return this;
    },
  };

  return {
    req,
    res,
    result: () => ({
      status: statusCode,
      body: jsonBody,
      headers: Object.fromEntries(resHeaders.entries()),
    }),
  };
}

function createBffHarness({ writeAttemptId = false, engineResponder } = {}) {
  const calls = [];
  const audits = [];
  const engine = {
    clientException: EngineHttp.prototype.clientException,
    async call(tenant, method, enginePath, options = {}) {
      calls.push({ tenant, method, enginePath, options });
      if (engineResponder) {
        return engineResponder({ tenant, method, enginePath, options });
      }
      return {
        status: 200,
        body: { data: { items: [cleanEnergyPack, thangkaPack] } },
        contentType: 'application/json',
        headers: {},
      };
    },
  };
  const audit = {
    async record(entry) {
      audits.push(entry);
    },
  };
  const config = {
    ENGINE_DISCOVER_ATTEMPT_ID_ENABLED: writeAttemptId,
    ENGINE_RETRY_ATTEMPT_ID_ENABLED: writeAttemptId,
    ENGINE_MANUFACTURER_NETWORK_ENABLED: false,
  };
  const handler = new BffHandler(engine, audit, { history: async () => [] }, config, {});
  return { handler, calls, audits };
}

test('BFF_ROUTES explicitly registers GET vertical-packs as an authenticated member proxy route', () => {
  const entry = BFF_ROUTES.find(
    (r) => r.method === 'GET' && r.saasPath === 'vertical-packs',
  );
  assert.deepEqual(entry, {
    method: 'GET',
    saasPath: 'vertical-packs',
    enginePath: '/vertical-packs',
    access: 'member',
  });
});

test('single-source vertical-pack validator enforces strict backend-aligned patterns, lowercase hex64 digest, and 2-mode enum', () => {
  assert.deepEqual(projectVerticalPackItem(cleanEnergyPack), cleanEnergyPack);
  assert.deepEqual(projectVerticalPackItem(thangkaPack), thangkaPack);

  const validSnapshot = {
    packKey: cleanEnergyPack.packKey,
    version: cleanEnergyPack.version,
    digest: cleanEnergyPack.digest,
    profileId: cleanEnergyPack.profileId,
  };
  assert.deepEqual(projectVerticalPackSnapshot(validSnapshot), validSnapshot);

  const invalidItems = [
    { ...cleanEnergyPack, packKey: 'market.clean_energy' },
    { ...cleanEnergyPack, packKey: 'industry.clean-energy' },
    { ...cleanEnergyPack, packKey: 'industry' },
    { ...cleanEnergyPack, version: '1.2' },
    { ...cleanEnergyPack, version: '1.2.0-rc.1' },
    { ...cleanEnergyPack, version: `1.${'0'.repeat(58)}.0` },
    { ...cleanEnergyPack, digest: 'A'.repeat(64) },
    { ...cleanEnergyPack, digest: `sha256:${'a'.repeat(64)}` },
    { ...cleanEnergyPack, digest: 'a'.repeat(63) },
    { ...cleanEnergyPack, archetypeMode: 'general_b2b' },
    { ...cleanEnergyPack, title: '   ' },
    { ...cleanEnergyPack, profileId: '   ' },
    { ...cleanEnergyPack, extraField: true },
  ];
  for (const candidate of invalidItems) {
    assert.equal(
      projectVerticalPackItem(candidate),
      undefined,
      `expected rejection for ${JSON.stringify(candidate)}`,
    );
  }

  assert.equal(
    projectVerticalPackSnapshot({
      ...validSnapshot,
      title: cleanEnergyPack.title,
    }),
    undefined,
  );
});

test('BFF GET /api/vertical-packs proxies authorized workspace requests with x-workspace-id and fails closed on malformed envelopes', async () => {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const tenant = { workspaceId, userId, role: 'member', onboardingCompleted: true, onboardingCompanyId: null };

  const { handler, calls } = createBffHarness();
  const ok = createMockHttpPair({
    method: 'GET',
    path: '/api/vertical-packs',
    tenant,
  });
  await handler.handle(ok.req, ok.res);
  const okRes = ok.result();
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers['cache-control'], 'private, no-store');
  assert.deepEqual(okRes.body, { data: { items: [cleanEnergyPack, thangkaPack] } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].enginePath, '/vertical-packs');
  assert.equal(calls[0].options.cache, 'no-store');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers['x-workspace-id'], workspaceId);

  for (const badUpstream of [
    { items: [cleanEnergyPack] },
    { data: { items: [{ ...cleanEnergyPack, digest: 'A'.repeat(64) }] } },
    { data: { items: [cleanEnergyPack, cleanEnergyPack] } },
  ]) {
    const badHarness = createBffHarness({
      engineResponder: async () => ({
        status: 200,
        body: badUpstream,
        contentType: 'application/json',
        headers: {},
      }),
    });
    const pair = createMockHttpPair({ method: 'GET', path: '/api/vertical-packs', tenant });
    await badHarness.handler.handle(pair.req, pair.res);
    assert.equal(pair.result().status, 502);
  }
  for (const response of [
    { status: 200, contentType: 'text/plain', body: Buffer.from('maintenance') },
    { status: 200, contentType: 'application/jsonp', body: okRes.body },
    { status: 204, contentType: 'application/json', body: okRes.body },
    { status: 302, contentType: 'application/json', body: okRes.body },
  ]) {
    const { handler } = createBffHarness({
      engineResponder: async () => ({ ...response, headers: { 'cache-control': 'max-age=180' } }),
    });
    const pair = createMockHttpPair({ method: 'GET', path: '/api/vertical-packs', tenant });
    await handler.handle(pair.req, pair.res);
    assert.equal(pair.result().status, 502);
    assert.equal(pair.result().headers['cache-control'], 'private, no-store');
  }
});

test('anonymous, expired-session, non-member, restricted employee, disabled workspace, and cross-workspace requests return 403 on vertical-packs while preserving 401 on legacy routes', async () => {
  const wsA = randomUUID();
  const wsB = randomUUID();
  const userId = randomUUID();
  const icpId = randomUUID();

  // 1) Real anonymous / expired cookie / revoked membership through registerBffMiddleware + BffGuard + TenantGuard:
  //    GET /api/vertical-packs returns 403 FORBIDDEN, while existing GET /api/companies preserves 401 AUTH_REQUIRED / NOT_A_MEMBER!
  const authSessions = {
    verify: async (tok) => {
      if (tok === 'member-gone-tok') {
        return { userId, workspaceId: wsA, jti: randomUUID(), exp: Math.floor(Date.now() / 1000) + 3600 };
      }
      return null;
    },
    needsRefresh: () => false,
    clearCookieOptions: () => ({}),
  };
  const noMemberPrisma = {
    withWorkspace: async (_ws, fn) => fn({ membership: { findFirst: async () => null } }),
  };
  const anonGuard = new BffGuard(new TenantGuard(authSessions, noMemberPrisma, {}), new AdminGuard());
  const anonHarness = createBffHarness();
  let anonMiddleware;
  registerBffMiddleware({ use(fn) { anonMiddleware = fn; } }, anonHarness.handler, anonGuard);

  for (const cookies of [{}, { [SESSION_COOKIE]: 'expired-tok' }, { [SESSION_COOKIE]: 'member-gone-tok' }]) {
    const vpAnon = createMockHttpPair({ method: 'GET', path: '/api/vertical-packs', cookies });
    await anonMiddleware(vpAnon.req, vpAnon.res, () => {
      throw new Error('BFF route must not fall through');
    });
    assert.equal(vpAnon.result().status, 403);
    assert.equal(vpAnon.result().headers['cache-control'], 'private, no-store');

    const legacyAnon = createMockHttpPair({ method: 'GET', path: '/api/companies', cookies });
    await anonMiddleware(legacyAnon.req, legacyAnon.res, () => {
      throw new Error('BFF route must not fall through');
    });
    assert.equal(legacyAnon.result().status, 401);
  }
  assert.equal(anonHarness.calls.length, 0);

  // 2) Disabled workspace (403), restricted identityOnly employee (403), and employment review hold (403).
  for (const scenario of ['disabled_workspace', 'identity_only', 'employment_review']) {
    const sessions = {
      verify: async (tok) =>
        tok === 'valid-tok'
          ? { userId, workspaceId: wsA, jti: randomUUID(), exp: Math.floor(Date.now() / 1000) + 3600 }
          : null,
      needsRefresh: () => false,
      revoke: async () => {},
      clearCookieOptions: () => ({}),
    };
    const tx = {
      $queryRaw: async () => [{ allowed: scenario !== 'employment_review' }],
      membership: {
        findFirst: async () => ({
          id: randomUUID(),
          userId,
          workspaceId: wsA,
          role: 'member',
          position: 'member',
          status: 'active',
          workspace: {
            status: scenario === 'disabled_workspace' ? 'SUSPENDED' : 'ACTIVE',
            onboardingCompletedAt: new Date(),
            onboardingCompanyId: randomUUID(),
            ownerActivation: scenario === 'identity_only' ? { workspaceId: wsA } : null,
            employeePolicy: scenario === 'identity_only' ? { workspaceId: wsA } : null,
            enterprise: null,
          },
        }),
      },
      enterprise: { findUnique: async () => null },
      workspaceEmployeePolicy: { findUnique: async () => null },
      enterpriseOwnerActivation: { findUnique: async () => null },
    };
    const prisma = {
      $queryRaw: tx.$queryRaw,
      withWorkspace: async (_ws, fn) => fn(tx),
    };
    const tenantGuard = new TenantGuard(sessions, prisma, {});
    const bffGuard = new BffGuard(tenantGuard, new AdminGuard());
    const { handler, calls } = createBffHarness();
    let middleware;
    registerBffMiddleware({ use(fn) { middleware = fn; } }, handler, bffGuard);

    for (const target of [
      { method: 'GET', path: '/api/vertical-packs' },
      {
        method: 'POST',
        path: `/api/icps/${icpId}/query-plans`,
        body: {
          verticalPackSnapshot: {
            packKey: cleanEnergyPack.packKey,
            version: cleanEnergyPack.version,
            digest: cleanEnergyPack.digest,
            profileId: cleanEnergyPack.profileId,
          },
        },
      },
    ]) {
      const pair = createMockHttpPair({
        ...target,
        cookies: { [SESSION_COOKIE]: 'valid-tok' },
      });
      await middleware(pair.req, pair.res, () => {
        throw new Error('BFF route must not fall through to next()');
      });
      assert.equal(pair.result().status, 403);
      assert.equal(
        pair.result().body?.error?.code,
        scenario === 'disabled_workspace'
          ? 'WORKSPACE_DISABLED'
          : scenario === 'identity_only'
            ? 'COMPANY_ACCESS_PENDING'
            : 'EMPLOYMENT_REVIEW_REQUIRED',
      );
      assert.equal(calls.length, 0);
    }
  }

  // 3) Cross-workspace query / header / body hints and missing/invalid tenant context return 403 before calling Engine.
  const activeTenant = { workspaceId: wsA, userId, role: 'member', onboardingCompleted: true, onboardingCompanyId: null };
  const snapshot = {
    packKey: cleanEnergyPack.packKey,
    version: cleanEnergyPack.version,
    digest: cleanEnergyPack.digest,
    profileId: cleanEnergyPack.profileId,
  };

  for (const deniedCase of [
    { method: 'GET', path: '/api/vertical-packs', query: `?workspaceId=${wsB}`, tenant: activeTenant },
    { method: 'GET', path: '/api/vertical-packs', headers: { 'x-workspace-id': wsB }, tenant: activeTenant },
    { method: 'GET', path: '/api/vertical-packs', tenant: { ...activeTenant, identityOnly: true } },
    { method: 'GET', path: '/api/vertical-packs', tenant: { ...activeTenant, role: 'guest' } },
    {
      method: 'POST',
      path: `/api/icps/${icpId}/query-plans`,
      body: { workspaceId: wsB, verticalPackSnapshot: snapshot },
      tenant: activeTenant,
    },
    {
      method: 'POST',
      path: `/api/icps/${icpId}/query-plans`,
      headers: { 'x-workspace-id': wsB },
      body: { verticalPackSnapshot: snapshot },
      tenant: activeTenant,
    },
  ]) {
    const { handler, calls } = createBffHarness();
    const pair = createMockHttpPair(deniedCase);
    await handler.handle(pair.req, pair.res);
    assert.equal(pair.result().status, 403);
    assert.equal(calls.length, 0);
  }

  // 4) Upstream Engine 403 and cross-workspace upstream payload both return 403.
  const upstream403 = createBffHarness({
    engineResponder: async () => ({
      status: 403,
      body: { error: { code: 'WORKSPACE_NOT_ADMITTED' } },
      contentType: 'application/json',
      headers: {},
    }),
  });
  const deniedUpstreamPair = createMockHttpPair({
    method: 'POST',
    path: `/api/icps/${icpId}/query-plans`,
    body: { verticalPackSnapshot: snapshot },
    tenant: activeTenant,
  });
  await upstream403.handler.handle(deniedUpstreamPair.req, deniedUpstreamPair.res);
  assert.equal(deniedUpstreamPair.result().status, 403);

  const crossWorkspacePayloadHarness = createBffHarness({
    engineResponder: async () => ({
      status: 200,
      body: { data: { workspaceId: wsB, items: [cleanEnergyPack] } },
      contentType: 'application/json',
      headers: {},
    }),
  });
  const leakPair = createMockHttpPair({
    method: 'GET',
    path: '/api/vertical-packs',
    tenant: activeTenant,
  });
  await crossWorkspacePayloadHarness.handler.handle(leakPair.req, leakPair.res);
  assert.equal(leakPair.result().status, 403);
});

test('POST /api/icps/:icpId/query-plans and confirmationSummary project verticalPackSnapshot and reject invalid snapshots', async () => {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const icpId = randomUUID();
  const planId = randomUUID();
  const sellerCompanyId = randomUUID();
  const attemptId = randomUUID();
  const confirmationId = randomUUID();
  const tenant = { workspaceId, userId, role: 'member', onboardingCompleted: true, onboardingCompanyId: null };
  const snapshot = {
    packKey: thangkaPack.packKey,
    version: thangkaPack.version,
    digest: thangkaPack.digest,
    profileId: thangkaPack.profileId,
  };

  // Legacy request without verticalPackSnapshot passes through untouched.
  const legacyHarness = createBffHarness({
    writeAttemptId: false,
    engineResponder: async ({ options }) => ({
      status: 201,
      body: {
        data: {
          id: planId,
          icpId,
          status: 'READY',
          queries: [],
          estimatedVolume: 50,
          version: 1,
          createdAt: new Date().toISOString(),
          verticalPackSnapshot: null,
          forwardedBody: options.body,
        },
      },
      contentType: 'application/json',
      headers: {},
    }),
  });
  const legacyPair = createMockHttpPair({
    method: 'POST',
    path: `/api/icps/${icpId}/query-plans`,
    body: { attemptId },
    tenant,
  });
  await legacyHarness.handler.handle(legacyPair.req, legacyPair.res);
  assert.equal(legacyPair.result().status, 201);
  assert.deepEqual(legacyHarness.calls[0].options.body, {});
  assert.equal(legacyPair.result().body.data.verticalPackSnapshot, null);

  // Request with verticalPackSnapshot forwards exact 4 fields and echoes snapshot.
  const packHarness = createBffHarness({
    writeAttemptId: true,
    engineResponder: async ({ options }) => ({
      status: 201,
      body: {
        data: {
          id: planId,
          icpId,
          status: 'READY',
          queries: [],
          estimatedVolume: 30,
          version: 2,
          createdAt: new Date().toISOString(),
          verticalPackSnapshot: options.body.verticalPackSnapshot,
        },
      },
      contentType: 'application/json',
      headers: {},
    }),
  });
  const packPair = createMockHttpPair({
    method: 'POST',
    path: `/api/icps/${icpId}/query-plans`,
    body: { attemptId, verticalPackSnapshot: snapshot },
    tenant,
  });
  await packHarness.handler.handle(packPair.req, packPair.res);
  assert.equal(packPair.result().status, 201);
  assert.deepEqual(packHarness.calls[0].options.body, {
    attemptId,
    verticalPackSnapshot: snapshot,
  });
  assert.deepEqual(packPair.result().body.data.verticalPackSnapshot, snapshot);

  // Malformed verticalPackSnapshot rejected with 400 before Engine call.
  for (const invalidSnapshot of [
    null,
    thangkaPack,
    { ...snapshot, digest: 'XYZ' },
    { ...snapshot, packKey: 'general.pack' },
    { ...snapshot, version: '1.0.0-alpha' },
  ]) {
    const badHarness = createBffHarness({ writeAttemptId: true });
    const badPair = createMockHttpPair({
      method: 'POST',
      path: `/api/icps/${icpId}/query-plans`,
      body: { attemptId, verticalPackSnapshot: invalidSnapshot },
      tenant,
    });
    await badHarness.handler.handle(badPair.req, badPair.res);
    assert.equal(badPair.result().status, 400);
    assert.equal(badHarness.calls.length, 0);
  }

  // confirmationResponse projects valid summary.verticalPackSnapshot, allows omission/null, and fails closed on invalid snapshot!
  const baseSummary = {
    sellerCompanyId,
    confirmedProducts: ['绿度母唐卡原作'],
    markets: ['FR', 'US'],
    sources: ['web_search'],
    buyerRoleLimit: null,
    queryCount: 4,
    ruleCount: 2,
    exclusionCount: 1,
    estimatedVolume: 30,
    estimatedCostCents: 120,
  };
  const basePreview = {
    planId,
    status: 'READY',
    planVersion: 2,
    canConfirm: true,
    canExecute: true,
    seenScopeDigest: 'f'.repeat(64),
    currentConfirmation: {
      state: 'VALID',
      confirmedVersion: 2,
      confirmedAt: '2027-01-01T12:00:00.000Z',
      confirmationId,
      availability: 'READY',
      summary: { ...baseSummary, verticalPackSnapshot: snapshot },
    },
  };

  const projectedWithPack = confirmationResponse(
    { data: { ...basePreview, summary: { ...baseSummary, verticalPackSnapshot: snapshot } } },
    planId,
  );
  assert.deepEqual(projectedWithPack?.data.summary.verticalPackSnapshot, snapshot);
  assert.deepEqual(
    projectedWithPack?.data.currentConfirmation?.summary?.verticalPackSnapshot,
    snapshot,
  );

  const projectedWithoutPack = confirmationResponse(
    { data: { ...basePreview, currentConfirmation: { state: 'NONE' }, summary: baseSummary } },
    planId,
  );
  assert.equal('verticalPackSnapshot' in (projectedWithoutPack?.data.summary ?? {}), false);

  const rejectedBadPackSummary = confirmationResponse(
    {
      data: {
        ...basePreview,
        summary: { ...baseSummary, verticalPackSnapshot: { ...snapshot, digest: 'UPPER' } },
      },
    },
    planId,
  );
  assert.equal(rejectedBadPackSummary, undefined);

  assert.throws(() => assertVerticalPackTenantAccess(null), (err) => err.getStatus() === 403);
  assert.throws(() => parseVerticalPackListQuery({ unexpected: '1' }, tenant), (err) => err.getStatus() === 400);
  assert.deepEqual(validateQueryPlanVerticalPackBody({ attemptId }, tenant), { attemptId });
  assert.equal(projectVerticalPacksResponse({ items: [] }, workspaceId), null);
});

test('web-next vertical-packs API, checkedPreview, VerticalPackSelector digest-aware options, and old-plan switch guard work end-to-end', async () => {
  process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL('../../apps/web-next/tsconfig.json', import.meta.url));
  const { require: loadTs } = serverReq('tsx/cjs/api');
  const verticalPacksDomain = loadTs('../../apps/web-next/src/api/domains/vertical-packs.ts', import.meta.url);
  const sourcingDomain = loadTs('../../apps/web-next/src/api/domains/sourcing.ts', import.meta.url);
  const confirmationDomain = loadTs('../../apps/web-next/src/views/sourcing/confirmation.ts', import.meta.url);

  const {
    evaluatePlanPackGuard,
    parseVerticalPackSnapshotEcho,
    resolveVerticalPackEcho,
    toVerticalPackSnapshot,
    verticalPackOptionKey,
    verticalPacksApi,
  } = verticalPacksDomain;
  const { sourcingApi } = sourcingDomain;
  const { checkedPreview } = confirmationDomain;

  // 1) Pure 4-field extraction, digest-aware option keys, & server snapshot echo resolution
  const cleanSnapshot = toVerticalPackSnapshot(cleanEnergyPack);
  assert.deepEqual(Object.keys(cleanSnapshot).sort(), ['digest', 'packKey', 'profileId', 'version']);
  assert.ok(verticalPackOptionKey(cleanSnapshot).endsWith(`:${CLEAN_ENERGY_DIGEST}`));

  const sameVerNewDigestSnapshot = {
    ...cleanSnapshot,
    digest: 'e'.repeat(64),
  };
  assert.notEqual(
    verticalPackOptionKey(cleanSnapshot),
    verticalPackOptionKey(sameVerNewDigestSnapshot),
  );

  assert.equal(parseVerticalPackSnapshotEcho(null), null);
  assert.equal(parseVerticalPackSnapshotEcho(undefined), null);
  assert.deepEqual(parseVerticalPackSnapshotEcho(cleanSnapshot), cleanSnapshot);
  assert.throws(() => parseVerticalPackSnapshotEcho({ ...cleanSnapshot, digest: 'BAD' }));

  const exactEcho = resolveVerticalPackEcho(cleanSnapshot, [cleanEnergyPack, thangkaPack]);
  assert.equal(exactEcho?.matchedItem?.title, cleanEnergyPack.title);
  assert.equal(exactEcho?.catalogUpdated, false);

  const sameVerRehashedCatalog = [{ ...cleanEnergyPack, digest: 'e'.repeat(64) }];
  const pinnedHistoricalEcho = resolveVerticalPackEcho(cleanSnapshot, sameVerRehashedCatalog);
  assert.equal(pinnedHistoricalEcho?.matchedItem, null);
  assert.equal(pinnedHistoricalEcho?.catalogUpdated, true);
  assert.equal(pinnedHistoricalEcho?.snapshot.digest, CLEAN_ENERGY_DIGEST);

  // 2) checkedPreview projects valid summary.verticalPackSnapshot and fails closed on corrupted snapshot
  const planId = randomUUID();
  const sellerId = randomUUID();
  const validPreviewInput = {
    planId,
    status: 'READY',
    planVersion: 1,
    seenScopeDigest: 'd'.repeat(64),
    canConfirm: true,
    canExecute: true,
    summary: {
      sellerCompanyId: sellerId,
      confirmedProducts: ['Solar Mounting Kit'],
      markets: ['GB'],
      sources: ['web_search'],
      buyerRoleLimit: null,
      queryCount: 3,
      ruleCount: 1,
      exclusionCount: 0,
      estimatedVolume: 100,
      estimatedCostCents: 200,
      verticalPackSnapshot: cleanSnapshot,
    },
  };
  const verifiedPreview = checkedPreview(validPreviewInput, planId, sellerId, cleanSnapshot);
  assert.deepEqual(verifiedPreview?.verticalPackSnapshot, cleanSnapshot);

  const verifiedLegacyPreview = checkedPreview(
    { ...validPreviewInput, summary: { ...validPreviewInput.summary, verticalPackSnapshot: undefined } },
    planId,
    sellerId,
  );
  assert.equal(verifiedLegacyPreview?.verticalPackSnapshot, null);

  const invalidPreview = checkedPreview(
    {
      ...validPreviewInput,
      summary: {
        ...validPreviewInput.summary,
        verticalPackSnapshot: { ...cleanSnapshot, digest: 'INVALID' },
      },
    },
    planId,
    sellerId,
  );
  assert.equal(invalidPreview, null);

  const otherSnapshot = toVerticalPackSnapshot(thangkaPack);
  const attempt = randomUUID();
  const receipt = {
    ...validPreviewInput, confirmationId: randomUUID(), expectedVersion: 1, confirmationAttemptId: attempt,
  };
  assert.equal(confirmationDomain.receiptMatches(receipt, validPreviewInput, attempt), true);
  assert.equal(checkedPreview(validPreviewInput, planId, sellerId, null), null);
  for (const changed of [undefined, otherSnapshot, sameVerNewDigestSnapshot]) {
    const summary = { ...validPreviewInput.summary, verticalPackSnapshot: changed };
    assert.equal(checkedPreview({ ...validPreviewInput, summary }, planId, sellerId, cleanSnapshot), null);
    assert.equal(checkedPreview({
      ...validPreviewInput, currentConfirmation: { state: 'VALID', confirmationId: receipt.confirmationId, summary },
    }, planId, sellerId, cleanSnapshot), null);
    assert.equal(confirmationDomain.receiptMatches({ ...receipt, summary }, validPreviewInput, attempt), false);
  }

  // 3) Old-plan confirmation guard state machine (including same version with changed digest)
  assert.deepEqual(
    evaluatePlanPackGuard({
      hasPlans: true,
      selectedPlanSnapshot: cleanSnapshot,
      desiredSnapshot: sameVerNewDigestSnapshot,
      generatingPlan: false,
    }),
    { hasPendingPackChange: true, blocksOldPlanConfirmation: true, canGenerateNewPlan: true },
  );
  assert.deepEqual(
    evaluatePlanPackGuard({
      hasPlans: true,
      selectedPlanSnapshot: null,
      desiredSnapshot: cleanSnapshot,
      generatingPlan: false,
    }),
    { hasPendingPackChange: true, blocksOldPlanConfirmation: true, canGenerateNewPlan: true },
  );

  // 4) Real HTTP boundary calls via verticalPacksApi & sourcingApi against simulated fetch
  const icpId = randomUUID();
  const planV1Id = randomUUID();
  const planV2Id = randomUUID();
  const runId = randomUUID();
  const attemptId = randomUUID();
  const sentRequests = [];
  const originalFetch = globalThis.fetch;

  try {
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      const parsedBody = init.body ? JSON.parse(String(init.body)) : undefined;
      sentRequests.push({ url, method, body: parsedBody });

      if (url === '/api/vertical-packs' && method === 'GET') {
        return new Response(
          JSON.stringify({ data: { items: [cleanEnergyPack, thangkaPack] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === `/api/icps/${icpId}/query-plans` && method === 'POST') {
        return new Response(
          JSON.stringify({
            data: {
              id: parsedBody?.verticalPackSnapshot ? planV2Id : planV1Id,
              icpId,
              status: 'READY',
              queries: [],
              estimatedVolume: 40,
              version: parsedBody?.verticalPackSnapshot ? 2 : 1,
              createdAt: new Date().toISOString(),
              verticalPackSnapshot: parsedBody?.verticalPackSnapshot ?? null,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === `/api/icps/${icpId}/query-plans` && method === 'GET') {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: planV2Id,
                icpId,
                status: 'READY',
                queries: [],
                version: 2,
                createdAt: new Date().toISOString(),
                verticalPackSnapshot: cleanSnapshot,
              },
              {
                id: planV1Id,
                icpId,
                status: 'READY',
                queries: [],
                version: 1,
                createdAt: new Date().toISOString(),
                verticalPackSnapshot: null,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === `/api/discovery-runs/${runId}` && method === 'GET') {
        return new Response(
          JSON.stringify({
            data: {
              id: runId,
              planId: planV2Id,
              icpId,
              status: 'DONE',
              stats: {},
              createdAt: new Date().toISOString(),
              completedAt: new Date().toISOString(),
              verticalPackSnapshot: cleanSnapshot,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: { code: 'FORBIDDEN' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    };

    const catalog = await verticalPacksApi.list();
    assert.equal(catalog.items.length, 2);

    const createdWithPack = await sourcingApi.createQueryPlan(icpId, attemptId, {
      verticalPackSnapshot: cleanEnergyPack,
    });
    assert.equal(createdWithPack.id, planV2Id);
    assert.deepEqual(createdWithPack.verticalPackSnapshot, cleanSnapshot);
    assert.deepEqual(sentRequests[1].body, {
      attemptId,
      verticalPackSnapshot: cleanSnapshot,
    });

    const createdWithoutPack = await sourcingApi.createQueryPlan(icpId, randomUUID());
    assert.equal(createdWithoutPack.id, planV1Id);
    assert.equal(createdWithoutPack.verticalPackSnapshot, null);
    assert.equal('verticalPackSnapshot' in sentRequests[2].body, false);

    const listedPlans = await sourcingApi.listQueryPlans(icpId);
    assert.deepEqual(listedPlans[0].verticalPackSnapshot, cleanSnapshot);
    assert.equal(listedPlans[1].verticalPackSnapshot, null);

    const echoedRun = await sourcingApi.getDiscoveryRun(runId);
    assert.deepEqual(echoedRun.verticalPackSnapshot, cleanSnapshot);

    // The domain must reject a mismatched success before write() releases the intent key.
    const { createWriteIntents } = loadTs('../../apps/web-next/src/utils/id.ts', import.meta.url);
    const write = createWriteIntents(() => new Error('unexpected conflict'));
    const attempts = [];
    const echoes = [
      { icpId, verticalPackSnapshot: cleanSnapshot },
      { icpId: randomUUID(), verticalPackSnapshot: otherSnapshot },
      { icpId, verticalPackSnapshot: otherSnapshot },
    ];
    globalThis.fetch = async (_url, init) => {
      attempts.push(JSON.parse(init.body).attemptId);
      return Response.json({ data: { id: planV2Id, ...echoes.shift() } }, { status: 201 });
    };
    const submit = () => write('plan', { verticalPackSnapshot: otherSnapshot },
      (options, key) => sourcingApi.createQueryPlan(icpId, key, options));
    await assert.rejects(submit, { code: 'RESULT_UNKNOWN' });
    await assert.rejects(submit, { code: 'RESULT_UNKNOWN' });
    assert.deepEqual((await submit()).verticalPackSnapshot, otherSnapshot);
    assert.equal(attempts.length, 3);
    assert.ok(attempts[0]);
    assert.equal(new Set(attempts).size, 1);

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Denied' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    await assert.rejects(() => verticalPacksApi.list(), (err) => err.status === 403);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 5) Real VerticalPackSelector.vue <script setup>: verify same packKey/version/profileId with changed digest produces distinct option values and emits new digest
  const vue = webNextReq('vue');
  const rehashedCleanEnergy = { ...cleanEnergyPack, digest: 'e'.repeat(64) };
  const stubCatalogData = vue.ref({ items: [rehashedCleanEnergy, thangkaPack] });
  const component = compileSetup('VerticalPackSelector.vue', (specifier) => {
    if (specifier === 'vue') return vue;
    if (specifier === '@tanstack/vue-query') {
      return {
        useQuery: () => ({
          data: stubCatalogData,
          isPending: vue.ref(false),
          isError: vue.ref(false),
          error: vue.ref(null),
          refetch: async () => {},
        }),
      };
    }
    if (specifier === 'vue-i18n') {
      return { useI18n: () => ({ t: (key, params) => `${key}:${JSON.stringify(params ?? {})}` }) };
    }
    if (specifier === '@/api/domains/vertical-packs') return verticalPacksDomain;
    if (specifier === '@/api/http') return loadTs('../../apps/web-next/src/api/http.ts', import.meta.url);
    if (specifier === '@/api/query-keys') return loadTs('../../apps/web-next/src/api/query-keys.ts', import.meta.url);
    return {};
  });
  const emittedUpdates = [];
  const propsReactive = vue.reactive({
    modelValue: cleanSnapshot,
    mode: 'select',
    snapshot: null,
    disabled: false,
    enabled: true,
    compact: false,
  });
  let setupState;
  const origSetup = component.setup;
  component.render = () => '';
  component.setup = (p, ctx) => {
    const raw = origSetup(p, ctx);
    setupState = vue.proxyRefs(raw);
    return raw;
  };
  const { renderToString } = webNextReq('vue/server-renderer');
  await renderToString(
    vue.createSSRApp({
      render: () =>
        vue.h(component, {
          ...propsReactive,
          'onUpdate:modelValue': (payload) => {
            emittedUpdates.push(payload);
            propsReactive.modelValue = payload;
          },
        }),
    }),
  );

  // Options must include __none__, the new-digest cleanEnergy option, thangka option, AND historical old-digest cleanEnergy option — all with distinct values!
  const optionValues = setupState.selectOptions.map((o) => o.value);
  assert.equal(new Set(optionValues).size, 4);
  assert.ok(optionValues.includes(verticalPackOptionKey(cleanSnapshot)));
  assert.ok(optionValues.includes(verticalPackOptionKey(rehashedCleanEnergy)));

  // Switching from old-digest option to new-digest option emits the new digest snapshot!
  setupState.selectedOptionValue = verticalPackOptionKey(rehashedCleanEnergy);
  assert.deepEqual(emittedUpdates.at(-1), toVerticalPackSnapshot(rehashedCleanEnergy));

  setupState.selectedOptionValue = '__none__';
  assert.equal(emittedUpdates.at(-1), null);
});


test('open dialog never confirms a stale plan after a preview refresh or starts from a mismatched receipt', async () => {
  process.env.TSX_TSCONFIG_PATH = fileURLToPath(new URL('../../apps/web-next/tsconfig.json', import.meta.url));
  const { require: loadTs } = serverReq('tsx/cjs/api');
  const load = path => loadTs(`../../apps/web-next/src/${path}.ts`, import.meta.url);
  const vue = webNextReq('vue');
  const packs = load('api/domains/vertical-packs');
  const snapshot = packs.toVerticalPackSnapshot(cleanEnergyPack);
  const planId = randomUUID(), icpId = randomUUID(), companyId = randomUUID();
  const plans = vue.ref([{ id: planId, icpId, verticalPackSnapshot: snapshot }]);
  const summary = { sellerCompanyId: companyId, confirmedProducts: [], markets: ['GB'], sources: [],
    buyerRoleLimit: null, queryCount: 1, ruleCount: 0, exclusionCount: 0, verticalPackSnapshot: snapshot };
  const preview = vue.ref({ planId, status: 'DRAFT', planVersion: 1, canExecute: true, canConfirm: true, seenScopeDigest: 'a'.repeat(64), summary });
  const task = { id: randomUUID(), status: 'active', icpId, selectedPlanId: planId };
  const props = vue.reactive({ open: false, task, icpId });
  const results = [plans, preview];
  let confirmations = 0, starts = 0;
  const modules = {
    vue: { ...vue, useModel: vue.toRef },
    'vue-i18n': { useI18n: () => ({ t: key => key }) },
    '@tanstack/vue-query': {
      useQueryClient: () => ({}),
      useQuery: () => ({ data: results.shift(), isFetching: vue.ref(false), isError: vue.ref(false) }),
    },
    '@/stores/session': { useSessionStore: () => ({ companyId, sessionGeneration: 1, sessionResource: (_, init) => init() }) },
    '@/stores/bgTasks': { useBgTasksStore: () => ({}) },
    '@/composables/useWriteIntent': { useWriteIntent: () => null },
    '@/api/domains/vertical-packs': packs,
    '@/api/domains/sourcing': { sourcingApi: {
      getTask: async () => task,
      confirmQueryPlanScope: async (_, input) => {
        confirmations++;
        return { ...input, planId, confirmationId: randomUUID(),
          summary: { ...summary, verticalPackSnapshot: packs.toVerticalPackSnapshot(thangkaPack) } };
      },
      startTaskRun: async () => { starts++; },
    } },
    '@/api/http': load('api/http'),
    '@/utils/id': load('utils/id'),
    './confirmation': load('views/sourcing/confirmation'),
  };
  const component = compileSetup('SourcingRunConfirmDialog.vue', name => modules[name] ?? {});
  const scope = vue.effectScope();
  try {
    const dialog = scope.run(() => vue.proxyRefs(component.setup(props, { emit() {}, expose() {} })));
    props.open = true;
    await vue.nextTick();
    dialog.scopeConfirmedChecked = true;
    assert.equal(dialog.canSubmitLaunch, true);
    dialog.desiredVerticalPack = null;
    preview.value = { ...preview.value, summary: { ...summary, verticalPackSnapshot: undefined } };
    dialog.scopeConfirmedChecked = true;
    assert.equal(dialog.canSubmitLaunch, false);
    await dialog.executeConfirmAndStart();
    assert.equal(confirmations, 0);
    preview.value = { ...preview.value, summary };
    dialog.desiredVerticalPack = snapshot;
    dialog.scopeConfirmedChecked = true;
    await dialog.executeConfirmAndStart();
    assert.equal(confirmations, 1);
    assert.equal(starts, 0);
    assert.equal(dialog.phase, 'result_unknown');
  } finally {
    scope.stop();
  }
});
