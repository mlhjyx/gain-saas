import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { api, createEmployeeFixture, migration } from './employee-postgres-fixture.mjs';

const argon2 = api('argon2');
const { TOTP } = api('otpauth');
const { EncryptJWT } = api('jose');
const { AdminAccessService } = api('./dist/admin/access.service.js');
const { OpsService } = api('./dist/ops/ops.service.js');
const { AdminBridgeClient } = api('./dist/admin/admin-bridge.client.js');
const { AdminDocumentLimitsService } = api('./dist/admin/document-limits.service.js');
const { AdminEvidenceService } = api('./dist/admin/evidence.service.js');
const { AdminSessionService } = api('./dist/admin/session.service.js');
const { AdminSupportController } = api('./dist/admin/support.controller.js');
const { AdminSupportService } = api('./dist/admin/support.service.js');
const supportRules = api('./dist/admin/support.rules.js');
const { AdminWorkspaceOpsService, workspaceStatusConsequence } = api('./dist/admin/workspace-ops.service.js');
const { ApplicationsService } = api('./dist/admin/applications.service.js');
const { AdminBridgeWorkspaceService } = api('./dist/admin-bridge/admin-bridge-workspace.service.js');
const { verifyBridgeToken, ADMIN_BRIDGE_HEADER } = api('./dist/shared/admin-bridge-protocol.js');
const { encryptPii, parsePiiKeyring } = api('./dist/shared/pii-crypto.js');

const httpError = (status, code) => error => {
  assert.equal(error?.getStatus?.(), status, `expected HTTP ${status}, got ${error?.getStatus?.()} (${error?.message})`);
  if (code) {
    const res = error.getResponse?.();
    const actual = typeof res === 'object' ? (res?.code ?? res?.error?.code) : undefined;
    assert.equal(actual, code, `expected code ${code}, got ${actual}`);
  }
  return true;
};

async function enrollOperator(db, config, { email, password, grants = [], intakeRole = null, platformRole = null }) {
  const opsUserId = randomUUID();
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const totp = new TOTP({ secret, digits: 6, period: 30 });
  const factorJwe = await new EncryptJWT({ secret })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: 'gain-admin-factor+jwt' })
    .setIssuer('gain-saas:admin-enrollment')
    .setAudience(config.origin)
    .setSubject(opsUserId)
    .encrypt(config.factorKey);
  await db.query(`INSERT INTO public.ops_user(id, email, password_hash, status) VALUES ($1, $2, $3, 'active')`,
    [opsUserId, email, await argon2.hash(password)]);
  await db.query(
    `INSERT INTO public.admin_identity(ops_user_id, factor_jwe, intake_role, intake_expires_at, platform_role, platform_expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      opsUserId, factorJwe,
      intakeRole, intakeRole ? new Date(Date.now() + 3_600_000) : null,
      platformRole, platformRole ? new Date(Date.now() + 3_600_000) : null,
    ],
  );
  for (const g of grants) {
    await db.scoped(g.workspaceId, async () => {
      await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [opsUserId]);
      await db.query(
        `INSERT INTO public.admin_workspace_grant(ops_user_id, workspace_id, role, expires_at)
         VALUES ($1, $2, $3, now() + interval '1 hour')`,
        [opsUserId, g.workspaceId, g.role],
      );
    });
  }
  return { opsUserId, email, password, code: (offsetMs = 0) => totp.generate({ timestamp: Date.now() + offsetMs }) };
}

async function startEngineStub(workspaceId) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const state = {
    workspaceId,
    operationId: null,
    version: 1,
    maxPerWorkspace: 50,
    maxPerCompany: 20,
    maxBytesPerWorkspace: '10485760',
    workspaceCount: 2,
    pendingCount: 0,
    workspaceBytes: '2048',
    pendingBytes: '0',
    usageDigest: 'b'.repeat(64),
    companies: [],
    recent: [],
    decision: null,
    matchedDocument: null,
    postCalls: 0,
    failNextPost: false,
    applyBeforeFail: false,
  };
  const snapshot = () => ({ ...state, observedAt: new Date().toISOString() });
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST') {
        state.postCalls++;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (state.failNextPost) {
          state.failNextPost = false;
          if (state.applyBeforeFail) {
            state.applyBeforeFail = false;
            state.operationId = body.operationId;
            state.version = body.version;
            state.maxPerWorkspace = body.maxPerWorkspace;
            state.maxPerCompany = body.maxPerCompany;
            if (body.maxBytesPerWorkspace !== undefined) state.maxBytesPerWorkspace = body.maxBytesPerWorkspace;
          }
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'UPSTREAM_FAIL' } }));
          return;
        }
        state.operationId = body.operationId;
        state.version = body.version;
        state.maxPerWorkspace = body.maxPerWorkspace;
        state.maxPerCompany = body.maxPerCompany;
        if (body.maxBytesPerWorkspace !== undefined) state.maxBytesPerWorkspace = body.maxBytesPerWorkspace;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: snapshot() }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const prev = {
    ADMIN_ENGINE_ORIGIN: process.env.ADMIN_ENGINE_ORIGIN,
    ADMIN_DOCUMENT_PRIVATE_KEY: process.env.ADMIN_DOCUMENT_PRIVATE_KEY,
    ADMIN_DOCUMENT_KEY_ID: process.env.ADMIN_DOCUMENT_KEY_ID,
  };
  process.env.ADMIN_ENGINE_ORIGIN = `http://127.0.0.1:${port}`;
  process.env.ADMIN_DOCUMENT_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  process.env.ADMIN_DOCUMENT_KEY_ID = 'test-doc-key-05';
  return {
    state,
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

test('05b invalid byte values return a validation response before either form writes', async () => {
  const { AdminDeskController } = api('./dist/admin/desk.controller.js');
  let writes = 0;
  const desk = new AdminDeskController({ applyDirect() { writes++; }, propose() { writes++; } });
  const workspace = randomUUID();
  for (const maxBytesPerWorkspace of ['abc', '1.5', '1e9', '', '1'.repeat(50), '0', ' 1048576', null]) {
    for (const method of ['applyDirect', 'propose']) {
      const body = { operationId: randomUUID(), expectedVersion: 0, reason: '调整测试合同额度',
        snapshot: '0'.repeat(64), maxPerWorkspace: 50, maxPerCompany: 10, maxBytesPerWorkspace };
      await assert.rejects(desk[method]({ admin: {} }, workspace, body), e => e.getStatus?.() === 400);
    }
  }
  assert.equal(writes, 0);
});

test('PR 05b customer onboarding direct initial, direct workspace bytes quota, workspace ops bridge, and retired simulateStorage', async () => {
  // 0. Verify simulateStorage is retired from code surface.
  assert.equal(typeof AdminSupportService.prototype.simulate, 'undefined');
  assert.equal(typeof AdminSupportController.prototype.simulate, 'undefined');
  assert.equal(typeof supportRules.simulateStorage, 'undefined');
  assert.equal(typeof supportRules.quotaView, 'function');

  const db = createEmployeeFixture();
  const { owner, app, admin, tenantWriter } = await db.prepareDatabase('20261229121000_admin_document_bytes_and_direct_apply');

  // Grant admin runtime privileges (intake + execution + platform bridge)
  await owner.query(`
    GRANT EXECUTE ON FUNCTION public.admin_intake_actor(uuid), public.admin_intake_source(uuid),
      public.admin_intake_target(uuid,text,text),
      public.admin_execution_candidate(uuid,text,text),
      public.admin_execution_state(uuid),
      public.admin_execute_enterprise(uuid,integer,text,text,text,text,text,text[],boolean),
      public.admin_platform_actor(uuid) TO gain_saas_admin;
    GRANT SELECT, UPDATE(stage,kind,version,handler_id,handler_revision,evidence,reason,subject_key,target_workspace_id,target_revision,updated_at)
      ON public.admin_application_review TO gain_saas_admin;
    GRANT SELECT, INSERT ON public.admin_application_audit TO gain_saas_admin;
  `);

  // Apply two-phase PR 05b migrations.
  await owner.query(migration('20261229121000_admin_document_bytes_and_direct_apply'));
  await owner.query(migration('20261229121100_validate_admin_document_bytes_and_direct_apply'));

  const bridgeSecretBytes = randomBytes(32);
  const bridgeSecret = bridgeSecretBytes.toString('base64url');
  const intakeKey = randomBytes(32);

  // Start loopback bridge server simulating SaaS main process hosting AdminBridgeWorkspaceService + OpsService.
  let bridgeCalls = 0;
  let corruptNextBridge = false;
  const wsA = randomUUID();
  const wsB = randomUUID();
  const tenantUserA = randomUUID();
  const tenantMemberA = randomUUID();
  const tenantUserA2 = randomUUID();
  const tenantMemberA2 = randomUUID();
  const authIdA = randomUUID();
  const sessJtiA = randomUUID();

  await db.scoped(wsA, async () => {
    await db.query(`INSERT INTO public.workspace(id, name, status, updated_at) VALUES ($1, 'Alpha Space', 'ACTIVE', now())`, [wsA]);
    await db.query(`INSERT INTO public.workspace_registry(workspace_id, enabled, updated_at) VALUES ($1, true, now())`, [wsA]);
    await db.query(`INSERT INTO public.followup_workspace_class(workspace_id, class, version, basis_code) VALUES ($1, 'unclassified', 1, 'provisioning')`, [wsA]);
    await db.query(`INSERT INTO public.users(id, email, status, password_hash, updated_at) VALUES ($1, 'owner-a@example.invalid', 'active', 'hash', now()), ($2, 'member-a@example.invalid', 'active', 'hash', now())`, [tenantUserA, tenantUserA2]);
    await db.query(`INSERT INTO public.membership(id, user_id, workspace_id, role, status) VALUES ($1, $2, $3, 'admin', 'active'), ($4, $5, $3, 'member', 'active')`, [tenantMemberA, tenantUserA, wsA, tenantMemberA2, tenantUserA2]);
    await db.query(`INSERT INTO public.enterprise(id, workspace_id, legal_name, registration_region, registration_number, verification_status, owner_membership_id, updated_at) VALUES (gen_random_uuid(), $1, 'Alpha Legal Co', 'CN', 'REG-ALPHA-01', 'verified', $2, now())`, [wsA, tenantMemberA]);
    await db.query(`INSERT INTO public.session(id, jti, realm, subject_type, subject_id, workspace_id, expires_at) VALUES (gen_random_uuid(), $1, 'tenant', 'user', $2, $3, now() + interval '1 hour')`, [sessJtiA, tenantUserA, wsA]);
    await db.query(
      `INSERT INTO public.campaign_execution_authorization(id, workspace_id, campaign_id, revision_id, plan_hash, scope, token, state, expires_at)
       VALUES ($1, $2, gen_random_uuid(), gen_random_uuid(), repeat('a', 64), '{}'::jsonb, 'tok-synth', 'ISSUED', now() + interval '1 hour')`,
      [authIdA, wsA],
    );
    await db.query(
      `INSERT INTO public.workspace_storage_quota(workspace_id, max_documents_per_workspace, max_documents_per_company, max_bytes_per_workspace, max_exports_per_day, updated_at)
       VALUES ($1, 50, 20, 10485760, 10, now())`,
      [wsA],
    );
    await db.query(
      `INSERT INTO public.admin_document_entitlement(workspace_id, max_per_workspace, max_per_company, max_bytes_per_workspace, valid_until)
       VALUES ($1, 200, 100, 104857600, now() + interval '1 day')`,
      [wsA],
    );
  });
  await db.scoped(wsB, async () => {
    await db.query(`INSERT INTO public.workspace(id, name, status, updated_at) VALUES ($1, 'Beta Space', 'ACTIVE', now())`, [wsB]);
  });

  // Verify DB constraints are validated.
  const constraints = await db.query(`
    SELECT conname, convalidated FROM pg_constraint
    WHERE conname IN (
      'admin_document_entitlement_bytes_bound',
      'admin_document_change_bytes_bound',
      'admin_document_change_mode_check',
      'admin_document_change_reviewer_bound'
    ) ORDER BY conname`);
  assert.deepEqual(
    constraints.map(r => [r.conname, r.convalidated]),
    [
      ['admin_document_change_bytes_bound', true],
      ['admin_document_change_mode_check', true],
      ['admin_document_change_reviewer_bound', true],
      ['admin_document_entitlement_bytes_bound', true],
    ],
  );

  // Verify protect_managed_document_limits trigger blocks gain_saas_app from mutating max_bytes_per_workspace on managed wsA!
  await assert.rejects(
    async () => {
      await app.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsA}, true)`;
        await tx.workspaceStorageQuota.update({
          where: { workspaceId: wsA },
          data: { maxBytesPerWorkspace: 20_971_520n },
        });
      });
    },
    /Document limits managed separately/,
  );

  // Verify two_person mode still enforces reviewer <> requester at DB level!
  await assert.rejects(
    db.scoped(wsA, () => db.query(
      `INSERT INTO public.admin_document_change(
        workspace_id, id, requester, reviewer, session_id, authorization_version,
        expected_version, max_per_workspace, max_per_company, mode, reason, snapshot, state, expires_at, updated_at
      ) VALUES (
        $1, gen_random_uuid(), $2, $2, gen_random_uuid(), 'v', 1, 50, 20, 'two_person', 'bad', repeat('a',64), 'proposed', now()+interval '5 min', now()
      )`,
      [wsA, tenantUserA],
    )),
    /admin_document_change_reviewer_bound/,
  );

  // Direct operations must record the single real handler, never another or a missing reviewer.
  for (const reviewer of [null, randomUUID()]) {
    await assert.rejects(db.scoped(wsA, () => db.query(
      `INSERT INTO public.admin_document_change(workspace_id, id, requester, reviewer, session_id,
        authorization_version, expected_version, max_per_workspace, max_per_company, mode, reason,
        snapshot, state, expires_at, updated_at)
       VALUES ($1, gen_random_uuid(), $2, $3, gen_random_uuid(), 'v', 1, 50, 20, 'direct',
         'invalid direct reviewer', repeat('a',64), 'pending', now()+interval '5 min', now())`,
      [wsA, tenantUserA, reviewer],
    )), /admin_document_change_reviewer_bound/);
  }

  // Exercise the real status transaction against PostgreSQL, before the bridge fixture below.
  const statusPort = {
    prisma: app,
    realtime: {
      disconnectWorkspaceAccess: () => assert.fail('rollback must not disconnect the workspace'),
      disconnectSessions: () => assert.fail('rollback must not disconnect sessions'),
    },
  };
  await assert.rejects(OpsService.prototype.setWorkspaceStatus.call(
    statusPort, wsA, 'DISABLED', tenantUserA, undefined, { confirmedName: 'Outdated name' },
  ), httpError(409, 'WORKSPACE_CONFIRMATION_CHANGED'));
  await owner.query(`CREATE FUNCTION fixture_reject_status_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action = 'workspace.status' THEN RAISE EXCEPTION 'fixture_audit_failed'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fixture_reject_status_audit BEFORE INSERT ON public.audit_log
    FOR EACH ROW EXECUTE FUNCTION fixture_reject_status_audit();`);
  try {
    await assert.rejects(OpsService.prototype.setWorkspaceStatus.call(
      statusPort, wsA, 'DISABLED', tenantUserA, undefined, { confirmedName: 'Alpha Space' },
    ), /fixture_audit_failed/);
    const [after] = await db.scoped(wsA, () => db.query(`
      SELECT w.status, r.enabled, s.revoked_at, a.state FROM workspace w
        JOIN workspace_registry r ON r.workspace_id=w.id
        JOIN session s ON s.workspace_id=w.id AND s.jti=$2
        JOIN campaign_execution_authorization a ON a.workspace_id=w.id AND a.id=$3
       WHERE w.id=$1`, [wsA, sessJtiA, authIdA]));
    assert.deepEqual(after, { status: 'ACTIVE', enabled: true, revoked_at: null, state: 'ISSUED' });
  } finally {
    await owner.query('DROP TRIGGER fixture_reject_status_audit ON public.audit_log; DROP FUNCTION fixture_reject_status_audit();');
  }

  // Fake OpsService backed by real PG18 app connection for loopback bridge tests
  const fakeOps = {
    async workspaces() {
      const rows = await db.query(`SELECT id, name, status, created_at FROM public.workspace ORDER BY created_at DESC`);
      return rows.map(r => ({
        id: r.id,
        name: r.name,
        status: r.status,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      }));
    },
    async workspaceOverview(id) {
      return OpsService.prototype.workspaceOverview.call({
        prisma: app, assertUuid: OpsService.prototype.assertUuid,
        documentOverview: async () => ({
          available: true, exists: true, sellerDocuments: { total: 2, totalBytes: 2048, pendingUpload: 0 },
        }),
      }, id);
    },
    async runs() { return [{ id: randomUUID(), status: 'DONE' }]; },
    async outboxCounts() { return { unpublished: 1, parked: 2 }; },
    async setWorkspaceStatus(id, status, actorId, note) {
      const now = new Date();
      return app.withWorkspace(id, async tx => {
        const updated = await tx.workspace.update({
          where: { id },
          data: { status, statusUpdatedAt: now, statusUpdatedBy: actorId, statusNote: note ?? null },
          select: { id: true, name: true, status: true, statusUpdatedAt: true },
        });
        await tx.workspaceRegistry.updateMany({ where: { workspaceId: id }, data: { enabled: status === 'ACTIVE' } });
        if (status !== 'ACTIVE') {
          await tx.campaignExecutionAuthorization.updateMany({
            where: { workspaceId: id, state: 'ISSUED' },
            data: { state: 'REVOKED', revokedAt: now, revokeReason: `WORKSPACE_${status}` },
          });
          await tx.session.updateMany({
            where: { workspaceId: id, realm: 'tenant', revokedAt: null },
            data: { revokedAt: now },
          });
        }
        return {
          workspace: {
            id: updated.id,
            name: updated.name,
            status: updated.status,
            statusUpdatedAt: updated.statusUpdatedAt?.toISOString() ?? null,
          },
        };
      });
    },
  };
  const bridgeWsSvc = new AdminBridgeWorkspaceService(fakeOps);

  const bridgeServer = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      try {
        const rawText = Buffer.concat(chunks).toString('utf8');
        const body = rawText ? JSON.parse(rawText) : undefined;
        const isList = req.url === '/api/internal/admin-bridge/ops/workspaces';
        const m = /^\/api\/internal\/admin-bridge\/ops\/workspaces\/([0-9a-f-]+)\/(detail|diagnose|status)$/i.exec(req.url ?? '');
        if (!isList && !m) { res.writeHead(404).end(); return; }
        const targetWs = m?.[1];
        const op = m?.[2];
        const expectedAction = isList
          ? 'workspace.list.read'
          : op === 'detail' ? 'workspace.detail.read' : op === 'diagnose' ? 'workspace.diagnose.read' : 'workspace.status.update';
        const verified = await verifyBridgeToken({
          secret: bridgeSecretBytes,
          token: String(req.headers[ADMIN_BRIDGE_HEADER] ?? ''),
          expectedAction,
          expectedMethod: req.method,
          expectedPath: req.url,
          body,
        });
        if (!verified) {
          res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'ADMIN_BRIDGE_UNAUTHORIZED' }));
          return;
        }
        bridgeCalls++;
        if (corruptNextBridge) {
          corruptNextBridge = false;
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { broken: true } }));
          return;
        }
        const out = isList
          ? await bridgeWsSvc.list()
          : op === 'detail'
            ? await bridgeWsSvc.detail(targetWs.toLowerCase())
            : op === 'diagnose'
              ? await bridgeWsSvc.diagnose(targetWs.toLowerCase())
              : await bridgeWsSvc.updateStatus(targetWs.toLowerCase(), verified.actorId, body);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      } catch (err) {
        const code = err?.getStatus?.() ?? 500;
        res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(err?.getResponse?.() ?? { code: 'ERR' }));
      }
    });
  });
  await new Promise(resolve => bridgeServer.listen(0, '127.0.0.1', resolve));
  const bridgeOrigin = `http://127.0.0.1:${bridgeServer.address().port}`;
  const engineStub = await startEngineStub(wsA);

  try {
    const config = {
      origin: 'http://127.0.0.1:4199',
      cookieName: 'gain_admin_test',
      signingKey: randomBytes(32),
      factorKey: randomBytes(32),
      intakeKeys: parsePiiKeyring(undefined, intakeKey.toString('base64url')),
      enterpriseExecution: true,
      internalBridge: { origin: bridgeOrigin, secret: bridgeSecretBytes, secretRaw: bridgeSecret },
      databaseUrl: admin.$options?.datasourceUrl,
    };

    // Re-verify AdminDatabase with ALL optional guards enabled (intakeKeys + enterpriseExecution + internalBridge)!
    const origConfig = admin.config;
    admin.config = config;
    try {
      await admin.verify();
    } finally {
      admin.config = origConfig;
    }

    const access = new AdminAccessService(config);
    const sessions = new AdminSessionService(config, admin, access);
    await sessions.onModuleInit();
    const limits = new AdminDocumentLimitsService(admin, access);
    const apps = new ApplicationsService(admin, access, config);
    const bridgeClient = new AdminBridgeClient(config);
    const wsOps = new AdminWorkspaceOpsService(admin, access, bridgeClient);
    const evidence = new AdminEvidenceService(admin, access);

    const superA = await enrollOperator(db, config, { email: 'super-a@example.invalid', password: 'Password!1', grants: [{ workspaceId: wsA, role: 'super_admin' }] });
    const platformSuper = await enrollOperator(db, config, { email: 'platform-super@example.invalid', password: 'Password!1', platformRole: 'super_admin' });
    const platformOps = await enrollOperator(db, config, { email: 'platform-ops@example.invalid', password: 'Password!1', platformRole: 'ops_support' });
    const superB = await enrollOperator(db, config, { email: 'super-b@example.invalid', password: 'Password!1', grants: [{ workspaceId: wsB, role: 'super_admin' }] });
    const opA = await enrollOperator(db, config, { email: 'op-a@example.invalid', password: 'Password!1', grants: [{ workspaceId: wsA, role: 'operator' }] });
    const revA = await enrollOperator(db, config, { email: 'rev-a@example.invalid', password: 'Password!1', grants: [{ workspaceId: wsA, role: 'reviewer' }] });
    const supA = await enrollOperator(db, config, { email: 'sup-a@example.invalid', password: 'Password!1', grants: [{ workspaceId: wsA, role: 'support' }] });
    const finA = await enrollOperator(db, config, { email: 'fin-a@example.invalid', password: 'Password!1', grants: [{ workspaceId: wsA, role: 'finance' }] });
    const handler = await enrollOperator(db, config, { email: 'handler@example.invalid', password: 'Password!1', grants: [{ workspaceId: wsA, role: 'support' }], intakeRole: 'handler' });
    const reviewer = await enrollOperator(db, config, { email: 'reviewer@example.invalid', password: 'Password!1', grants: [{ workspaceId: wsA, role: 'support' }], intakeRole: 'reviewer' });

    const login = async (u, offsetMs = 0) => {
      const res = await sessions.login({ email: u.email, password: u.password, code: u.code(offsetMs) }, '127.0.0.1');
      const actor = await sessions.claims(res.token);
      assert.ok(actor);
      return actor;
    };
    const [aSuperA, aPlatformSuper, aPlatformOps, aSuperB, aOpA, aRevA, aSupA, aFinA, aHandler, aReviewer] = await Promise.all([
      login(superA), login(platformSuper), login(platformOps), login(superB), login(opA), login(revA), login(supA), login(finA), login(handler), login(reviewer),
    ]);

    // The previous policy permitted proposals, not single-actor execution. Verify the
    // upgrade against the real, unchanged grants of an operator and an intake handler.
    async function beforeDirect(actor) {
      return admin.$transaction(async tx => {
        const id = actor.opsUserId;
        await tx.$executeRaw`SELECT set_config('app.current_admin_user_id', ${id}, true)`;
        const rows = await tx.$queryRaw`SELECT * FROM public.admin_locked_grants(${id}::uuid) ORDER BY workspace_id`;
        const [intake] = await tx.$queryRaw`SELECT * FROM public.admin_intake_actor(${id}::uuid)`;
        const revisions = rows.map(g => [
          g.operator_revision, g.identity_revision, g.workspace_id, g.workspace_status_at,
          g.grant_revision, g.role, 'ops_support',
          g.role === 'operator' ? ['diagnose', 'quota.change'] : ['diagnose'], g.expires_at,
        ]);
        if (intake) revisions.push([intake.operator_revision, intake.identity_revision, intake.role, intake.expires_at]);
        return createHash('sha256').update(JSON.stringify(['admin-roles-v2', revisions])).digest('hex');
      });
    }
    const oldHandler = await beforeDirect(aHandler);
    assert.notEqual(await beforeDirect(aOpA), aOpA.authorizationVersion,
      'a previously proposal-only operator must sign in again before direct apply');
    assert.notEqual(oldHandler, aHandler.authorizationVersion,
      'the existing handler session cannot inherit direct approval');

    // 1. Direct single-actor document limits + workspace bytes quota
    const insp0 = await limits.inspect(aOpA, wsA);
    assert.equal(insp0.current.maxBytesPerWorkspace, '10485760');
    assert.equal(insp0.entitlement.maxBytesPerWorkspace, '104857600');
    assert.equal(insp0.configured.maxBytesPerWorkspace, '10485760');

    // Non-quota.change roles denied with zero engine writes
    for (const deniedActor of [aRevA, aSupA, aFinA, aSuperB]) {
      await assert.rejects(
        limits.applyDirect(deniedActor, wsA, {
          operationId: randomUUID(), expectedVersion: 1, maxPerWorkspace: 60, maxPerCompany: 25,
          maxBytesPerWorkspace: '52428800', reason: 'unauthorized', snapshot: insp0.snapshot,
        }),
        httpError(403, 'ADMIN_ACCESS_DENIED'),
      );
    }
    assert.equal(engineStub.state.postCalls, 0);

    // Exceeding entitlement bytes (200 MiB > 100 MiB) -> 403 ENTITLEMENT_REQUIRED
    await assert.rejects(
      limits.applyDirect(aOpA, wsA, {
        operationId: randomUUID(), expectedVersion: 1, maxPerWorkspace: 60, maxPerCompany: 25,
        maxBytesPerWorkspace: '209715200', reason: 'over ceiling', snapshot: insp0.snapshot,
      }),
      httpError(403, 'ENTITLEMENT_REQUIRED'),
    );
    assert.equal(engineStub.state.postCalls, 0);

    // Omitting bytes must not inherit a pre-existing setting above the signed ceiling.
    engineStub.state.maxBytesPerWorkspace = '209715200';
    const aboveCap = await limits.inspect(aOpA, wsA);
    for (const method of ['applyDirect', 'propose']) {
      await assert.rejects(limits[method](aOpA, wsA, {
        operationId: randomUUID(), expectedVersion: 1, maxPerWorkspace: 60, maxPerCompany: 25,
        reason: 'Count-only while above cap', snapshot: aboveCap.snapshot,
      }), httpError(403, 'ENTITLEMENT_REQUIRED'));
    }
    assert.equal(engineStub.state.postCalls, 0);
    engineStub.state.maxBytesPerWorkspace = '10485760';

    // Authorized operator applies directly (counts + 50 MiB bytes)
    const directOp1 = randomUUID();
    const resDirect = await limits.applyDirect(aOpA, wsA, {
      operationId: directOp1, expectedVersion: 1, maxPerWorkspace: 80, maxPerCompany: 30,
      maxBytesPerWorkspace: '52428800', reason: 'Direct contract upgrade', snapshot: insp0.snapshot,
    });
    assert.equal(resDirect.state, 'applied');
    assert.equal(engineStub.state.version, 2);
    assert.equal(engineStub.state.maxBytesPerWorkspace, '52428800');
    const [sqAfter] = await db.scoped(wsA, () => db.query(
      `SELECT max_documents_per_workspace, max_documents_per_company, max_bytes_per_workspace FROM public.workspace_storage_quota WHERE workspace_id=$1`, [wsA],
    ));
    assert.equal(sqAfter.max_documents_per_workspace, 80);
    assert.equal(sqAfter.max_documents_per_company, 30);
    assert.equal(String(sqAfter.max_bytes_per_workspace), '52428800');

    // Inconclusive engine failure leaves pending direct row -> reconcile WITHOUT re-sending write!
    const insp1 = await limits.inspect(aSuperA, wsA);
    engineStub.state.failNextPost = true;
    engineStub.state.applyBeforeFail = true; // Engine actually committed v3 before response dropped!
    const directOp2 = randomUUID();
    await assert.rejects(
      limits.applyDirect(aSuperA, wsA, {
        operationId: directOp2, expectedVersion: 2, maxPerWorkspace: 90, maxPerCompany: 35,
        maxBytesPerWorkspace: '62914560', reason: 'Lost ack test', snapshot: insp1.snapshot,
      }),
      httpError(503, 'DOCUMENT_RECEIPT_UNKNOWN'),
    );
    const postsAfterFail = engineStub.state.postCalls;
    // New direct apply blocked by RECONCILE_REQUIRED while pending row exists
    await assert.rejects(
      limits.applyDirect(aSuperA, wsA, {
        operationId: randomUUID(), expectedVersion: 2, maxPerWorkspace: 95, maxPerCompany: 35,
        maxBytesPerWorkspace: '62914560', reason: 'Another change', snapshot: insp1.snapshot,
      }),
      httpError(409, 'RECONCILE_REQUIRED'),
    );
    // Reconcile resolves pending row cleanly with ZERO extra engine POST calls!
    const rec = await limits.reconcile(aSuperA, wsA, directOp2);
    assert.equal(rec.state, 'applied');
    assert.equal(engineStub.state.postCalls, postsAfterFail);

    // Legacy two-person proposal still enforces requester !== reviewer!
    const insp2 = await limits.inspect(aOpA, wsA);
    const legOp = randomUUID();
    await limits.propose(aOpA, wsA, {
      operationId: legOp, expectedVersion: 3, maxPerWorkspace: 100, maxPerCompany: 40,
      maxBytesPerWorkspace: '73400320', reason: 'Legacy two-person', snapshot: insp2.snapshot,
    });
    await assert.rejects(limits.approve(aOpA, wsA, legOp), httpError(403));
    const legApproved = await limits.approve(aRevA, wsA, legOp);
    assert.equal(legApproved.state, 'applied');

    // 2. Enterprise onboarding: direct single-person initial vs dual-review transfer + owner self-activation
    const seedApplication = async (companyName, email, region, regNo) => {
      const ref = randomUUID();
      const reqId = randomUUID();
      const payload = encryptPii(config.intakeKeys, ref, JSON.stringify({ companyName, email, region, registrationNumber: regNo }), 'enterprise-intake:' + reqId);
      await db.scoped(wsA, async () => {
        await tenantWriter.query(`SELECT set_config('app.intake_request', $1, true)`, [reqId]);
        await tenantWriter.query(
          `INSERT INTO public.enterprise_application(reference, request_id, payload) VALUES ($1, $2, $3)`,
          [ref, reqId, payload],
        );
      }, tenantWriter);
      return ref;
    };

    const initRef = await seedApplication('Direct Init Corp', 'founder-init@example.invalid', 'SG', 'UEN-INIT-01');
    await apps.process(aHandler, initRef, { version: 1, requestId: randomUUID(), action: 'take', kind: 'initial' });
    // A new session can resume an existing review only when every original grant is unchanged.
    await db.query('UPDATE public.admin_application_review SET handler_revision=$1 WHERE reference=$2', [oldHandler,initRef]);
    assert.equal((await apps.process(aHandler, initRef)).handlerValid, true);
    const initEv = {
      legalName: 'Direct Init Corp', region: 'SG', registrationNumber: 'UEN-INIT-01',
      subjectProof: 'SUBJ-01', authorityProof: 'AUTH-01', acceptanceProof: 'ACC-01',
      successor: 'founder-init@example.invalid',
    };
    const approvedDirect = await apps.process(aHandler, initRef, {
      version: 2, requestId: randomUUID(), action: 'approve_direct', evidence: initEv, reason: '核实材料齐备直接通过',
    });
    assert.equal(approvedDirect.stage, 'approved');
    assert.equal(approvedDirect.version, 3);
    assert.equal(approvedDirect.history.at(-1).action, 'approve_direct');
    // Before clearance -> waiting & canReopen
    assert.equal(approvedDirect.execution.state, 'waiting');

    // Out-of-band clearance issued by service owner -> handler can now execute directly!
    await db.query(
      `INSERT INTO public.enterprise_execution_clearance(reference, review_version, service_reference, expires_at, approved_evidence)
       VALUES ($1, 3, $2, now() + interval '30 minutes', 'ignored-by-trigger')`,
      [initRef, 'svc-init-' + randomUUID()],
    );
    const readyDirect = await apps.process(aHandler, initRef);
    assert.equal(readyDirect.execution.state, 'ready');

    const executedDirect = await apps.process(aHandler, initRef, {
      version: 3, requestId: randomUUID(), action: 'execute', reason: '正式开通首次申请企业',
    });
    assert.equal(executedDirect.execution.state, 'completed');
    const createdWsId = executedDirect.execution.workspaceId;
    assert.ok(createdWsId);

    // Owner self-activation invariant preserved: user & membership MUST stay pending_activation with NULL password_hash!
    const [newOwner] = await db.scoped(createdWsId, () => db.query(
      `SELECT u.email, u.status AS user_status, u.password_hash, m.role, m.status AS member_status
       FROM public.membership m JOIN public.users u ON u.id = m.user_id WHERE m.workspace_id = $1`,
      [createdWsId],
    ));
    assert.equal(newOwner.email, 'founder-init@example.invalid');
    assert.equal(newOwner.user_status, 'pending_activation');
    assert.equal(newOwner.password_hash, null);
    assert.equal(newOwner.role, 'admin');
    assert.equal(newOwner.member_status, 'pending_activation');

    // High-sensitivity transfer MUST still reject approve_direct AND require separate reviewer!
    const transferRef = await seedApplication('Alpha Legal Co', 'member-a@example.invalid', 'CN', 'REG-ALPHA-01');
    await apps.process(aHandler, transferRef, { version: 1, requestId: randomUUID(), action: 'take', kind: 'transfer' });
    const transferEv = {
      legalName: 'Alpha Legal Co', region: 'CN', registrationNumber: 'REG-ALPHA-01',
      subjectProof: 'TSUBJ-01', authorityProof: 'TAUTH-01', acceptanceProof: 'TACC-01',
      initiatorProof: 'TINIT-01', successor: 'member-a@example.invalid', workspaceId: wsA,
    };
    await assert.rejects(
      apps.process(aHandler, transferRef, {
        version: 2, requestId: randomUUID(), action: 'approve_direct', evidence: transferEv, reason: '尝试跳过复核',
      }),
      httpError(403, 'ADMIN_ACCESS_DENIED'),
    );
    // Standard two-person transfer path still succeeds when reviewer !== handler
    await apps.process(aHandler, transferRef, { version: 2, requestId: randomUUID(), action: 'submit', evidence: transferEv });
    await assert.rejects(
      apps.process(aHandler, transferRef, { version: 3, requestId: randomUUID(), action: 'approve', reason: '自审应被拒' }),
      httpError(403, 'ADMIN_ACCESS_DENIED'),
    );
    const trApproved = await apps.process(aReviewer, transferRef, { version: 3, requestId: randomUUID(), action: 'approve', reason: '独立复核通过' });
    assert.equal(trApproved.stage, 'approved');

    // Disputed subject blocks approve_direct on another initial application!
    const dispRef = await seedApplication('Disputed Co', 'disp1@example.invalid', 'US', 'EIN-DISP-99');
    await apps.process(aHandler, dispRef, { version: 1, requestId: randomUUID(), action: 'take', kind: 'initial' });
    await apps.process(aHandler, dispRef, { version: 2, requestId: randomUUID(), action: 'flag', reason: '存在权属争议' });
    const dupDispRef = await seedApplication('Disputed Co', 'disp2@example.invalid', 'US', 'EIN-DISP-99');
    await apps.process(aHandler, dupDispRef, { version: 1, requestId: randomUUID(), action: 'take', kind: 'initial' });
    await assert.rejects(
      apps.process(aHandler, dupDispRef, {
        version: 2, requestId: randomUUID(), action: 'approve_direct',
        evidence: {
          legalName: 'Disputed Co', region: 'US', registrationNumber: 'EIN-DISP-99',
          subjectProof: 'DSUB-1', authorityProof: 'DAUT-1', acceptanceProof: 'DACC-1',
          successor: 'disp2@example.invalid',
        },
        reason: '尝试绕过争议',
      }),
      httpError(409, 'ENTERPRISE_REVIEW_CONFLICT'),
    );

    // 3. Workspace Detail, One-Click Diagnose, and High-Risk Status Toggle via signed loopback bridge
    // A supplement clears approval evidence. The latest verified subject still identifies
    // the company being disputed, including after a direct decision supersedes a proposal.
    for (const mode of ['direct', 'missing', 'replaced', 'reviewed']) {
      const label = 'UEN-CORRECT-' + mode.toUpperCase();
      const raw = 'UEN-ORIGINAL-' + mode.toUpperCase();
      const evidence = { ...initEv, legalName: 'Corrected ' + mode, registrationNumber: label,
        successor: 'change-' + mode + '@example.invalid' };
      const ref = await seedApplication(evidence.legalName, evidence.successor, mode === 'missing' ? null : 'SG',
        mode === 'missing' ? null : raw);
      const decide = (who, version, action, extra = {}) =>
        apps.process(who, ref, { version, requestId: randomUUID(), action, ...extra });
      let state = await decide(aHandler, 1, 'take', { kind: 'initial' });
      if (mode === 'replaced') {
        state = await decide(aHandler, state.version, 'submit', { evidence: { ...evidence, registrationNumber: raw } });
        state = await decide(aReviewer, state.version, 'return', { reason: '登记号待更正' });
      }
      if (mode === 'reviewed') {
        state = await decide(aHandler, state.version, 'submit', { evidence });
        state = await decide(aReviewer, state.version, 'approve', { reason: '复核更正后的登记号' });
      } else {
        state = await decide(aHandler, state.version, 'approve_direct', { evidence, reason: '核实更正后的登记号' });
      }
      const subject = async () => (await db.query(
        'SELECT subject_key FROM public.admin_application_review WHERE reference=$1', [ref]))[0].subject_key;
      const verifiedKey = await subject();
      assert.ok(verifiedKey);
      state = await decide(aHandler, state.version, 'reopen', { reason: '等待最新补件' });
      const reqId = randomUUID();
      await db.scoped(wsA, async () => {
        await tenantWriter.query("SELECT set_config('app.intake_reference',$1,true)", [ref]);
        const payload = encryptPii(config.intakeKeys, ref, '合成补件', 'enterprise-supplement:' + reqId);
        await tenantWriter.query('INSERT INTO enterprise_supplement(id,reference,request_id,payload) VALUES ($1,$2,$3,$4)',
          [randomUUID(), ref, reqId, payload]);
      }, tenantWriter);
      assert.equal(await subject(), null);
      const after = await apps.process(aHandler, ref);
      assert.equal(after.version, state.version + 1);
      assert.equal(after.evidence, null);
      await decide(aHandler, after.version, 'flag', { reason: '补件需独立核验' });
      assert.equal((await subject()) === verifiedKey, true, 'dispute must bind to the corrected subject: ' + mode);
      const duplicate = await seedApplication(evidence.legalName, evidence.successor, 'SG', label);
      await apps.process(aHandler, duplicate, { version: 1, requestId: randomUUID(), action: 'take', kind: 'initial' });
      await assert.rejects(apps.process(aHandler, duplicate, { version: 2, requestId: randomUUID(),
        action: 'approve_direct', evidence, reason: '核实相同主体' }), httpError(409, 'ENTERPRISE_REVIEW_CONFLICT'));
      assert.equal((await apps.process(aHandler, duplicate)).stage, 'reviewing');
      const different = await seedApplication('Different ' + mode, 'different-' + mode + '@example.invalid', 'SG', raw);
      await apps.process(aHandler, different, { version: 1, requestId: randomUUID(), action: 'take', kind: 'initial' });
      const unrelated = await apps.process(aHandler, different, { version: 2, requestId: randomUUID(), action: 'approve_direct',
        evidence: { ...evidence, registrationNumber: raw, legalName: 'Different ' + mode, successor: 'different-' + mode + '@example.invalid' },
        reason: '核实不同的企业主体' });
      assert.equal(unrelated.stage, 'approved');
    }

    // Releasing a dispute only permits a fresh submission. Changing the category or
    // assigning the application again cannot turn the review into self-approval.
    for (const priorKind of ['initial', 'dispute']) {
      const evidence = { ...initEv, legalName: 'Resolve ' + priorKind,
        registrationNumber: 'UEN-RELEASE-' + priorKind.toUpperCase(),
        successor: 'resolve-' + priorKind + '@example.invalid' };
      const ref = await seedApplication(evidence.legalName, evidence.successor, evidence.region, evidence.registrationNumber);
      const step = (who, version, action, extra = {}) =>
        apps.process(who, ref, { version, requestId: randomUUID(), action, ...extra });
      await step(aHandler, 1, 'take', { kind: priorKind });
      await step(aHandler, 2, 'flag', { reason: '主体材料须复核' });
      await step(aHandler, 3, 'request_resolution', { reason: '已补齐主体材料' });
      const released = await step(aReviewer, 4, 'resolve', { reason: '解除争议，另行核实申请' });
      assert.equal(released.stage, 'reviewing');
      const review = priorKind === 'initial' ? released : await step(aHandler, 5, 'take', { kind: 'initial' });
      await assert.rejects(step(aHandler, review.version, 'approve_direct', { evidence, reason: '核实初次开通' }),
        httpError(403, 'ADMIN_ACCESS_DENIED'));
      const unchanged = await apps.process(aHandler, ref);
      assert.equal(unchanged.version, review.version);
      assert.equal(unchanged.evidence, null);
      const submitted = await step(aHandler, review.version, 'submit', { evidence });
      assert.equal(submitted.stage, 'pending_review');
      const confirmed = await step(aReviewer, submitted.version, 'approve', { reason: '独立复核新提交的资料' });
      assert.equal(confirmed.stage, 'approved');
      await db.query(
        `INSERT INTO public.enterprise_execution_clearance(reference,review_version,service_reference,expires_at,approved_evidence)
         VALUES ($1,$2,$3,now()+interval '30 minutes','ignored-by-trigger')`,
        [ref, confirmed.version, 'svc-released-' + randomUUID()],
      );
      assert.equal((await apps.process(aHandler, ref)).execution.state, 'waiting');
      assert.equal((await apps.process(aReviewer, ref)).execution.state, 'ready');
      const done = await step(aReviewer, confirmed.version, 'execute', { reason: '独立经办后开通' });
      assert.equal(done.execution.state, 'completed');
    }
    // The category selected when taking a case matters even without a separate flag.
    // A repeated ordinary intake is the positive control for the same sequence.
    for (const priorKind of ['initial', 'dispute', 'transfer', 'recovery', 'legacy']) {
      const evidence = { ...initEv, legalName: 'Intake ' + priorKind,
        registrationNumber: 'UEN-CLASS-' + priorKind.toUpperCase(),
        successor: 'intake-' + priorKind + '@example.invalid' };
      const ref = await seedApplication(evidence.legalName, evidence.successor, evidence.region, evidence.registrationNumber);
      const step = (who, version, action, extra = {}) =>
        apps.process(who, ref, { version, requestId: randomUUID(), action, ...extra });
      if (priorKind === 'legacy') {
        // Existing reclassified record. Its only historical category is in the encrypted receipt.
        const requestId = randomUUID();
        const content = encryptPii(config.intakeKeys, ref,
          JSON.stringify({ version: 1, requestId, action: 'take', kind: 'dispute' }), 'review-action:' + requestId);
        await db.query(`INSERT INTO public.admin_application_audit(reference,actor_id,action,version,request_id,content)
          VALUES ($1,$2,'take',2,$3,$4)`, [ref, aHandler.opsUserId, requestId, content]);
        await db.query(`UPDATE public.admin_application_review SET stage='reviewing', version=2, handler_id=$2,
          handler_revision=$3 WHERE reference=$1`, [ref, aHandler.opsUserId, oldHandler]);
      } else {
        await step(aHandler, 1, 'take', { kind: priorKind });
      }
      const current = await step(aHandler, 2, 'take', { kind: 'initial' });
      assert.equal(current.kind, 'initial');
      assert.deepEqual(current.history.map(h => h.action), ['take', 'take']);
      const [stored] = await db.query(
        'SELECT independent_review_required FROM public.admin_application_review WHERE reference=$1', [ref]);
      assert.equal(stored.independent_review_required, ['dispute', 'transfer', 'recovery'].includes(priorKind));
      assert.equal(current.independentReviewRequired, priorKind !== 'initial');
      const approve = () => step(aHandler, current.version, 'approve_direct', { evidence, reason: '核实企业资料' });
      if (priorKind === 'initial') {
        assert.equal((await approve()).stage, 'approved');
        continue;
      }
      await assert.rejects(approve(), httpError(403, 'ADMIN_ACCESS_DENIED'), priorKind);
      const after = await apps.process(aHandler, ref);
      assert.equal(after.version, current.version);
      assert.equal(after.evidence, null);
      const proposal = await step(aHandler, after.version, 'submit', { evidence });
      const approved = await step(aReviewer, proposal.version, 'approve', { reason: '独立核实重新分类的申请' });
      await db.query(
        `INSERT INTO public.enterprise_execution_clearance(reference,review_version,service_reference,expires_at,approved_evidence)
         VALUES ($1,$2,$3,now()+interval '30 minutes','ignored-by-trigger')`,
        [ref, approved.version, 'svc-reclassified-' + randomUUID()],
      );
      await assert.rejects(step(aHandler, approved.version, 'execute', { reason: '经办人申请开通' }),
        httpError(403, 'ADMIN_ACCESS_DENIED'));
      assert.equal((await apps.process(aReviewer, ref)).execution.state, 'ready');
      const done = await step(aReviewer, approved.version, 'execute', { reason: '复核后开通' });
      assert.equal(done.execution.state, 'completed');
      assert.equal(done.history.at(-1).actorId, aReviewer.opsUserId);
    }
    const beforeCalls = bridgeCalls;
    // Finance and cross-workspace super_admin denied on ALL workspace ops with ZERO bridge calls!
    for (const denied of [aFinA, aSuperB]) {
      await assert.rejects(wsOps.detail(denied, wsA), httpError(403, 'ADMIN_ACCESS_DENIED'));
      await assert.rejects(wsOps.diagnose(denied, wsA), httpError(403, 'ADMIN_ACCESS_DENIED'));
      await assert.rejects(wsOps.updateStatus(denied, wsA, { status: 'ACTIVE' }), httpError(403, 'ADMIN_ACCESS_DENIED'));
    }
    assert.equal(bridgeCalls, beforeCalls);

    // Operator / support can read detail & diagnose, CANNOT change status!
    const opDetail = await wsOps.detail(aOpA, wsA);
    assert.equal(opDetail.data.workspace.status, 'ACTIVE');
    assert.deepEqual(Object.keys(opDetail.data.memberSummary).sort(), ['active', 'pendingActivation', 'total']);
    assert.ok(opDetail.data.memberSummary.total > 0);
    assert.ok(!Object.hasOwn(opDetail.data, 'members'));
    assert.doesNotMatch(JSON.stringify(opDetail), /@|"(?:userId|email|userStatus|members|updatedBy|statusUpdatedBy)"/i);
    const opDiag = await wsOps.diagnose(aSupA, wsA);
    assert.equal(opDiag.data.workspaceId, wsA);
    assert.ok(opDiag.data.checks.length >= 5);
    assert.equal(opDiag.data.summary.unpublishedOutboxCount, 1);
    assert.equal(opDiag.data.summary.parkedOutboxCount, 2);
    assert.equal(opDiag.data.checks.find(c => c.key === 'outbox').status, 'error');
    const diagnosisRecords = () => db.scoped(wsA, () => db.query(
      "SELECT actor_id,detail FROM public.admin_support_audit WHERE workspace_id=$1 AND action='workspace.diagnose' ORDER BY at",
      [wsA]));
    const audit = (actor, response) => ({
      actor_id: actor.opsUserId,
      detail: { checkedAt: response.data.checkedAt, checks: response.data.checks.map(({key,status}) => ({key,status})) },
    });
    assert.deepEqual(await diagnosisRecords(), [audit(aSupA, opDiag)]);
    const saveOutbox = fakeOps.outboxCounts;
    fakeOps.outboxCounts = async () => { throw new Error('synthetic unavailable event summary'); };
    const partial = await wsOps.diagnose(aOpA, wsA);
    fakeOps.outboxCounts = saveOutbox;
    assert.equal(partial.data.summary.unpublishedOutboxCount, null);
    assert.equal(partial.data.checks.find(c => c.key === 'outbox').status, 'unknown');
    assert.deepEqual(await diagnosisRecords(), [audit(aSupA, opDiag), audit(aOpA, partial)]);
    const reviewed = await evidence.audit(aSuperA, wsA, 'workspace.diagnose');
    assert.equal(reviewed.items.filter(i => i.action === 'workspace.diagnose').length, 2);
    for (const [actor, response] of [[aSupA, opDiag], [aOpA, partial]]) {
      const found = reviewed.items.find(i => i.actorId === actor.opsUserId);
      const totals = { ok: 0, warn: 0, error: 0, unknown: 0 };
      for (const item of response.data.checks) totals[item.status]++;
      assert.deepEqual(found.summary, totals);
    }
    const callsBeforeDeniedWrite = bridgeCalls;
    await assert.rejects(
      wsOps.updateStatus(aOpA, wsA, {
        status: 'DISABLED',
        confirmation: { targetId: wsA, targetLabel: 'Alpha Space', consequence: workspaceStatusConsequence('DISABLED', 'Alpha Space'), confirmed: true },
      }),
      httpError(403, 'ADMIN_ACCESS_DENIED'),
    );
    assert.equal(bridgeCalls, callsBeforeDeniedWrite);

    // Super admin DISABLED without confirmation or wrong consequence -> 400 HIGH_RISK_CONFIRMATION_REQUIRED (0 bridge calls)
    await assert.rejects(wsOps.updateStatus(aSuperA, wsA, { status: 'DISABLED' }), httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'));
    await assert.rejects(wsOps.updateStatus(aSuperA, wsA, {
      status: 'DISABLED', confirmation: { targetId: wsA, targetLabel: ' ', confirmed: true,
        consequence: workspaceStatusConsequence('DISABLED', ' ') },
    }), httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'));
    await assert.rejects(wsOps.updateStatus(aSuperA, wsA, {
      status: 'DISABLED', confirmation: { targetId: wsA, targetLabel: 'Earlier name', confirmed: true,
        consequence: workspaceStatusConsequence('DISABLED', 'Earlier name') },
    }), httpError(409, 'WORKSPACE_CONFIRMATION_CHANGED'));
    assert.equal(bridgeCalls, callsBeforeDeniedWrite);
    await assert.rejects(
      wsOps.updateStatus(aSuperA, wsA, {
        status: 'DISABLED',
        confirmation: { targetId: wsA, targetLabel: 'Alpha Space', consequence: '错误后果', confirmed: true },
      }),
      httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'),
    );
    await assert.rejects(
      wsOps.updateStatus(aSuperA, wsA, { status: 'ACTIVE', note: 'PURGED' }),
      httpError(400, 'INVALID_WORKSPACE_STATUS_INPUT'),
    );
    assert.equal(bridgeCalls, callsBeforeDeniedWrite);

    // Super admin DISABLED with exact server-derived confirmation -> succeeds, revokes session & authorization, writes sanitized audit!
    const disRes = await wsOps.updateStatus(aSuperA, wsA, {
      status: 'DISABLED',
      note: '合规核查临时停用',
      confirmation: {
        targetId: wsA,
        targetLabel: 'Alpha Space',
        consequence: workspaceStatusConsequence('DISABLED', 'Alpha Space'),
        confirmed: true,
      },
    });
    assert.equal(disRes.data.workspace.status, 'DISABLED');
    const [wsRow] = await db.scoped(wsA, () => db.query(`SELECT status FROM public.workspace WHERE id=$1`, [wsA]));
    const [regRow] = await db.scoped(wsA, () => db.query(`SELECT enabled FROM public.workspace_registry WHERE workspace_id=$1`, [wsA]));
    const [sessRow] = await db.scoped(wsA, () => db.query(`SELECT revoked_at FROM public.session WHERE jti=$1`, [sessJtiA]));
    const [authRow] = await db.scoped(wsA, () => db.query(`SELECT state FROM public.campaign_execution_authorization WHERE id=$1`, [authIdA]));
    assert.equal(wsRow.status, 'DISABLED');
    assert.equal(regRow.enabled, false);
    assert.ok(sessRow.revoked_at);
    assert.equal(authRow.state, 'REVOKED');

    // Disabling wsA updates workspace.status_updated_at & drops wsA from admin_locked_grants -> existing workspace session immediately invalidates!
    await assert.rejects(evidence.audit(aSuperA, wsA, 'workspace.status'), httpError(401, 'ADMIN_SESSION_INVALID'));

    // Platform ops_support CANNOT list/manage workspaces (platform.workspaces.manage is super_admin ONLY).
    await assert.rejects(wsOps.list(aPlatformOps), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(wsOps.detail(aPlatformOps, wsA), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(wsOps.updateStatus(aPlatformOps, wsA, { status: 'ACTIVE' }), httpError(403, 'ADMIN_ACCESS_DENIED'));

    // Platform super_admin CAN list all workspaces (including DISABLED), inspect wsA, and re-enable wsA to ACTIVE!
    const allWs = await wsOps.list(aPlatformSuper);
    assert.ok(allWs.data.workspaces.some(w => w.id === wsA && w.status === 'DISABLED'));
    assert.ok(allWs.data.workspaces.every(w => Object.keys(w).sort().join(',') === 'id,name,status'));
    const disDetail = await wsOps.detail(aPlatformSuper, wsA);
    assert.equal(disDetail.data.workspace.status, 'DISABLED');
    const actRes = await wsOps.updateStatus(aPlatformSuper, wsA, { status: 'ACTIVE', note: '核查完成恢复启用' });
    assert.equal(actRes.data.workspace.status, 'ACTIVE');

    // Fresh login for workspace super_admin succeeds after re-enable and reads sanitized audit with NO free-text leak!
    const aSuperAFresh = await login(superA, 30_000);
    const auditView = await evidence.audit(aSuperAFresh, wsA, 'workspace.status');
    assert.ok(auditView.items.some(i => i.action === 'workspace.status' && i.summary.status === 'DISABLED'));
    assert.ok(auditView.items.some(i => i.action === 'workspace.status' && i.summary.status === 'ACTIVE'));
    assert.ok(!JSON.stringify(auditView).includes('合规核查临时停用'));

    // Malformed bridge payload -> 502 ADMIN_BRIDGE_INVALID_RESPONSE
    corruptNextBridge = true;
    await assert.rejects(wsOps.detail(aSuperAFresh, wsA), httpError(502, 'ADMIN_BRIDGE_INVALID_RESPONSE'));
  } finally {
    await engineStub.close();
    await new Promise(resolve => bridgeServer.close(resolve));
  }
});
