// Exercise the compiled admin role consolidation, policy-bound session invalidation,
// read-only finance boundaries, high-risk confirmation guard and PostgreSQL 18 migrations.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { api, createEmployeeFixture } from './employee-postgres-fixture.mjs';

const {
  ADMIN_AUTH_POLICY_VERSION,
  ADMIN_ROLE_ACTIONS,
  AdminAccessService,
  consoleRoleFor,
} = api('./dist/admin/access.service.js');
const { AdminAcquisitionService } = api('./dist/admin/acquisition.service.js');
const { AdminDocumentLimitsService } = api('./dist/admin/document-limits.service.js');
const { AdminEvidenceService } = api('./dist/admin/evidence.service.js');
const { AdminSessionService } = api('./dist/admin/session.service.js');
const { AdminSupportService } = api('./dist/admin/support.service.js');
const { ApplicationsService } = api('./dist/admin/applications.service.js');
const { parsePiiKeyring } = api('./dist/shared/pii-crypto.js');
const argon2 = api('argon2');
const { EncryptJWT, SignJWT } = api('jose');
const { TOTP } = api('otpauth');

const httpError = (status, code) => error =>
  error?.getStatus?.() === status && error?.getResponse?.()?.code === code;

function makeConfig(databaseUrl, { withIntake = false } = {}) {
  const signingKey = randomBytes(32);
  const factorKey = randomBytes(32);
  const intakeKey = withIntake ? randomBytes(32).toString('base64url') : undefined;
  return {
    origin: 'http://127.0.0.1:18447',
    databaseUrl,
    signingKey,
    factorKey,
    intakeKeys: intakeKey ? parsePiiKeyring(undefined, intakeKey) : null,
    enterpriseExecution: false,
  };
}

async function enrollOperator(db, config, { email, password, grants = [], intakeRole = null }) {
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
    `INSERT INTO public.admin_identity(ops_user_id, factor_jwe, intake_role, intake_expires_at)
     VALUES ($1, $2, $3, CASE WHEN $3::text IS NULL THEN NULL ELSE now() + interval '2 hours' END)`,
    [opsUserId, factorJwe, intakeRole],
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
  return { opsUserId, email, password, code: () => otp.generate() };
}

test('admin three-role consolidation enforces least privilege, non-promotion of legacy reviewers, and session invalidation on permission changes', async () => {
  const db = createEmployeeFixture();
  const { owner, admin } = await db.prepareDatabase();
  // Grant intake review read permissions so we can verify separation of intakeRole from workspace grants.
  await owner.query(`
    GRANT EXECUTE ON FUNCTION public.admin_intake_actor(uuid), public.admin_intake_source(uuid),
      public.admin_intake_target(uuid,text,text) TO gain_saas_admin;
    GRANT SELECT, UPDATE(stage,kind,version,handler_id,handler_revision,evidence,reason,subject_key,target_workspace_id,target_revision,updated_at)
      ON public.admin_application_review TO gain_saas_admin;
    GRANT SELECT, INSERT ON public.admin_application_audit TO gain_saas_admin`);

  // Verify the two-phase role constraint is present and validated.
  const constraints = await db.query(`
    SELECT conname, convalidated, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'public.admin_workspace_grant'::regclass AND conname = 'admin_workspace_grant_role_check'`);
  assert.equal(constraints.length, 1);
  assert.equal(constraints[0].convalidated, true);
  assert.match(constraints[0].def, /'super_admin'/);

  // Create two active synthetic workspaces with seed evidence and audits.
  const wsA = randomUUID();
  const wsB = randomUUID();
  const memberUser = randomUUID();
  await db.scoped(wsA, async () => {
    await db.query(`INSERT INTO public.workspace(id, name, onboarding_company_id, onboarding_completed_at, updated_at)
      VALUES ($1, 'Alpha Corp', gen_random_uuid(), now(), now())`, [wsA]);
    await db.query(`INSERT INTO public.users(id, email, status, password_hash, updated_at)
      VALUES ($1, 'member-a@example.invalid', 'active', 'hash', now())`, [memberUser]);
    await db.query(`INSERT INTO public.membership(id, user_id, workspace_id, role, status)
      VALUES (gen_random_uuid(), $1, $2, 'member', 'active')`, [memberUser, wsA]);
    await db.query(`INSERT INTO public.admin_evidence
      (workspace_id, kind, resource_id, label, reference, observed_at, valid_until, data_at, isolated, payload)
      VALUES
      ($1, 'source', 'src-alpha', 'Alpha 来源', 'ref-src-1', now() - interval '1 minute', now() + interval '1 hour', now() - interval '2 minute', false,
       '{"status":"healthy","owner":"数据运维"}'::jsonb),
      ($1, 'cost', 'exec-alpha', 'Alpha 费用', 'ref-cost-1', now() - interval '1 minute', now() + interval '1 hour', NULL, false,
       '{"executionId":"exec-alpha","attempts":[{"provider":"p1","accountId":"acc1","requestId":null,"attemptId":"a1"}],"deliveryIds":[],"receipts":[]}'::jsonb)`,
      [wsA]);
    await db.query(`INSERT INTO public.admin_document_audit(id, workspace_id, actor, action, detail)
      VALUES (gen_random_uuid(), $1, $2, 'seed.check', '{"version":1,"kind":"workspace"}'::jsonb)`, [wsA, randomUUID()]);
  });
  await db.scoped(wsB, async () => {
    await db.query(`INSERT INTO public.workspace(id, name, onboarding_company_id, onboarding_completed_at, updated_at)
      VALUES ($1, 'Beta Corp', gen_random_uuid(), now(), now())`, [wsB]);
  });

  // Invalid role must still be rejected by DB check constraint.
  const badOps = randomUUID();
  await db.query(`INSERT INTO public.ops_user(id, email, password_hash, status) VALUES ($1, 'bad@example.invalid', 'h', 'active')`, [badOps]);
  await db.query(`INSERT INTO public.admin_identity(ops_user_id, factor_jwe) VALUES ($1, 'dummy')`, [badOps]);
  await assert.rejects(
    db.scoped(wsA, async () => {
      await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [badOps]);
      await db.query(`INSERT INTO public.admin_workspace_grant(ops_user_id, workspace_id, role, expires_at)
        VALUES ($1, $2, 'root', now() + interval '1 hour')`, [badOps, wsA]);
    }),
    /admin_workspace_grant_role_check/,
  );

  const config = makeConfig('unused', { withIntake: true });
  const access = new AdminAccessService(config);
  const sessions = new AdminSessionService(config, admin, access);
  await sessions.onModuleInit();
  const evidence = new AdminEvidenceService(admin, access);
  const support = new AdminSupportService(admin, access);
  const acquisition = new AdminAcquisitionService(admin, access);
  const limits = new AdminDocumentLimitsService(admin, access);
  const applications = new ApplicationsService(admin, access, config);

  const superAdmin = await enrollOperator(db, config, {
    email: 'super@example.invalid', password: 'SuperPassword!1',
    grants: [{ workspaceId: wsA, role: 'super_admin' }, { workspaceId: wsB, role: 'super_admin' }],
  });
  const supportUser = await enrollOperator(db, config, {
    email: 'support@example.invalid', password: 'SupportPassword!1',
    grants: [{ workspaceId: wsA, role: 'support' }],
  });
  const operatorUser = await enrollOperator(db, config, {
    email: 'operator@example.invalid', password: 'OperatorPassword!1',
    grants: [{ workspaceId: wsA, role: 'operator' }],
  });
  const legacyReviewer = await enrollOperator(db, config, {
    email: 'reviewer@example.invalid', password: 'ReviewerPassword!1',
    grants: [{ workspaceId: wsA, role: 'reviewer' }],
  });
  const financeUser = await enrollOperator(db, config, {
    email: 'finance@example.invalid', password: 'FinancePassword!1',
    grants: [{ workspaceId: wsA, role: 'finance' }, { workspaceId: wsB, role: 'finance' }],
  });
  const intakeOnlyUser = await enrollOperator(db, config, {
    email: 'intake@example.invalid', password: 'IntakePassword!1',
    intakeRole: 'handler',
  });

  const loginAs = async user => {
    const res = await sessions.login({ email: user.email, password: user.password, code: user.code() }, '127.0.0.1');
    const actor = await sessions.claims(res.token);
    assert.ok(actor);
    return { actor, data: res.data, token: res.token };
  };

  // 1. Super admin checks: sees both sources + costs, audit logs, and passes high-risk confirmation guard.
  const superSess = await loginAs(superAdmin);
  assert.equal(superSess.data.workspaces.length, 2);
  assert.equal(superSess.data.workspaces[0].consoleRole, 'super_admin');
  assert.deepEqual(superSess.data.workspaces[0].actions, [...ADMIN_ROLE_ACTIONS.super_admin]);
  const superEv = await evidence.query(superSess.actor, wsA, '');
  assert.ok(superEv.sources.some(s => s.id === 'src-alpha'));
  assert.ok(superEv.costs.some(c => c.id === 'exec-alpha'));
  const superAudit = await evidence.audit(superSess.actor, wsA, '');
  assert.equal(superAudit.readOnly, false);
  assert.equal(superAudit.canEmergency, true);
  assert.ok(superAudit.items.some(item => item.action === 'seed.check'));
  const superPeople = await support.people(superSess.actor, wsA, '');
  assert.equal(superPeople.people.length, 1);

  // High-risk guard requires super_admin AND complete target + consequence second confirmation.
  await assert.rejects(
    admin.$transaction(tx => access.requireHighRisk(tx, superSess.actor, wsA, 'high_risk.delete', {
      targetId: wsA, targetLabel: 'Alpha', consequence: '擦除合成记录', confirmed: false,
    })),
    httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'),
  );
  await assert.rejects(
    admin.$transaction(tx => access.requireHighRisk(tx, superSess.actor, wsA, 'high_risk.delete', {
      targetId: '', targetLabel: 'Alpha', consequence: '擦除合成记录', confirmed: true,
    })),
    httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'),
  );
  const confirmed = await admin.$transaction(tx => access.requireHighRisk(tx, superSess.actor, wsA, 'high_risk.emergency', {
    targetId: wsA, targetLabel: 'Alpha Corp', consequence: '暂停测试空间外发', confirmed: true,
  }));
  assert.equal(confirmed.scope.consoleRole, 'super_admin');

  // Workspace super_admin without intake_role cannot access enterprise intake.
  await assert.rejects(
    applications.list(superSess.actor, { page: 1 }),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );

  // Intake-only actor cannot access workspace endpoints.
  const intakeSess = await loginAs(intakeOnlyUser);
  assert.equal(intakeSess.data.intakeRole, 'handler');
  assert.deepEqual(intakeSess.data.workspaces, []);
  const intakeQueue = await applications.list(intakeSess.actor, { page: 1 });
  assert.equal(intakeQueue.total, 0);
  await assert.rejects(evidence.query(intakeSess.actor, wsA, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(evidence.audit(intakeSess.actor, wsA, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));

  // 2. Support / Operator / Legacy Reviewer map to ops_support, preserve least privilege, and never become super_admin.
  const supportSess = await loginAs(supportUser);
  const operatorSess = await loginAs(operatorUser);
  const reviewerSess = await loginAs(legacyReviewer);

  for (const [sess, expectedRole] of [[supportSess, 'support'], [operatorSess, 'operator'], [reviewerSess, 'reviewer']]) {
    assert.equal(sess.data.workspaces[0].role, expectedRole);
    assert.equal(sess.data.workspaces[0].consoleRole, 'ops_support');
    assert.equal(consoleRoleFor(expectedRole), 'ops_support');
    assert.ok(!sess.data.workspaces[0].actions.includes('cost.read'));
    assert.ok(!sess.data.workspaces[0].actions.includes('audit.read'));
    assert.ok(!sess.data.workspaces[0].actions.includes('high_risk.delete'));
    assert.ok(!sess.data.workspaces[0].actions.includes('high_risk.finance'));
    assert.ok(!sess.data.workspaces[0].actions.includes('high_risk.emergency'));
    assert.ok(!sess.data.workspaces[0].actions.includes('platform.manage'));
    await assert.rejects(evidence.audit(sess.actor, wsA, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));
    await assert.rejects(
      admin.$transaction(tx => access.requireHighRisk(tx, sess.actor, wsA, 'high_risk.delete', {
        targetId: wsA, targetLabel: 'Alpha', consequence: '尝试擦除', confirmed: true,
      })),
      httpError(403, 'ADMIN_ACCESS_DENIED'),
    );
    // Cross-workspace boundary strictly preserved.
    await assert.rejects(support.people(sess.actor, wsB, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));
  }

  // Legacy reviewer cannot call quota.change; support cannot call quota.change or quota.approve; operator cannot call quota.approve.
  await assert.rejects(
    admin.$transaction(tx => access.require(tx, supportSess.actor, wsA, 'quota.change')),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );
  await assert.rejects(
    admin.$transaction(tx => access.require(tx, supportSess.actor, wsA, 'quota.approve')),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );
  await assert.rejects(
    admin.$transaction(tx => access.require(tx, operatorSess.actor, wsA, 'quota.approve')),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );
  await assert.rejects(
    admin.$transaction(tx => access.require(tx, reviewerSess.actor, wsA, 'quota.change')),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );
  // Support/operator/reviewer evidence read must not expose cost receipts.
  const supportEv = await evidence.query(supportSess.actor, wsA, '');
  assert.ok(supportEv.sources.some(s => s.id === 'src-alpha'));
  assert.deepEqual(supportEv.costs, []);

  // 3. Finance/Audit is strictly read-only: costs + audit only, every write and diagnostic endpoint denied.
  const financeSess = await loginAs(financeUser);
  assert.equal(financeSess.data.workspaces[0].consoleRole, 'finance_audit');
  const finEv = await evidence.query(financeSess.actor, wsA, '');
  assert.deepEqual(finEv.sources, []);
  assert.deepEqual(finEv.databases, []);
  assert.deepEqual(finEv.backups, []);
  assert.ok(finEv.costs.some(c => c.id === 'exec-alpha'));
  const finAudit = await evidence.audit(financeSess.actor, wsA, '');
  assert.equal(finAudit.readOnly, true);
  assert.equal(finAudit.canEmergency, false);
  assert.ok(finAudit.items.length >= 1);

  await assert.rejects(support.people(financeSess.actor, wsA, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(support.cases(financeSess.actor, wsA, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(
    support.create(financeSess.actor, wsA, {
      requestId: randomUUID(), ownerId: financeUser.opsUserId,
      reason: 'unknown', nextStep: 'attempt write', reviewAt: new Date(Date.now() + 60_000),
    }),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );
  await assert.rejects(
    support.change(financeSess.actor, wsA, randomUUID(), { action: 'close', version: 1 }),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );
  await assert.rejects(
    support.simulate(financeSess.actor, wsA, { userId: memberUser, bytes: '100' }),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );
  await assert.rejects(acquisition.query(financeSess.actor, wsA, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(limits.inspect(financeSess.actor, wsA), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(
    limits.propose(financeSess.actor, wsA, {
      operationId: randomUUID(), expectedVersion: 1, maxPerWorkspace: 10, maxPerCompany: 5,
      reason: 'finance write attempt', snapshot: '0'.repeat(64),
    }),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );
  await assert.rejects(limits.approve(financeSess.actor, wsA, randomUUID()), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(
    admin.$transaction(tx => access.requireHighRisk(tx, financeSess.actor, wsA, 'high_risk.finance', {
      targetId: wsA, targetLabel: 'Alpha', consequence: '尝试调账', confirmed: true,
    })),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );

  // 4. Existing sessions cannot inherit newly granted or expanded permissions.
  // 4a. Legacy digest (pre-policy-version, without action list) must be rejected with 401.
  const [grantRow] = await db.scoped(wsA, async () => {
    await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [supportUser.opsUserId]);
    return db.query(`
      SELECT u.xmin::text AS operator_revision, i.revision AS identity_revision,
             w.id AS workspace_id, w.status_updated_at AS workspace_status_at,
             g.revision AS grant_revision, g.role, g.expires_at
      FROM public.admin_identity i
      JOIN public.ops_user u ON u.id = i.ops_user_id
      JOIN public.admin_workspace_grant g ON g.ops_user_id = i.ops_user_id
      JOIN public.workspace w ON w.id = g.workspace_id
      WHERE i.ops_user_id = $1 ORDER BY w.id`, [supportUser.opsUserId]);
  });
  const legacyDigest = createHash('sha256').update(JSON.stringify([[
    grantRow.operator_revision, grantRow.identity_revision, grantRow.workspace_id,
    grantRow.workspace_status_at, grantRow.grant_revision, grantRow.role, grantRow.expires_at,
  ]])).digest('hex');
  assert.notEqual(legacyDigest, supportSess.actor.authorizationVersion);
  const legacySessionId = randomUUID();
  await db.query(
    `INSERT INTO public.admin_session(id, ops_user_id, authorization_version, expires_at)
     VALUES ($1, $2, $3, now() + interval '20 minutes')`,
    [legacySessionId, supportUser.opsUserId, legacyDigest],
  );
  const nowSec = Math.floor(Date.now() / 1000);
  const legacyToken = await new SignJWT({ version: legacyDigest, amr: ['pwd', 'otp'] })
    .setProtectedHeader({ alg: 'HS256', typ: 'gain-admin-session+jwt' })
    .setIssuer('gain-saas:admin').setAudience(config.origin)
    .setSubject(supportUser.opsUserId).setJti(legacySessionId)
    .setIssuedAt(nowSec).setExpirationTime(nowSec + 600).sign(config.signingKey);
  const legacyActor = await sessions.claims(legacyToken);
  assert.ok(legacyActor);
  await assert.rejects(
    admin.$transaction(tx => access.session(tx, legacyActor)),
    httpError(401, 'ADMIN_SESSION_INVALID'),
  );

  // 4b. Upgrading an active support grant to super_admin invalidates the existing session immediately.
  assert.equal(ADMIN_AUTH_POLICY_VERSION, 'admin-roles-v2');
  await db.scoped(wsA, async () => {
    await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [supportUser.opsUserId]);
    await db.query(
      `UPDATE public.admin_workspace_grant SET role = 'super_admin'
       WHERE ops_user_id = $1 AND workspace_id = $2`,
      [supportUser.opsUserId, wsA],
    );
  });
  await assert.rejects(
    admin.$transaction(tx => access.session(tx, supportSess.actor)),
    httpError(401, 'ADMIN_SESSION_INVALID'),
  );
  await assert.rejects(
    evidence.audit(supportSess.actor, wsA, ''),
    httpError(401, 'ADMIN_SESSION_INVALID'),
  );

  // 4c. Adding intake_role to an existing workspace-only session invalidates the old session.
  await db.query(
    `UPDATE public.admin_identity SET intake_role = 'handler', intake_expires_at = now() + interval '1 hour'
     WHERE ops_user_id = $1`,
    [financeUser.opsUserId],
  );
  await assert.rejects(
    admin.$transaction(tx => access.session(tx, financeSess.actor)),
    httpError(401, 'ADMIN_SESSION_INVALID'),
  );

  // 5. Logout revokes session and blocks reuse.
  await sessions.revoke(superSess.token);
  await assert.rejects(
    admin.$transaction(tx => access.session(tx, superSess.actor)),
    httpError(401, 'ADMIN_SESSION_INVALID'),
  );
  const [revokedRow] = await db.query(
    `SELECT revoked_at IS NOT NULL AS revoked FROM public.admin_session WHERE id = $1`,
    [superSess.actor.sessionId],
  );
  assert.equal(revokedRow.revoked, true);
});
