// Exercise PR 02 end-to-end against isolated PostgreSQL 18:
// - two-phase low-lock platform_role migration + constraint + revision trigger
// - explicit platform authorization isolation (super_admin / ops_support vs workspace-only / finance / intake)
// - restricted loopback internal bridge protocol (signature, action, method, path, body digest, jti replay, non-loopback)
// - cooperation intents list, followup update, ERASED immutability, preview drift, high-risk confirmation,
//   atomic PII + auth_throttle + audit_log erasure, rollback on audit failure, and post-erase replay safety.
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { api, createEmployeeFixture, migration } from './employee-postgres-fixture.mjs';

const { NestFactory } = api('@nestjs/core');
const { Module } = api('@nestjs/common');
const express = api('express');
const { EncryptJWT } = api('jose');
const argon2 = api('argon2');
const { TOTP } = api('otpauth');

const { AdminAccessService } = api('./dist/admin/access.service.js');
const { AdminBridgeClient } = api('./dist/admin/admin-bridge.client.js');
const { readAdminConfig } = api('./dist/admin/admin-config.js');
const { AdminCooperationService, expectedEraseConsequence } = api('./dist/admin/cooperation.service.js');
const { AdminSessionService } = api('./dist/admin/session.service.js');
const { AdminSupportService } = api('./dist/admin/support.service.js');
const { AdminBridgeCooperationController } = api('./dist/admin-bridge/admin-bridge-cooperation.controller.js');
const { AdminBridgeGuard } = api('./dist/admin-bridge/admin-bridge.guard.js');
const { CooperationIntentService } = api('./dist/cooperation/cooperation.service.js');
const {
  ADMIN_BRIDGE_HEADER,
  isLoopbackRemoteAddress,
  signBridgeToken,
  stableJson,
} = api('./dist/shared/admin-bridge-protocol.js');
const { AuditService } = api('./dist/shared/audit.service.js');
const { AuthThrottleService } = api('./dist/shared/auth-throttle.service.js');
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

test('admin cooperation intents enforce explicit platform role, loopback signed bridge, followup persistence and atomic erasure', async () => {
  const db = createEmployeeFixture();
  // Prepare strictly before our two-phase platform_role migrations so we verify real upgrade safety.
  const { owner, app, admin } = await db.prepareDatabase('20261228190000_admin_platform_role');
  await owner.query(`
    GRANT EXECUTE ON FUNCTION public.admin_intake_actor(uuid), public.admin_intake_source(uuid),
      public.admin_intake_target(uuid,text,text) TO gain_saas_admin;
    GRANT SELECT, UPDATE(stage,kind,version,handler_id,handler_revision,evidence,reason,subject_key,target_workspace_id,target_revision,updated_at)
      ON public.admin_application_review TO gain_saas_admin;
    GRANT SELECT, INSERT ON public.admin_application_audit TO gain_saas_admin`);

  const wsA = randomUUID();
  await db.scoped(wsA, async () => {
    await db.query(`INSERT INTO public.workspace(id, name, onboarding_company_id, onboarding_completed_at, updated_at)
      VALUES ($1, 'Alpha Corp', gen_random_uuid(), now(), now())`, [wsA]);
  });

  // Apply the two-phase platform_role migrations in sequence.
  await owner.query(migration('20261228190000_admin_platform_role'));
  await owner.query(migration('20261228190100_validate_admin_platform_role'));

  // Verify constraint is validated and rejects invalid platform_role or mismatched expiry pair.
  const constraints = await db.query(`
    SELECT conname, convalidated, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'public.admin_identity'::regclass AND conname = 'platform_grant_pair'`);
  assert.equal(constraints.length, 1);
  assert.equal(constraints[0].convalidated, true);
  assert.match(constraints[0].def, /'super_admin'/);
  assert.match(constraints[0].def, /'ops_support'/);

  const badOps = randomUUID();
  await db.query(`INSERT INTO public.ops_user(id, email, password_hash, status) VALUES ($1, 'bad-plat@example.invalid', 'h', 'active')`, [badOps]);
  await assert.rejects(
    db.query(`INSERT INTO public.admin_identity(ops_user_id, factor_jwe, platform_role, platform_expires_at)
      VALUES ($1, 'dummy', 'finance', now() + interval '1 hour')`, [badOps]),
    /platform_grant_pair/,
  );
  await assert.rejects(
    db.query(`INSERT INTO public.admin_identity(ops_user_id, factor_jwe, platform_role, platform_expires_at)
      VALUES ($1, 'dummy', 'ops_support', NULL)`, [badOps]),
    /platform_grant_pair/,
  );

  // Verify admin_platform_actor is NOT granted to PUBLIC or gain_saas_app, and verify AdminDatabase checks it when bridge enabled.
  const [privBefore] = await db.query(`
    SELECT has_function_privilege('gain_saas_app', 'public.admin_platform_actor(uuid)', 'EXECUTE') AS app_exec,
           has_function_privilege('gain_saas_admin', 'public.admin_platform_actor(uuid)', 'EXECUTE') AS admin_exec`);
  assert.deepEqual(privBefore, { app_exec: false, admin_exec: false });

  await owner.query(`GRANT EXECUTE ON FUNCTION public.admin_platform_actor(uuid) TO gain_saas_admin`);

  const signingKey = randomBytes(32);
  const factorKey = randomBytes(32);
  const bridgeSecret = randomBytes(32);
  const bridgeSecretB64 = bridgeSecret.toString('base64url');
  const sessionSecret = randomBytes(32).toString('hex');

  // Verify readAdminConfig rejects non-loopback bridge origin, partial config, or reused keys.
  const baseEnv = {
    NODE_ENV: 'test',
    ADMIN_ENABLED: 'true',
    ADMIN_ORIGIN: 'http://127.0.0.1:18448',
    ADMIN_DATABASE_URL: 'postgresql://gain_saas_admin@127.0.0.1:5432/test',
    ADMIN_SIGNING_KEY: signingKey.toString('base64url'),
    ADMIN_FACTOR_KEY: factorKey.toString('base64url'),
  };
  assert.throws(() => readAdminConfig({ ...baseEnv, ADMIN_INTERNAL_BRIDGE_ORIGIN: 'http://127.0.0.1:4020' }));
  assert.throws(() => readAdminConfig({
    ...baseEnv,
    ADMIN_INTERNAL_BRIDGE_ORIGIN: 'https://example.invalid',
    ADMIN_INTERNAL_BRIDGE_SECRET: bridgeSecretB64,
  }));
  assert.throws(() => readAdminConfig({
    ...baseEnv,
    ADMIN_INTERNAL_BRIDGE_ORIGIN: 'http://127.0.0.1:4020',
    ADMIN_INTERNAL_BRIDGE_SECRET: signingKey.toString('base64url'),
  }));
  assert.equal(isLoopbackRemoteAddress('127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('::1'), true);
  assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('10.0.0.8'), false);
  assert.equal(isLoopbackRemoteAddress('203.0.113.10'), false);

  // Spin up the real loopback AdminBridgeCooperationController + AdminBridgeGuard + CooperationIntentService on 127.0.0.1:0.
  let bridgeHits = 0;
  const mockAppConfig = {
    NODE_ENV: 'test',
    SESSION_SECRET: sessionSecret,
    ADMIN_INTERNAL_BRIDGE_SECRET: bridgeSecretB64,
  };
  class BridgeTestModule {}
  Module({
    controllers: [AdminBridgeCooperationController],
    providers: [
      { provide: APP_CONFIG, useValue: mockAppConfig },
      { provide: PrismaService, useValue: app },
      AuthThrottleService,
      AuditService,
      CooperationIntentService,
      AdminBridgeGuard,
    ],
  })(BridgeTestModule);

  const nestApp = await NestFactory.create(BridgeTestModule, { logger: false, bodyParser: false });
  nestApp.useGlobalFilters(new GlobalHttpExceptionFilter());
  const expressApp = nestApp.getHttpAdapter().getInstance();
  expressApp.use((_req, _res, next) => {
    bridgeHits++;
    next();
  });
  expressApp.use(express.json({ limit: '1mb' }));
  await nestApp.listen(0, '127.0.0.1');
  const { port } = nestApp.getHttpServer().address();
  const bridgeOrigin = `http://127.0.0.1:${port}`;

  try {
    const config = {
      origin: 'http://127.0.0.1:18448',
      databaseUrl: 'unused',
      signingKey,
      factorKey,
      intakeKeys: parsePiiKeyring(undefined, randomBytes(32).toString('base64url')),
      enterpriseExecution: false,
      internalBridge: { origin: bridgeOrigin, secret: bridgeSecret },
    };

    // Re-verify AdminDatabase with internalBridge & intakeKeys enabled, AND confirm cooperation_intent
    // is strictly enforced in protected isolation checks (P2-01).
    admin.config.internalBridge = config.internalBridge;
    admin.config.intakeKeys = config.intakeKeys;
    await admin.verify();
    await owner.query(`GRANT SELECT ON public.cooperation_intent TO gain_saas_admin`);
    try {
      await assert.rejects(admin.verify(), /Invalid admin database permissions/);
    } finally {
      await owner.query(`REVOKE ALL ON public.cooperation_intent FROM gain_saas_admin`);
    }
    await admin.verify();

    // Enroll test accounts: platformSuper, platformSuper2, platformOps (platform-only), wsSuperOnly, financeOnly, intakeOnly.
    const platformSuper = await enrollOperator(db, config, {
      email: 'plat-super@example.invalid', password: 'PlatSuperPassword!1',
      grants: [{ workspaceId: wsA, role: 'super_admin' }],
      platformRole: 'super_admin',
    });
    const platformSuper2 = await enrollOperator(db, config, {
      email: 'plat-super-2@example.invalid', password: 'PlatSuperPassword!2',
      platformRole: 'super_admin',
    });
    const platformOps = await enrollOperator(db, config, {
      email: 'plat-ops@example.invalid', password: 'PlatOpsPassword!1',
      platformRole: 'ops_support',
    });
    const wsSuperOnly = await enrollOperator(db, config, {
      email: 'ws-super-only@example.invalid', password: 'WsSuperPassword!1',
      grants: [{ workspaceId: wsA, role: 'super_admin' }],
    });
    const financeOnly = await enrollOperator(db, config, {
      email: 'finance-only@example.invalid', password: 'FinancePassword!1',
      grants: [{ workspaceId: wsA, role: 'finance' }],
    });
    const intakeOnly = await enrollOperator(db, config, {
      email: 'intake-only@example.invalid', password: 'IntakePassword!1',
      intakeRole: 'handler',
    });

    const access = new AdminAccessService(config);
    const sessions = new AdminSessionService(config, admin, access);
    await sessions.onModuleInit();
    const bridgeClient = new AdminBridgeClient(config);
    const cooperation = new AdminCooperationService(config, admin, access, bridgeClient);
    const support = new AdminSupportService(admin, access);

    const loginAs = async (user, offsetMs = 0) => {
      const res = await sessions.login({ email: user.email, password: user.password, code: user.code(offsetMs) }, '127.0.0.1');
      const actor = await sessions.claims(res.token);
      assert.ok(actor);
      return { actor, data: res.data, token: res.token };
    };

    const superSess = await loginAs(platformSuper);
    const super2Sess = await loginAs(platformSuper2);
    const opsSess = await loginAs(platformOps);
    const wsSuperSess = await loginAs(wsSuperOnly);
    const financeSess = await loginAs(financeOnly);
    const intakeSess = await loginAs(intakeOnly);

    assert.equal(superSess.data.platformRole, 'super_admin');
    assert.ok(superSess.data.platformActions.includes('platform.cooperation.erase'));
    assert.equal(opsSess.data.platformRole, 'ops_support');
    assert.deepEqual(opsSess.data.workspaces, []);
    assert.ok(!opsSess.data.platformActions.includes('platform.cooperation.erase'));
    assert.equal(wsSuperSess.data.platformRole, undefined);
    assert.equal(financeSess.data.platformRole, undefined);
    assert.equal(intakeSess.data.intakeRole, 'handler');
    assert.equal(intakeSess.data.platformRole, undefined);

    // 1. Direct bridge security counterexamples.
    const noTokenRes = await fetch(`${bridgeOrigin}/api/internal/admin-bridge/cooperation-intents`);
    assert.equal(noTokenRes.status, 401);

    const wrongKeyToken = await signBridgeToken({
      secret: randomBytes(32),
      actorId: platformSuper.opsUserId,
      action: 'cooperation.list',
      method: 'GET',
      path: '/api/internal/admin-bridge/cooperation-intents',
    });
    const wrongKeyRes = await fetch(`${bridgeOrigin}/api/internal/admin-bridge/cooperation-intents`, {
      headers: { [ADMIN_BRIDGE_HEADER]: wrongKeyToken.token },
    });
    assert.equal(wrongKeyRes.status, 401);

    // Action mismatch: token signed for cooperation.list sent to erase/preview.
    const wrongActionToken = await signBridgeToken({
      secret: bridgeSecret,
      actorId: platformSuper.opsUserId,
      action: 'cooperation.list',
      method: 'POST',
      path: '/api/internal/admin-bridge/cooperation-intents/erase/preview',
      body: { email: 'erase-target@example.invalid' },
    });
    const wrongActionRes = await fetch(`${bridgeOrigin}/api/internal/admin-bridge/cooperation-intents/erase/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ADMIN_BRIDGE_HEADER]: wrongActionToken.token },
      body: stableJson({ email: 'erase-target@example.invalid' }),
    });
    assert.equal(wrongActionRes.status, 401);

    // Tampered body digest.
    const bodyToken = await signBridgeToken({
      secret: bridgeSecret,
      actorId: platformSuper.opsUserId,
      action: 'cooperation.erase.preview',
      method: 'POST',
      path: '/api/internal/admin-bridge/cooperation-intents/erase/preview',
      body: { email: 'a@example.invalid' },
    });
    const tamperedBodyRes = await fetch(`${bridgeOrigin}/api/internal/admin-bridge/cooperation-intents/erase/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [ADMIN_BRIDGE_HEADER]: bodyToken.token },
      body: stableJson({ email: 'b@example.invalid' }),
    });
    assert.equal(tamperedBodyRes.status, 401);

    // Replay jti protection.
    const validListToken = await signBridgeToken({
      secret: bridgeSecret,
      actorId: platformSuper.opsUserId,
      action: 'cooperation.list',
      method: 'GET',
      path: '/api/internal/admin-bridge/cooperation-intents',
    });
    const firstListRes = await fetch(`${bridgeOrigin}/api/internal/admin-bridge/cooperation-intents`, {
      headers: { [ADMIN_BRIDGE_HEADER]: validListToken.token },
    });
    assert.equal(firstListRes.status, 200);
    const replayListRes = await fetch(`${bridgeOrigin}/api/internal/admin-bridge/cooperation-intents`, {
      headers: { [ADMIN_BRIDGE_HEADER]: validListToken.token },
    });
    assert.equal(replayListRes.status, 401);

    // Unconfigured bridge fails closed with 503.
    const disabledClient = new AdminBridgeClient({ ...config, internalBridge: null });
    await assert.rejects(
      disabledClient.request({
        actorId: platformSuper.opsUserId,
        action: 'cooperation.list',
        method: 'GET',
        path: '/api/internal/admin-bridge/cooperation-intents',
      }),
      httpError(503, 'ADMIN_BRIDGE_NOT_CONFIGURED'),
    );

    // Seed synthetic cooperation_intent records & real HMAC auth_throttle key.
    const emailThrottleKeyFor = (email) =>
      `coop-intent:email:daily:${createHmac('sha256', sessionSecret).update(`email:${email}`).digest('hex')}`;

    const [intentEmail] = await db.query(
      `INSERT INTO public.cooperation_intent(name, email, company, contact, industry, region, message, source, status, updated_at)
       VALUES ('合成联系人甲', 'erase-target@example.invalid', '合成公司甲', '电话 10001', '制造', '华东', '咨询合作', 'website', 'NEW', now())
       RETURNING id`,
    );
    const [intentContact] = await db.query(
      `INSERT INTO public.cooperation_intent(name, email, company, contact, industry, region, message, source, status, updated_at)
       VALUES ('合成联系人乙', 'sender-other@example.invalid', '合成公司乙', '抄送邮箱 erase-target@example.invalid 谢谢', '电子', '华南', '补充咨询', 'website', 'NEW', now())
       RETURNING id`,
    );
    const [intentSimilar] = await db.query(
      `INSERT INTO public.cooperation_intent(name, email, company, contact, industry, region, message, source, status, updated_at)
       VALUES ('合成联系人丙', 'not-erase-target@example.invalid', '合成公司丙', '勿伤 erase-target@example.invalid.org', '化工', '华北', '不相关意向', 'website', 'NEW', now())
       RETURNING id`,
    );
    const [intentFollowup] = await db.query(
      `INSERT INTO public.cooperation_intent(name, email, company, contact, industry, region, message, source, status, updated_at)
       VALUES ('跟进联系人丁', 'followup@example.invalid', '跟进公司丁', '微信 test-ding', '机械', '西南', '申请演示', 'website', 'NEW', now())
       RETURNING id`,
    );
    const [intentErased] = await db.query(
      `INSERT INTO public.cooperation_intent(name, email, source, status, erased_at, updated_at)
       VALUES ('', '', 'website', 'ERASED', now(), now())
       RETURNING id`,
    );
    const targetThrottleKey = emailThrottleKeyFor('erase-target@example.invalid');
    const unrelatedThrottleKey = emailThrottleKeyFor('followup@example.invalid');
    await db.query(
      `INSERT INTO public.auth_throttle(key, count, reset_at, updated_at)
       VALUES ($1, 2, now() + interval '1 day', now()), ($2, 1, now() + interval '1 day', now())`,
      [targetThrottleKey, unrelatedThrottleKey],
    );

    // 2. Authorization isolation: workspace-only super_admin, finance-only, and logged-in intake-only (no platform_role)
    // must receive 403 on all 4 cooperation operations with ZERO bridge calls (P2-02).
    const hitsBeforeDenied = bridgeHits;
    for (const deniedSess of [wsSuperSess, financeSess, intakeSess]) {
      await assert.rejects(cooperation.list(deniedSess.actor, {}), httpError(403, 'ADMIN_ACCESS_DENIED'));
      await assert.rejects(cooperation.update(deniedSess.actor, intentFollowup.id, { status: 'CONTACTED' }), httpError(403, 'ADMIN_ACCESS_DENIED'));
      await assert.rejects(cooperation.previewErasure(deniedSess.actor, 'erase-target@example.invalid'), httpError(403, 'ADMIN_ACCESS_DENIED'));
      await assert.rejects(cooperation.erase(deniedSess.actor, {
        email: 'erase-target@example.invalid',
        previewToken: 'dummy',
        confirmation: { targetId: 'erase-target@example.invalid', targetLabel: 'erase-target@example.invalid', consequence: 'x', confirmed: true },
      }), httpError(403, 'ADMIN_ACCESS_DENIED'));
    }

    // platformOps cannot call erase preview or execute (ZERO bridge calls), nor read workspace data.
    await assert.rejects(cooperation.previewErasure(opsSess.actor, 'erase-target@example.invalid'), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(cooperation.erase(opsSess.actor, {
      email: 'erase-target@example.invalid',
      previewToken: 'dummy',
      confirmation: { targetId: 'erase-target@example.invalid', targetLabel: 'erase-target@example.invalid', consequence: 'x', confirmed: true },
    }), httpError(403, 'ADMIN_ACCESS_DENIED'));
    assert.equal(bridgeHits, hitsBeforeDenied, 'Unauthorized callers must never invoke the internal bridge');
    await assert.rejects(support.people(opsSess.actor, wsA, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));

    // 3. platformOps followup: list projection (ERASED redacted), note & status transitions, ERASED 409, audit readback.
    const listRes = await cooperation.list(opsSess.actor, {});
    assert.equal(listRes.total, 5);
    assert.deepEqual(listRes.counts, { NEW: 4, CONTACTED: 0, CLOSED: 0, ERASED: 1 });
    const listedErased = listRes.intents.find(i => i.id === intentErased.id);
    assert.ok(listedErased);
    assert.equal('email' in listedErased, false);
    assert.equal('name' in listedErased, false);

    await cooperation.update(opsSess.actor, intentFollowup.id, { note: '已完成首轮沟通', status: 'CONTACTED' });
    const [afterContacted] = await db.query(
      `SELECT status, note, handled_by, handled_at, closed_at FROM public.cooperation_intent WHERE id = $1`,
      [intentFollowup.id],
    );
    assert.equal(afterContacted.status, 'CONTACTED');
    assert.equal(afterContacted.note, '已完成首轮沟通');
    assert.equal(afterContacted.handled_by, platformOps.opsUserId);
    assert.ok(afterContacted.handled_at);
    assert.equal(afterContacted.closed_at, null);

    await cooperation.update(opsSess.actor, intentFollowup.id, { status: 'CLOSED' });
    const [afterClosed] = await db.query(
      `SELECT status, closed_at FROM public.cooperation_intent WHERE id = $1`, [intentFollowup.id],
    );
    assert.equal(afterClosed.status, 'CLOSED');
    assert.ok(afterClosed.closed_at);

    await cooperation.update(opsSess.actor, intentFollowup.id, { status: 'NEW' });
    const [afterReopen] = await db.query(
      `SELECT status, handled_by, handled_at, closed_at FROM public.cooperation_intent WHERE id = $1`, [intentFollowup.id],
    );
    assert.equal(afterReopen.status, 'NEW');
    assert.equal(afterReopen.handled_by, null);
    assert.equal(afterReopen.handled_at, null);

    // Invalid content & ERASED edit rejected.
    await assert.rejects(
      cooperation.update(opsSess.actor, intentFollowup.id, { note: '<script>alert(1)</script>' }),
      httpError(400, 'INVALID_CONTENT'),
    );
    await assert.rejects(
      cooperation.update(opsSess.actor, intentErased.id, { note: 'attempt edit erased' }),
      httpError(409, 'COOPERATION_INTENT_ERASED'),
    );

    const updateAudits = await db.query(
      `SELECT realm, actor_id, action, target, detail FROM public.audit_log
       WHERE action = 'cooperation_intent.update' AND target = $1`,
      [intentFollowup.id],
    );
    assert.equal(updateAudits.length, 3);
    assert.equal(updateAudits[0].realm, 'ops');
    assert.equal(updateAudits[0].actor_id, platformOps.opsUserId);

    // 4a. P1-01 fault-injection: body timeout, truncated JSON, and inconsistent preview contracts MUST fail
    // with 504/502 and NEVER silently degrade into a fake zero-hit preview.
    let faultMode = 'truncated-json';
    const faultServer = createServer((_req, res) => {
      if (faultMode === 'body-timeout') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"data":{"count":');
        // Keep response open past client timeout so body read hits AbortError/TimeoutError.
        return;
      }
      if (faultMode === 'truncated-json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"data":{"count":');
        return;
      }
      if (faultMode === 'missing-token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { count: 2, previewToken: null } }));
        return;
      }
      if (faultMode === 'unexpected-token-on-zero') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { count: 0, previewToken: 'unexpected' } }));
        return;
      }
      if (faultMode === 'upstream-502') {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'UPSTREAM_BAD_GATEWAY' }));
        return;
      }
      res.writeHead(504, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'UPSTREAM_TIMEOUT' }));
    });
    await new Promise(resolve => faultServer.listen(0, '127.0.0.1', resolve));
    const faultPort = faultServer.address().port;
    const faultConfig = { ...config, internalBridge: { origin: `http://127.0.0.1:${faultPort}`, secret: bridgeSecret } };
    const faultClient = new AdminBridgeClient(faultConfig);
    const faultCooperation = new AdminCooperationService(faultConfig, admin, access, faultClient);
    try {
      faultMode = 'truncated-json';
      await assert.rejects(
        faultCooperation.previewErasure(superSess.actor, 'erase-target@example.invalid'),
        httpError(502, 'ADMIN_BRIDGE_INVALID_RESPONSE'),
      );
      faultMode = 'missing-token';
      await assert.rejects(
        faultCooperation.previewErasure(superSess.actor, 'erase-target@example.invalid'),
        httpError(502, 'ADMIN_BRIDGE_INVALID_RESPONSE'),
      );
      faultMode = 'unexpected-token-on-zero';
      await assert.rejects(
        faultCooperation.previewErasure(superSess.actor, 'erase-target@example.invalid'),
        httpError(502, 'ADMIN_BRIDGE_INVALID_RESPONSE'),
      );
      faultMode = 'upstream-502';
      await assert.rejects(
        faultCooperation.previewErasure(superSess.actor, 'erase-target@example.invalid'),
        httpError(502, 'UPSTREAM_BAD_GATEWAY'),
      );
      faultMode = 'upstream-504';
      await assert.rejects(
        faultCooperation.previewErasure(superSess.actor, 'erase-target@example.invalid'),
        httpError(504, 'UPSTREAM_TIMEOUT'),
      );
      faultMode = 'body-timeout';
      await assert.rejects(
        faultClient.request({
          actorId: platformSuper.opsUserId,
          action: 'cooperation.erase.preview',
          method: 'POST',
          path: '/api/internal/admin-bridge/cooperation-intents/erase/preview',
          body: { email: 'erase-target@example.invalid' },
          timeoutMs: 1_000,
        }),
        httpError(504, 'ADMIN_BRIDGE_TIMEOUT'),
      );
    } finally {
      faultServer.closeAllConnections?.();
      await new Promise(resolve => faultServer.close(resolve));
    }

    // 4. platformSuper preview, high-risk confirmation counterexamples, match drift, rollback on audit failure, and real erase.
    const zeroPreview = await cooperation.previewErasure(superSess.actor, 'nobody@example.invalid');
    assert.deepEqual(zeroPreview, {
      email: 'nobody@example.invalid',
      count: 0,
      previewToken: null,
      expectedConsequence: null,
      expiresAt: null,
    });

    const preview = await cooperation.previewErasure(superSess.actor, '  ERASE-TARGET@EXAMPLE.INVALID  ');
    assert.equal(preview.email, 'erase-target@example.invalid');
    assert.equal(preview.count, 2);
    assert.ok(preview.previewToken);
    assert.equal(preview.expectedConsequence, expectedEraseConsequence('erase-target@example.invalid', 2));

    // Confirmation counterexamples: unconfirmed, negated consequence, mismatched targetId.
    await assert.rejects(
      cooperation.erase(superSess.actor, {
        email: preview.email,
        previewToken: preview.previewToken,
        confirmation: { targetId: preview.email, targetLabel: preview.email, consequence: preview.expectedConsequence, confirmed: false },
      }),
      httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'),
    );
    await assert.rejects(
      cooperation.erase(superSess.actor, {
        email: preview.email,
        previewToken: preview.previewToken,
        confirmation: { targetId: preview.email, targetLabel: preview.email, consequence: '不会' + preview.expectedConsequence, confirmed: true },
      }),
      httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'),
    );
    await assert.rejects(
      cooperation.erase(superSess.actor, {
        email: preview.email,
        previewToken: preview.previewToken,
        confirmation: { targetId: 'other@example.invalid', targetLabel: preview.email, consequence: preview.expectedConsequence, confirmed: true },
      }),
      httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'),
    );

    // Preview mismatch: different email or different super_admin actor.
    await assert.rejects(
      cooperation.erase(superSess.actor, {
        email: 'followup@example.invalid',
        previewToken: preview.previewToken,
        confirmation: { targetId: 'followup@example.invalid', targetLabel: 'followup@example.invalid', consequence: preview.expectedConsequence, confirmed: true },
      }),
      httpError(409, 'COOPERATION_ERASE_PREVIEW_REQUIRED'),
    );
    await assert.rejects(
      cooperation.erase(super2Sess.actor, {
        email: preview.email,
        previewToken: preview.previewToken,
        confirmation: { targetId: preview.email, targetLabel: preview.email, consequence: preview.expectedConsequence, confirmed: true },
      }),
      httpError(409, 'COOPERATION_ERASE_PREVIEW_REQUIRED'),
    );

    // Match set drift: adding a new matching intent invalidates the old preview token.
    const [extraMatch] = await db.query(
      `INSERT INTO public.cooperation_intent(name, email, source, status, updated_at)
       VALUES ('中途新增', 'erase-target@example.invalid', 'website', 'NEW', now()) RETURNING id`,
    );
    await assert.rejects(
      cooperation.erase(superSess.actor, {
        email: preview.email,
        previewToken: preview.previewToken,
        confirmation: { targetId: preview.email, targetLabel: preview.email, consequence: preview.expectedConsequence, confirmed: true },
      }),
      httpError(409, 'COOPERATION_ERASE_PREVIEW_REQUIRED'),
    );
    await db.query(`DELETE FROM public.cooperation_intent WHERE id = $1`, [extraMatch.id]);

    // Rollback atomicity: if audit_log INSERT fails, cooperation_intent and auth_throttle MUST both roll back.
    const rollbackEmail = 'rollback-check@example.invalid';
    const [rollbackIntent] = await db.query(
      `INSERT INTO public.cooperation_intent(name, email, source, status, updated_at)
       VALUES ('回滚验证', $1, 'website', 'NEW', now()) RETURNING id`,
      [rollbackEmail],
    );
    const rollbackThrottleKey = emailThrottleKeyFor(rollbackEmail);
    await db.query(
      `INSERT INTO public.auth_throttle(key, count, reset_at, updated_at)
       VALUES ($1, 1, now() + interval '1 day', now())`,
      [rollbackThrottleKey],
    );
    const rollbackPreview = await cooperation.previewErasure(superSess.actor, rollbackEmail);
    assert.equal(rollbackPreview.count, 1);
    await owner.query(`
      CREATE FUNCTION public.test_fail_coop_erase_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'cooperation_intent.erase' THEN
          RAISE EXCEPTION 'SIMULATED_AUDIT_FAILURE';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_fail_coop_erase_audit BEFORE INSERT ON public.audit_log
        FOR EACH ROW EXECUTE FUNCTION public.test_fail_coop_erase_audit();
    `);
    try {
      await assert.rejects(
        cooperation.erase(superSess.actor, {
          email: rollbackEmail,
          previewToken: rollbackPreview.previewToken,
          confirmation: {
            targetId: rollbackEmail,
            targetLabel: rollbackEmail,
            consequence: rollbackPreview.expectedConsequence,
            confirmed: true,
          },
        }),
        httpError(500, 'COOPERATION_ERASURE_UNAVAILABLE'),
      );
    } finally {
      await owner.query(`DROP TRIGGER IF EXISTS test_fail_coop_erase_audit ON public.audit_log;
        DROP FUNCTION IF EXISTS public.test_fail_coop_erase_audit();`);
    }
    const [stillIntactIntent] = await db.query(
      `SELECT status, email FROM public.cooperation_intent WHERE id = $1`, [rollbackIntent.id],
    );
    assert.deepEqual(stillIntactIntent, { status: 'NEW', email: rollbackEmail });
    const [stillIntactThrottle] = await db.query(
      `SELECT key FROM public.auth_throttle WHERE key = $1`, [rollbackThrottleKey],
    );
    assert.equal(stillIntactThrottle?.key, rollbackThrottleKey);

    // Execute real erasure for erase-target@example.invalid (2 matches).
    const eraseResult = await cooperation.erase(superSess.actor, {
      email: preview.email,
      previewToken: preview.previewToken,
      confirmation: {
        targetId: preview.email,
        targetLabel: preview.email,
        consequence: preview.expectedConsequence,
        confirmed: true,
      },
    });
    assert.deepEqual(eraseResult, { data: { count: 2 } });

    const erasedRows = await db.query(
      `SELECT id, status, erased_at, name, email, contact, message, note, company, industry, region,
              ip_hash, user_agent, handled_by, handled_at
       FROM public.cooperation_intent WHERE id = ANY($1::uuid[])`,
      [[intentEmail.id, intentContact.id]],
    );
    assert.equal(erasedRows.length, 2);
    for (const r of erasedRows) {
      assert.equal(r.status, 'ERASED');
      assert.ok(r.erased_at);
      assert.equal(r.name, '');
      assert.equal(r.email, '');
      for (const col of ['contact', 'message', 'note', 'company', 'industry', 'region', 'ip_hash', 'user_agent', 'handled_by', 'handled_at']) {
        assert.equal(r[col], null, `Column ${col} must be cleared after erasure`);
      }
    }
    // Similar address must remain untouched.
    const [similarRow] = await db.query(
      `SELECT status, email, contact FROM public.cooperation_intent WHERE id = $1`, [intentSimilar.id],
    );
    assert.equal(similarRow.status, 'NEW');
    assert.equal(similarRow.email, 'not-erase-target@example.invalid');

    // Target throttle key deleted; unrelated throttle key untouched.
    const throttleAfter = await db.query(
      `SELECT key FROM public.auth_throttle WHERE key = ANY($1::text[])`,
      [[targetThrottleKey, unrelatedThrottleKey]],
    );
    assert.deepEqual(throttleAfter.map(r => r.key), [unrelatedThrottleKey]);

    // Erasure audit exists and contains NO plaintext email, note or preview token.
    const eraseAudits = await db.query(
      `SELECT realm, actor_id, action, detail FROM public.audit_log WHERE action = 'cooperation_intent.erase'`,
    );
    assert.equal(eraseAudits.length, 1);
    assert.equal(eraseAudits[0].realm, 'ops');
    assert.equal(eraseAudits[0].actor_id, platformSuper.opsUserId);
    assert.equal(eraseAudits[0].detail.count, 2);
    assert.deepEqual([...eraseAudits[0].detail.intentIds].sort(), [intentEmail.id, intentContact.id].sort());
    const auditSerialized = JSON.stringify(eraseAudits[0]);
    assert.ok(!auditSerialized.includes('erase-target@example.invalid'));
    assert.ok(!auditSerialized.includes(preview.previewToken));

    // Replay after full erasure returns count=0 and MUST NOT delete a newly created throttle key.
    await db.query(
      `INSERT INTO public.auth_throttle(key, count, reset_at, updated_at)
       VALUES ($1, 1, now() + interval '1 day', now())`,
      [targetThrottleKey],
    );
    const replayErase = await cooperation.erase(superSess.actor, {
      email: preview.email,
      previewToken: preview.previewToken,
      confirmation: {
        targetId: preview.email,
        targetLabel: preview.email,
        consequence: preview.expectedConsequence,
        confirmed: true,
      },
    });
    assert.deepEqual(replayErase, { data: { count: 0 } });
    const [recreatedThrottle] = await db.query(
      `SELECT key FROM public.auth_throttle WHERE key = $1`, [targetThrottleKey],
    );
    assert.equal(recreatedThrottle?.key, targetThrottleKey);

    // Long valid RFC 5321 email (> 128 chars, <= 254 chars) must pass preview and high-risk confirmation.
    const longEmail = `${'a'.repeat(55)}@${'sub-domain-'.repeat(11)}example.invalid`;
    assert.ok(longEmail.length > 150 && longEmail.length <= 254);
    const [longIntent] = await db.query(
      `INSERT INTO public.cooperation_intent(name, email, source, status, updated_at)
       VALUES ('长邮箱验证', $1, 'website', 'NEW', now()) RETURNING id`,
      [longEmail],
    );
    const longPreview = await cooperation.previewErasure(superSess.actor, longEmail);
    assert.equal(longPreview.count, 1);
    const longEraseRes = await cooperation.erase(superSess.actor, {
      email: longEmail,
      previewToken: longPreview.previewToken,
      confirmation: {
        targetId: longEmail,
        targetLabel: longEmail,
        consequence: longPreview.expectedConsequence,
        confirmed: true,
      },
    });
    assert.deepEqual(longEraseRes, { data: { count: 1 } });
    const [longAfter] = await db.query(
      `SELECT status, email FROM public.cooperation_intent WHERE id = $1`, [longIntent.id],
    );
    assert.deepEqual(longAfter, { status: 'ERASED', email: '' });

    // 5. Clearing OR mutating platform_role immediately invalidates existing session with 401 (never 403)
    // AND invalidates prior preview token across re-login.
    const opsSessionBeforeClear = opsSess;
    await db.query(
      `UPDATE public.admin_identity SET platform_role = NULL, platform_expires_at = NULL WHERE ops_user_id = $1`,
      [platformOps.opsUserId],
    );
    await assert.rejects(
      cooperation.list(opsSessionBeforeClear.actor, {}),
      httpError(401, 'ADMIN_SESSION_INVALID'),
    );
    await db.query(
      `UPDATE public.admin_identity SET platform_role = 'ops_support', platform_expires_at = now() + interval '2 hours' WHERE ops_user_id = $1`,
      [platformOps.opsUserId],
    );
    const opsRelogin = await loginAs(platformOps, 30_000);
    await db.query(
      `UPDATE public.admin_identity SET platform_role = 'super_admin' WHERE ops_user_id = $1`,
      [platformOps.opsUserId],
    );
    await assert.rejects(
      cooperation.list(opsRelogin.actor, {}),
      httpError(401, 'ADMIN_SESSION_INVALID'),
    );
    await assert.rejects(
      cooperation.previewErasure(opsRelogin.actor, 'followup@example.invalid'),
      httpError(401, 'ADMIN_SESSION_INVALID'),
    );

    const previewBeforeRevoke = await cooperation.previewErasure(superSess.actor, 'followup@example.invalid');
    assert.equal(previewBeforeRevoke.count, 1);
    await db.query(
      `UPDATE public.admin_identity SET platform_expires_at = now() + interval '3 hours' WHERE ops_user_id = $1`,
      [platformSuper.opsUserId],
    );
    await assert.rejects(cooperation.list(superSess.actor, {}), httpError(401, 'ADMIN_SESSION_INVALID'));
    const superRelogin = await loginAs(platformSuper, 30_000);
    await assert.rejects(
      cooperation.erase(superRelogin.actor, {
        email: previewBeforeRevoke.email,
        previewToken: previewBeforeRevoke.previewToken,
        confirmation: {
          targetId: previewBeforeRevoke.email,
          targetLabel: previewBeforeRevoke.email,
          consequence: previewBeforeRevoke.expectedConsequence,
          confirmed: true,
        },
      }),
      httpError(409, 'COOPERATION_ERASE_PREVIEW_REQUIRED'),
    );
  } finally {
    await nestApp.close();
  }
});
