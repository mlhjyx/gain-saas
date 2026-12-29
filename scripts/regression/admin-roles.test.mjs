// Exercise the compiled admin role consolidation, pre-migration continuity,
// policy-bound session invalidation, sanitized audit summaries, per-category
// evidence pagination, high-risk target binding and PostgreSQL 18 migrations.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { api, createEmployeeFixture, migration } from './employee-postgres-fixture.mjs';

const {
  ADMIN_AUTH_POLICY_VERSION,
  AdminAccessService,
  consoleRoleFor,
} = api('./dist/admin/access.service.js');
const { AdminAcquisitionService } = api('./dist/admin/acquisition.service.js');
const { AdminDocumentLimitsService } = api('./dist/admin/document-limits.service.js');
const { AdminEvidenceService, sanitizeAuditDetail } = api('./dist/admin/evidence.service.js');
const { AdminSessionService } = api('./dist/admin/session.service.js');
const { AdminSupportService } = api('./dist/admin/support.service.js');
const { ApplicationsService } = api('./dist/admin/applications.service.js');
const { computePiiBlindIndex, encryptPii, parsePiiKeyring } = api('./dist/shared/pii-crypto.js');
const argon2 = api('argon2');
const { EncryptJWT, SignJWT } = api('jose');
const { TOTP } = api('otpauth');

const httpError = (status, code) => error =>
  error?.getStatus?.() === status && error?.getResponse?.()?.code === code;

const EXPECTED_SUPER_ADMIN_ACTIONS = [
  'diagnose',
  'quota.change',
  'quota.approve',
  'cost.read',
  'audit.read',
  'high_risk.delete',
  'high_risk.finance',
  'high_risk.emergency',
  'platform.manage',
  'dispatch.review',
];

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
  return { opsUserId, email, password, code: (offsetMs = 0) => otp.generate({ timestamp: Date.now() + offsetMs }) };
}

async function computePreV2SessionDigest(db, workspaceId, opsUserId, { includeIntake = false } = {}) {
  const grantRows = await db.scoped(workspaceId, async () => {
    await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [opsUserId]);
    return db.query(`
      SELECT u.xmin::text AS operator_revision, i.revision AS identity_revision,
             w.id AS workspace_id, w.status_updated_at AS workspace_status_at,
             g.revision AS grant_revision, g.role, g.expires_at
      FROM public.admin_identity i
      JOIN public.ops_user u ON u.id = i.ops_user_id
      JOIN public.admin_workspace_grant g ON g.ops_user_id = i.ops_user_id
      JOIN public.workspace w ON w.id = g.workspace_id
      WHERE i.ops_user_id = $1 AND i.revoked_at IS NULL AND u.status = 'active'
        AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp() AND w.status = 'ACTIVE'
      ORDER BY w.id`, [opsUserId]);
  });
  const revisions = grantRows.map(r => [
    r.operator_revision, r.identity_revision, r.workspace_id,
    r.workspace_status_at, r.grant_revision, r.role, r.expires_at,
  ]);
  if (includeIntake) {
    const [intake] = await db.query(`
      SELECT i.intake_role AS role, i.intake_expires_at AS expires_at,
             i.revision AS identity_revision, u.xmin::text AS operator_revision
      FROM public.admin_identity i JOIN public.ops_user u ON u.id = i.ops_user_id
      WHERE i.ops_user_id = $1 AND i.intake_role IS NOT NULL`, [opsUserId]);
    if (intake) revisions.push([intake.operator_revision, intake.identity_revision, intake.role, intake.expires_at]);
  }
  return {
    grantRows,
    sessionDigest: createHash('sha256').update(JSON.stringify(revisions)).digest('hex'),
  };
}

// This row really predates the byte contract. Do not compute it with today's preview.
function docLimitFingerprint(s, grant) {
  const oldDigest = createHash('sha256').update(JSON.stringify([
    s.workspaceCount, s.pendingCount, s.companies.map(c => [c.companyId, c.count, c.pendingCount]),
  ])).digest('hex');
  return createHash('sha256').update(JSON.stringify([
    s.workspaceId, s.version, s.maxPerWorkspace, s.maxPerCompany, s.workspaceCount, s.pendingCount,
    oldDigest, grant?.revision,
    grant?.maxPerWorkspace, grant?.maxPerCompany, grant?.validUntil,
  ])).digest('hex');
}

async function startDocumentLimitsStub(workspaceId) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const state = {
    workspaceId,
    operationId: null,
    version: 1,
    maxPerWorkspace: 10,
    maxPerCompany: 5,
    maxBytesPerWorkspace: '2147483648',
    workspaceCount: 2,
    pendingCount: 0,
    workspaceBytes: '1024',
    pendingBytes: '0',
    usageDigest: 'a'.repeat(64),
    companies: [],
    recent: [],
    decision: null,
    matchedDocument: null,
  };
  const snapshot = () => ({ ...state, observedAt: new Date().toISOString() });
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'POST') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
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
  process.env.ADMIN_DOCUMENT_KEY_ID = 'test-doc-key-1';
  return {
    state,
    snapshot,
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

test('admin three-role consolidation enforces upgrade continuity, least privilege, sanitized audits, independent evidence pagination and session invalidation', async () => {
  const db = createEmployeeFixture();
  // Prepare the database strictly BEFORE our two new migrations so we verify real upgrade continuity.
  const { owner, admin, tenantWriter } = await db.prepareDatabase('20261228170000_admin_super_admin_role');
  await owner.query(`
    GRANT EXECUTE ON FUNCTION public.admin_intake_actor(uuid), public.admin_intake_source(uuid),
      public.admin_intake_target(uuid,text,text),
      public.admin_execution_candidate(uuid,text,text),
      public.admin_execution_state(uuid),
      public.admin_execute_enterprise(uuid,integer,text,text,text,text,text,text[],boolean) TO gain_saas_admin;
    GRANT SELECT, UPDATE(stage,kind,version,handler_id,handler_revision,evidence,reason,subject_key,target_workspace_id,target_revision,updated_at)
      ON public.admin_application_review TO gain_saas_admin;
    GRANT SELECT, INSERT ON public.admin_application_audit TO gain_saas_admin`);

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
  });
  await db.scoped(wsB, async () => {
    await db.query(`INSERT INTO public.workspace(id, name, onboarding_company_id, onboarding_completed_at, updated_at)
      VALUES ($1, 'Beta Corp', gen_random_uuid(), now(), now())`, [wsB]);
  });

  const docStub = await startDocumentLimitsStub(wsA);
  try {
  const config = makeConfig('unused', { withIntake: true });

  // Seed legacy four workspace roles, intake handler and intake reviewer BEFORE applying the super_admin migrations.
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
  const intakeReviewer = await enrollOperator(db, config, {
    email: 'intake-reviewer@example.invalid', password: 'IntakeReviewer!1',
    grants: [{ workspaceId: wsA, role: 'support' }],
    intakeRole: 'reviewer',
  });

  // Compute pre-v2 proposal digest and pre-v2 intake digests BEFORE upgrade.
  const { grantRows: [opRow] } = await computePreV2SessionDigest(db, wsA, operatorUser.opsUserId);
  const preUpgradeOperatorProposalRev = createHash('sha256').update(JSON.stringify([
    operatorUser.opsUserId, opRow.operator_revision, opRow.identity_revision,
    opRow.workspace_id, opRow.workspace_status_at, opRow.grant_revision, opRow.role, opRow.expires_at,
  ])).digest('hex');
  const { sessionDigest: preUpgradeIntakeHandlerRev } = await computePreV2SessionDigest(
    db, wsA, intakeOnlyUser.opsUserId, { includeIntake: true },
  );
  const { sessionDigest: preUpgradeIntakeReviewerRev } = await computePreV2SessionDigest(
    db, wsA, intakeReviewer.opsUserId, { includeIntake: true },
  );

  // Seed pre-upgrade document-limit entitlement and persisted changes (1 applied + 2 proposed) BEFORE migration.
  const entValidUntil = new Date(Date.now() + 2 * 3600_000);
  const preDocAppliedId = randomUUID();
  const preDocApproveId = randomUUID();
  const preDocInvalidateId = randomUUID();
  await db.scoped(wsA, async () => {
    const [insertedEnt] = await db.query(
      `INSERT INTO public.admin_document_entitlement(workspace_id, max_per_workspace, max_per_company, valid_until)
       VALUES ($1, 50, 20, $2)
       RETURNING revision, valid_until`,
      [wsA, entValidUntil],
    );
    const entitlementObj = {
      maxPerWorkspace: 50,
      maxPerCompany: 20,
      validUntil: insertedEnt.valid_until,
      revision: insertedEnt.revision,
    };
    const snapV1 = docLimitFingerprint(docStub.snapshot(), entitlementObj);
    const snapV2 = docLimitFingerprint({ ...docStub.snapshot(), version: 2, maxPerWorkspace: 25, maxPerCompany: 10 }, entitlementObj);
    await db.query(
      `INSERT INTO public.admin_document_change
         (workspace_id, id, requester, session_id, authorization_version, reviewer, expected_version,
          max_per_workspace, max_per_company, reason, snapshot, state, expires_at, updated_at)
       VALUES
         ($1, $2, $3, gen_random_uuid(), $4, $5, 0, 10, 5, '升级前已完成额度调整', $6, 'applied', now() + interval '1 hour', now()),
         ($1, $7, $3, gen_random_uuid(), $4, NULL, 1, 25, 10, '升级前待复核额度提案', $6, 'proposed', now() + interval '1 hour', now()),
         ($1, $8, $3, gen_random_uuid(), $4, NULL, 2, 30, 12, '升级前待失效额度提案', $9, 'proposed', now() + interval '1 hour', now())`,
      [wsA, preDocAppliedId, operatorUser.opsUserId, preUpgradeOperatorProposalRev, legacyReviewer.opsUserId,
        snapV1, preDocApproveId, preDocInvalidateId, snapV2],
    );
  });

  // Helper to seed a pre-upgrade enterprise application via tenantWriter.
  const seedEnterpriseApp = async ({ companyName, email, region, regNo }) => {
    const ref = randomUUID();
    const reqId = randomUUID();
    const payload = encryptPii(
      config.intakeKeys, ref,
      JSON.stringify({ companyName, email, region, registrationNumber: regNo }),
      'enterprise-intake:' + reqId,
    );
    await db.scoped(wsA, async () => {
      await tenantWriter.query(`SELECT set_config('app.intake_request', $1, true)`, [reqId]);
      await tenantWriter.query(
        `INSERT INTO public.enterprise_application(reference, request_id, payload) VALUES ($1, $2, $3)`,
        [ref, reqId, payload],
      );
    }, tenantWriter);
    return { ref, reqId };
  };
  const subjectKeyFor = (region, regNo) =>
    computePiiBlindIndex(config.intakeKeys, 'intake', JSON.stringify([region.toUpperCase(), regNo.toUpperCase()]), 'subject');

  // 1) Pre-upgrade reviewing application (handler continuity).
  const { ref: appRef } = await seedEnterpriseApp({
    companyName: 'PreUpgrade Reviewing Co', email: 'pre-rev@example.invalid', region: 'CN', regNo: 'REG-01',
  });
  const updatedReview = await db.query(
    `UPDATE public.admin_application_review
     SET stage = 'reviewing', handler_id = $2, handler_revision = $3
     WHERE reference = $1 RETURNING reference`,
    [appRef, intakeOnlyUser.opsUserId, preUpgradeIntakeHandlerRev],
  );
  assert.equal(updatedReview.length, 1);

  // 2) Pre-upgrade pending_review application (continued to approve after upgrade).
  const { ref: appPendingRef } = await seedEnterpriseApp({
    companyName: 'PreUpgrade Pending Co', email: 'pre-pend@example.invalid', region: 'CN', regNo: 'REG-PENDING-01',
  });
  const pendingEvidenceEnc = encryptPii(
    config.intakeKeys, appPendingRef,
    JSON.stringify({
      evidence: {
        legalName: 'PreUpgrade Pending Co', region: 'CN', registrationNumber: 'REG-PENDING-01',
        subjectProof: 'SUB-PEND-01', authorityProof: 'AUTH-PEND-01', acceptanceProof: 'ACC-PEND-01',
        successor: 'pending-owner@example.invalid',
      },
      targetRevision: 'new',
      candidate: 'new',
    }),
    'review-evidence',
  );
  assert.equal((await db.query(
    `UPDATE public.admin_application_review
     SET stage = 'pending_review', kind = 'initial', version = 2, handler_id = $2, handler_revision = $3,
         target_revision = 'new', subject_key = $4, evidence = $5
     WHERE reference = $1 RETURNING reference`,
    [appPendingRef, intakeOnlyUser.opsUserId, preUpgradeIntakeHandlerRev, subjectKeyFor('CN', 'REG-PENDING-01'), pendingEvidenceEnc],
  )).length, 1);

  // 3) Pre-upgrade approved application with clearance (continued to execute after upgrade under enterpriseExecution=true).
  const seedPreUpgradeApproved = async ({ companyName, regNo, successor, serviceRef }) => {
    const { ref } = await seedEnterpriseApp({ companyName, email: successor, region: 'CN', regNo });
    const approveReqId = randomUUID();
    const approveCmd = { action: 'approve', version: 2, requestId: approveReqId, reason: '升级前已复核批准' };
    const evidenceEnc = encryptPii(
      config.intakeKeys, ref,
      JSON.stringify({
        evidence: {
          legalName: companyName, region: 'CN', registrationNumber: regNo,
          subjectProof: `SUB-${regNo}`, authorityProof: `AUTH-${regNo}`, acceptanceProof: `ACC-${regNo}`,
          successor,
        },
        targetRevision: 'new',
        candidate: 'new',
        approval: { actorId: intakeReviewer.opsUserId, revision: preUpgradeIntakeReviewerRev, version: 3 },
      }),
      'review-evidence',
    );
    assert.equal((await db.query(
      `UPDATE public.admin_application_review
       SET stage = 'approved', kind = 'initial', version = 3, handler_id = $2, handler_revision = $3,
           target_revision = 'new', subject_key = $4, evidence = $5
       WHERE reference = $1 RETURNING reference`,
      [ref, intakeOnlyUser.opsUserId, preUpgradeIntakeHandlerRev, subjectKeyFor('CN', regNo), evidenceEnc],
    )).length, 1);
    await db.query(
      `INSERT INTO public.admin_application_audit(reference, actor_id, action, version, request_id, content)
       VALUES ($1, $2, 'approve', 3, $3, $4)`,
      [ref, intakeReviewer.opsUserId, approveReqId,
        encryptPii(config.intakeKeys, ref, JSON.stringify(approveCmd), 'review-action:' + approveReqId)],
    );
    await db.query(
      `INSERT INTO public.enterprise_execution_clearance(reference, review_version, service_reference, expires_at)
       VALUES ($1, 3, $2, now() + interval '2 hours')`,
      [ref, serviceRef],
    );
    return { ref, evidenceEnc };
  };
  const { ref: appApprovedRef } = await seedPreUpgradeApproved({
    companyName: 'PreUpgrade Exec Co', regNo: 'REG-EXEC-01',
    successor: 'exec-owner-01@example.invalid', serviceRef: 'svc-pre-exec-01',
  });
  const { ref: appApprovedRevokedRef } = await seedPreUpgradeApproved({
    companyName: 'PreUpgrade Revoked Co', regNo: 'REG-EXEC-02',
    successor: 'exec-owner-02@example.invalid', serviceRef: 'svc-pre-exec-02',
  });

  // 4) Pre-upgrade already-completed enterprise application (must remain completed after upgrade & role changes).
  const wsCompleted = randomUUID();
  const completedOwnerUser = randomUUID();
  const completedOwnerMember = randomUUID();
  const { ref: appCompletedRef } = await seedPreUpgradeApproved({
    companyName: 'PreUpgrade Done Co', regNo: 'REG-DONE-01',
    successor: 'done-owner-01@example.invalid', serviceRef: 'svc-pre-done-01',
  });
  await db.scoped(wsCompleted, async () => {
    const execReqId = randomUUID();
    const execCmd = { action: 'execute', version: 3, requestId: execReqId, reason: '升级前已完成执行' };
    await db.query(
      `INSERT INTO public.workspace(id, name, updated_at) VALUES ($1, 'PreUpgrade Done Co', now())`,
      [wsCompleted],
    );
    await db.query(
      `INSERT INTO public.users(id, email, status, password_hash, updated_at)
       VALUES ($1, 'done-owner-01@example.invalid', 'pending_activation', NULL, now())`,
      [completedOwnerUser],
    );
    await db.query(
      `INSERT INTO public.membership(id, user_id, workspace_id, role, status)
       VALUES ($1, $2, $3, 'admin', 'pending_activation')`,
      [completedOwnerMember, completedOwnerUser, wsCompleted],
    );
    await db.query(
      `INSERT INTO public.enterprise(id, workspace_id, legal_name, registration_region, registration_number,
         verification_status, owner_membership_id, updated_at)
       VALUES (gen_random_uuid(), $1, 'PreUpgrade Done Co', 'CN', 'REG-DONE-01', 'verified', $2, now())`,
      [wsCompleted, completedOwnerMember],
    );
    await db.query(`UPDATE public.admin_application_review SET version = 4 WHERE reference = $1`, [appCompletedRef]);
    await db.query(
      `INSERT INTO public.admin_application_audit(reference, actor_id, action, version, request_id, content)
       VALUES ($1, $2, 'execute', 4, $3, $4)`,
      [appCompletedRef, intakeReviewer.opsUserId, execReqId,
        encryptPii(config.intakeKeys, appCompletedRef, JSON.stringify(execCmd), 'review-action:' + execReqId)],
    );
    await db.query(
      `UPDATE public.enterprise_execution_clearance
       SET executed_at = clock_timestamp(), executed_by = $2, workspace_id = $3, owner_id = $4
       WHERE reference = $1 AND review_version = 3`,
      [appCompletedRef, intakeReviewer.opsUserId, wsCompleted, completedOwnerMember],
    );
  });

  // Apply the role and subsequent admin schema migrations in sequence and re-verify admin principal permissions.
  await owner.query(migration('20261228170000_admin_super_admin_role'));
  await owner.query(migration('20261228170100_validate_admin_super_admin_role'));
  await owner.query(migration('20261229121000_admin_document_bytes_and_direct_apply'));
  await owner.query(migration('20261229121100_validate_admin_document_bytes_and_direct_apply'));
  await admin.verify();

  // Verify the two-phase constraint is validated AND all pre-existing four roles kept their exact values.
  const constraints = await db.query(`
    SELECT conname, convalidated, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'public.admin_workspace_grant'::regclass AND conname = 'admin_workspace_grant_role_check'`);
  assert.equal(constraints.length, 1);
  assert.equal(constraints[0].convalidated, true);
  assert.match(constraints[0].def, /'super_admin'/);

  for (const [user, expectedRole] of [
    [supportUser, 'support'], [operatorUser, 'operator'], [legacyReviewer, 'reviewer'], [financeUser, 'finance'],
  ]) {
    const [persisted] = await db.scoped(wsA, async () => {
      await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [user.opsUserId]);
      return db.query(`SELECT role FROM public.admin_workspace_grant WHERE ops_user_id = $1 AND workspace_id = $2`,
        [user.opsUserId, wsA]);
    });
    assert.equal(persisted?.role, expectedRole, `Pre-existing role ${expectedRole} must remain unchanged after migration`);
  }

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

  // Enroll explicit super_admin after migration.
  const superAdmin = await enrollOperator(db, config, {
    email: 'super@example.invalid', password: 'SuperPassword!1',
    grants: [{ workspaceId: wsA, role: 'super_admin' }, { workspaceId: wsB, role: 'super_admin' }],
  });

  // Seed cross-category evidence:
  // wsA: 101 newer sources + 1 older cost + 1 older database + 1 older backup
  // (proves neither cost nor database/backup is ever truncated by 101 newer sources).
  // wsB: 101 newer costs + 1 older source (proves source is never truncated by costs for super_admin).
  await db.scoped(wsA, async () => {
    await db.query(`INSERT INTO public.admin_evidence
      (workspace_id, kind, resource_id, label, reference, observed_at, valid_until, data_at, isolated, payload)
      VALUES
       ($1, 'cost', 'exec-alpha-old', 'Alpha 费用', 'ref-cost-1', now() - interval '10 minutes', now() + interval '1 hour', NULL, false,
       '{"executionId":"exec-alpha-old","attempts":[{"provider":"p1","accountId":"acc1","requestId":null,"attemptId":"a1"}],"deliveryIds":[],"receipts":[]}'::jsonb),
       ($1, 'database', 'db-alpha-old', 'Alpha 数据库', 'ref-db-1', now() - interval '12 minutes', now() + interval '1 hour', now() - interval '13 minutes', false,
       '{"status":"healthy","owner":"数据运维"}'::jsonb),
       ($1, 'backup', 'bak-alpha-old', 'Alpha 备份', 'ref-bak-1', now() - interval '14 minutes', now() + interval '1 hour', now() - interval '15 minutes', false,
       '{"status":"verified","owner":"数据运维","coverage":"全量","recovery":"演练通过","targetSeconds":300,"actualSeconds":120,"lossSeconds":0,"drillAt":"2026-12-28T00:00:00.000Z"}'::jsonb)`,
      [wsA]);
    for (let i = 0; i < 101; i++) {
      await db.query(`INSERT INTO public.admin_evidence
        (workspace_id, kind, resource_id, label, reference, observed_at, valid_until, data_at, isolated, payload)
        VALUES ($1, 'source', $2, $3, $4, now() - make_interval(secs => $5), now() + interval '1 hour', now() - interval '2 minutes', false,
         '{"status":"healthy","owner":"数据运维"}'::jsonb)`,
        [wsA, `src-alpha-${String(i).padStart(3, '0')}`, `Alpha 来源 ${i}`, `ref-src-${i}`, i + 1]);
    }
    // Seed document audit containing free-text reason + unknown/nested keys, plus support audits (valid enum & disallowed free text).
    await db.query(`INSERT INTO public.admin_document_audit(id, workspace_id, actor, action, detail)
      VALUES (gen_random_uuid(), $1, $2, 'proposed',
        '{"reason":"SYNTHETIC-FREE-TEXT-SECRET","secretNote":"DO-NOT-LEAK","nested":{"leak":true},"version":2,"kind":"workspace","state":"proposed"}'::jsonb)`,
      [wsA, operatorUser.opsUserId]);
    await db.query(`INSERT INTO public.admin_support_audit(id, workspace_id, actor_id, action, detail)
      VALUES
        (gen_random_uuid(), $1, $2, 'create',
         '{"reason":"customer","before":"waiting","after":"reviewed","version":1,"extraSecret":"HIDDEN"}'::jsonb),
        (gen_random_uuid(), $1, $2, 'transfer',
         '{"reason":"FREE-TEXT-DISALLOWED","before":"bad_state","after":"waiting","version":2}'::jsonb)`,
      [wsA, supportUser.opsUserId]);
  });
  await db.scoped(wsB, async () => {
    await db.query(`INSERT INTO public.admin_evidence
      (workspace_id, kind, resource_id, label, reference, observed_at, valid_until, data_at, isolated, payload)
      VALUES ($1, 'source', 'src-beta-old', 'Beta 来源', 'ref-beta-src', now() - interval '10 minutes', now() + interval '1 hour', now() - interval '11 minutes', false,
       '{"status":"healthy","owner":"数据运维"}'::jsonb)`,
      [wsB]);
    for (let i = 0; i < 101; i++) {
      const execId = `exec-beta-${String(i).padStart(3, '0')}`;
      await db.query(`INSERT INTO public.admin_evidence
        (workspace_id, kind, resource_id, label, reference, observed_at, valid_until, data_at, isolated, payload)
        VALUES ($1, 'cost', $2, $3, $4, now() - make_interval(secs => $5), now() + interval '1 hour', NULL, false, $6::jsonb)`,
        [wsB, execId, `Beta 费用 ${i}`, `ref-beta-cost-${i}`, i + 1,
          JSON.stringify({ executionId: execId, attempts: [{ provider: 'p1', accountId: 'acc1', requestId: null, attemptId: 'a1' }], deliveryIds: [], receipts: [] })]);
    }
  });

  const access = new AdminAccessService(config);
  const sessions = new AdminSessionService(config, admin, access);
  await sessions.onModuleInit();
  const evidence = new AdminEvidenceService(admin, access);
  const support = new AdminSupportService(admin, access);
  const acquisition = new AdminAcquisitionService(admin, access);
  const limits = new AdminDocumentLimitsService(admin, access);
  const applications = new ApplicationsService(admin, access, config);
  const applicationsExec = new ApplicationsService(admin, access, { ...config, enterpriseExecution: true });

  const loginAs = async (user, offsetMs = 0) => {
    const res = await sessions.login({ email: user.email, password: user.password, code: user.code(offsetMs) }, '127.0.0.1');
    const actor = await sessions.claims(res.token);
    assert.ok(actor);
    return { actor, data: res.data, token: res.token };
  };

  // 1. Super admin checks with independent expected action table + independent category pagination + sanitized audit.
  const superSess = await loginAs(superAdmin);
  assert.equal(superSess.data.workspaces.length, 2);
  assert.equal(superSess.data.workspaces[0].consoleRole, 'super_admin');
  assert.deepEqual(superSess.data.workspaces[0].actions, EXPECTED_SUPER_ADMIN_ACTIONS);

  // P1-03 & P2-04 forward: 101 newer sources in wsA must not hide older cost, database or backup receipts.
  const superCostOnly = await evidence.query(superSess.actor, wsA, '', 'cost');
  assert.equal(superCostOnly.truncated, false);
  assert.deepEqual(superCostOnly.sources, []);
  assert.deepEqual(superCostOnly.databases, []);
  assert.deepEqual(superCostOnly.backups, []);
  assert.deepEqual(superCostOnly.costs.map(c => c.id), ['exec-alpha-old']);
  const superStorageOnly = await evidence.query(superSess.actor, wsA, '', 'storage');
  assert.equal(superStorageOnly.truncated, false);
  assert.deepEqual(superStorageOnly.sources, []);
  assert.deepEqual(superStorageOnly.costs, []);
  assert.ok(superStorageOnly.databases.some(d => d.id === 'db-alpha-old'));
  assert.ok(superStorageOnly.backups.some(b => b.id === 'bak-alpha-old'));
  const superSourcesOnly = await evidence.query(superSess.actor, wsA, '', 'sources');
  assert.equal(superSourcesOnly.truncated, true);
  assert.equal(superSourcesOnly.sources.length, 100);
  assert.deepEqual(superSourcesOnly.databases, []);
  assert.deepEqual(superSourcesOnly.backups, []);
  assert.deepEqual(superSourcesOnly.costs, []);
  const superOpsWsA = await evidence.query(superSess.actor, wsA, '', 'ops');
  assert.equal(superOpsWsA.truncated, true);
  assert.equal(superOpsWsA.sources.length, 100);
  assert.ok(superOpsWsA.databases.some(d => d.id === 'db-alpha-old'));
  assert.ok(superOpsWsA.backups.some(b => b.id === 'bak-alpha-old'));
  assert.deepEqual(superOpsWsA.costs, []);
  const superAllWsA = await evidence.query(superSess.actor, wsA, '', 'all');
  assert.equal(superAllWsA.sources.length, 100);
  assert.ok(superAllWsA.databases.some(d => d.id === 'db-alpha-old'));
  assert.ok(superAllWsA.backups.some(b => b.id === 'bak-alpha-old'));
  assert.deepEqual(superAllWsA.costs.map(c => c.id), ['exec-alpha-old']);
  assert.equal(superAllWsA.truncated, true);

  // P1-03 reverse: 101 newer costs in wsB must not hide the older source receipt.
  const superOpsOnly = await evidence.query(superSess.actor, wsB, '', 'ops');
  assert.equal(superOpsOnly.truncated, false);
  assert.deepEqual(superOpsOnly.costs, []);
  assert.deepEqual(superOpsOnly.sources.map(s => s.id), ['src-beta-old']);
  const superAllWsB = await evidence.query(superSess.actor, wsB, '', 'all');
  assert.equal(superAllWsB.costs.length, 100);
  assert.deepEqual(superAllWsB.sources.map(s => s.id), ['src-beta-old']);
  assert.equal(superAllWsB.truncated, true);

  // P1-01 sanitized audit summary: free-text proposal reason & unknown/nested keys stripped; valid support enum preserved.
  const superAudit = await evidence.audit(superSess.actor, wsA, '');
  assert.equal(superAudit.readOnly, false);
  assert.equal(superAudit.canEmergency, true);
  assert.equal(superAudit.previewLimit, 50);
  const serializedAudit = JSON.stringify(superAudit);
  assert.ok(!serializedAudit.includes('SYNTHETIC-FREE-TEXT-SECRET'));
  assert.ok(!serializedAudit.includes('DO-NOT-LEAK'));
  assert.ok(!serializedAudit.includes('FREE-TEXT-DISALLOWED'));
  assert.ok(!serializedAudit.includes('HIDDEN'));
  const docProposalRow = superAudit.items.find(i => i.source === 'document' && i.action === 'proposed');
  assert.ok(docProposalRow);
  assert.deepEqual(docProposalRow.summary, { kind: 'workspace', state: 'proposed', version: 2 });
  const supportCreateRow = superAudit.items.find(i => i.source === 'support' && i.action === 'create');
  assert.ok(supportCreateRow);
  assert.deepEqual(supportCreateRow.summary, { reason: 'customer', before: 'waiting', after: 'reviewed', version: 1 });
  const supportTransferRow = superAudit.items.find(i => i.source === 'support' && i.action === 'transfer');
  assert.ok(supportTransferRow);
  assert.deepEqual(supportTransferRow.summary, { after: 'waiting', version: 2 });
  // Direct unit check on sanitizeAuditDetail.
  assert.deepEqual(sanitizeAuditDetail('document', { reason: 'free text', version: 3 }), { version: 3 });

  const superPeople = await support.people(superSess.actor, wsA, '');
  assert.equal(superPeople.people.length, 1);

  // P2-01 high-risk guard checks confirmation fields AND exact server-derived target/consequence binding.
  await assert.rejects(
    admin.$transaction(tx => access.requireHighRisk(tx, superSess.actor, wsA, 'high_risk.delete', {
      targetId: wsA, targetLabel: 'Alpha', consequence: '擦除合成记录', confirmed: false,
    })),
    httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'),
  );
  await assert.rejects(
    admin.$transaction(tx => access.requireHighRisk(tx, superSess.actor, wsA, 'high_risk.emergency', {
      targetId: wsB, targetLabel: 'Alpha Corp', consequence: '暂停测试空间外发', confirmed: true,
    }, { targetId: wsA, targetLabel: 'Alpha Corp', consequence: '暂停测试空间外发' })),
    httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'),
  );
  // Negated consequence containing the original phrase as a substring MUST be rejected.
  await assert.rejects(
    admin.$transaction(tx => access.requireHighRisk(tx, superSess.actor, wsA, 'high_risk.emergency', {
      targetId: wsA, targetLabel: 'Alpha Corp', consequence: '不会暂停测试空间外发', confirmed: true,
    }, { targetId: wsA, targetLabel: 'Alpha Corp', consequence: '暂停测试空间外发' })),
    httpError(400, 'HIGH_RISK_CONFIRMATION_REQUIRED'),
  );
  const confirmed = await admin.$transaction(tx => access.requireHighRisk(tx, superSess.actor, wsA, 'high_risk.emergency', {
    targetId: wsA, targetLabel: ' Alpha Corp ', consequence: ' 暂停测试空间外发 ', confirmed: true,
  }, { targetId: wsA, targetLabel: 'Alpha Corp', consequence: '暂停测试空间外发' }));
  assert.equal(confirmed.scope.consoleRole, 'super_admin');

  // Workspace super_admin without intake_role cannot access enterprise intake.
  await assert.rejects(applications.list(superSess.actor, { page: 1 }), httpError(403, 'ADMIN_ACCESS_DENIED'));

  // P1-02 & P2-03 real-DB upgrade continuity:
  // (a) Pre-upgrade intake reviewing/pending_review/approved/completed applications continue cleanly when grants are unchanged.
  const intakeSess = await loginAs(intakeOnlyUser);
  assert.equal(intakeSess.data.intakeRole, 'handler');
  assert.deepEqual(intakeSess.data.workspaces, []);
  const detailBeforeRevoke = await applications.process(intakeSess.actor, appRef);
  assert.equal(detailBeforeRevoke.handlerValid, true);
  await assert.rejects(evidence.query(intakeSess.actor, wsA, '', 'all'), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(evidence.audit(intakeSess.actor, wsA, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));

  const intakeReviewerSess = await loginAs(intakeReviewer);
  assert.equal(intakeReviewerSess.data.intakeRole, 'reviewer');
  assert.equal(intakeReviewerSess.data.workspaces[0].consoleRole, 'ops_support');

  // (a1) Pre-upgrade pending_review -> approve full real-DB transition.
  const approvedPending = await applications.process(intakeReviewerSess.actor, appPendingRef, {
    action: 'approve', version: 2, requestId: randomUUID(), reason: '升级后复核通过存量申请',
  });
  assert.equal(approvedPending.stage, 'approved');
  assert.equal(approvedPending.version, 3);
  assert.equal(approvedPending.handlerValid, true);
  const [persistedPending] = await db.query(
    `SELECT stage, version FROM public.admin_application_review WHERE reference = $1`, [appPendingRef],
  );
  assert.deepEqual(persistedPending, { stage: 'approved', version: 3 });

  // (a2) Pre-upgrade approved -> execute under enterpriseExecution=true (exercises runExecution() preview + apply in real PostgreSQL 18).
  const execPreview = await applicationsExec.process(intakeReviewerSess.actor, appApprovedRef);
  assert.equal(execPreview.execution?.state, 'ready');
  const execDone = await applicationsExec.process(intakeReviewerSess.actor, appApprovedRef, {
    action: 'execute', version: 3, requestId: randomUUID(), reason: '升级后执行存量已批企业开通',
  });
  assert.equal(execDone.stage, 'approved');
  assert.equal(execDone.version, 4);
  assert.equal(execDone.execution?.state, 'completed');
  assert.ok(execDone.execution?.workspaceId);
  const [createdEnt] = await db.query(
    `SELECT workspace_id, legal_name, verification_status FROM public.enterprise WHERE workspace_id = $1`,
    [execDone.execution.workspaceId],
  );
  assert.deepEqual(createdEnt, {
    workspace_id: execDone.execution.workspaceId,
    legal_name: 'PreUpgrade Exec Co',
    verification_status: 'verified',
  });

  // (a3) Pre-upgrade already-completed enterprise application preserves completed state (both flags off & on).
  const completedReadOff = await applications.process(intakeReviewerSess.actor, appCompletedRef);
  assert.equal(completedReadOff.stage, 'approved');
  assert.equal(completedReadOff.execution?.state, 'completed');
  assert.equal(completedReadOff.execution?.workspaceId, wsCompleted);
  const completedReadOn = await applicationsExec.process(intakeReviewerSess.actor, appCompletedRef);
  assert.equal(completedReadOn.execution?.state, 'completed');
  assert.equal(completedReadOn.execution?.workspaceId, wsCompleted);

  const opGrantCheck = await admin.$transaction(tx =>
    access.proposalGrants(tx, superSess.actor, wsA, [operatorUser.opsUserId]));
  assert.equal(opGrantCheck.get(operatorUser.opsUserId)?.revision, preUpgradeOperatorProposalRev);

  // 2. All three legacy ops roles map to ops_support, preserve least privilege, never read costs, and never become super_admin.
  const supportSess = await loginAs(supportUser);
  const operatorSess = await loginAs(operatorUser);
  const reviewerSess = await loginAs(legacyReviewer);

  // (b) Pre-upgrade persisted document-limit proposal is visible in inspect() and approvable in approve(),
  // while pre-upgrade applied record remains applied.
  const inspectedBefore = await limits.inspect(reviewerSess.actor, wsA);
  assert.ok(inspectedBefore.changes.some(c => c.id === preDocApproveId && c.state === 'proposed' && c.own === false));
  assert.equal(inspectedBefore.changes.find(c => c.id === preDocApproveId)?.snapshot, inspectedBefore.snapshot,
    'unchanged pre-byte proposal must remain reviewable in the admin UI');
  assert.equal(inspectedBefore.entitlement.maxBytesPerWorkspace, null);
  await assert.rejects(limits.applyDirect(operatorSess.actor, wsA, {
    operationId: randomUUID(), expectedVersion: 1, maxPerWorkspace: 25, maxPerCompany: 10,
    maxBytesPerWorkspace: '10485760', reason: 'Contract has no byte grant', snapshot: inspectedBefore.snapshot,
  }), httpError(403, 'ENTITLEMENT_REQUIRED'));
  const approvedDoc = await limits.approve(reviewerSess.actor, wsA, preDocApproveId);
  assert.deepEqual(approvedDoc, { state: 'applied' });
  const persistedChanges = await db.scoped(wsA, () => db.query(
    `SELECT id, state FROM public.admin_document_change WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
    [wsA, [preDocAppliedId, preDocApproveId]],
  ));
  assert.equal(persistedChanges.find(r => r.id === preDocAppliedId)?.state, 'applied');
  assert.equal(persistedChanges.find(r => r.id === preDocApproveId)?.state, 'applied');
  const [persistedQuota] = await db.scoped(wsA, () => db.query(
    `SELECT max_documents_per_workspace, max_documents_per_company FROM public.workspace_storage_quota WHERE workspace_id = $1`,
    [wsA],
  ));
  assert.deepEqual(persistedQuota, { max_documents_per_workspace: 25, max_documents_per_company: 10 });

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
    await assert.rejects(evidence.query(sess.actor, wsA, '', 'cost'), httpError(403, 'ADMIN_ACCESS_DENIED'));
    const opsEv = await evidence.query(sess.actor, wsA, '', 'all');
    assert.equal(opsEv.sources.length, 100);
    assert.ok(opsEv.databases.some(d => d.id === 'db-alpha-old'));
    assert.ok(opsEv.backups.some(b => b.id === 'bak-alpha-old'));
    assert.deepEqual(opsEv.costs, []);
    const opsStorageEv = await evidence.query(sess.actor, wsA, '', 'storage');
    assert.equal(opsStorageEv.truncated, false);
    assert.deepEqual(opsStorageEv.sources, []);
    assert.ok(opsStorageEv.databases.some(d => d.id === 'db-alpha-old'));
    assert.ok(opsStorageEv.backups.some(b => b.id === 'bak-alpha-old'));
    assert.deepEqual(opsStorageEv.costs, []);
    await assert.rejects(
      admin.$transaction(tx => access.requireHighRisk(tx, sess.actor, wsA, 'high_risk.delete', {
        targetId: wsA, targetLabel: 'Alpha', consequence: '尝试擦除', confirmed: true,
      })),
      httpError(403, 'ADMIN_ACCESS_DENIED'),
    );
    await assert.rejects(support.people(sess.actor, wsB, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));
  }

  await assert.rejects(admin.$transaction(tx => access.require(tx, supportSess.actor, wsA, 'quota.change')), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(admin.$transaction(tx => access.require(tx, supportSess.actor, wsA, 'quota.approve')), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(admin.$transaction(tx => access.require(tx, operatorSess.actor, wsA, 'quota.approve')), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(admin.$transaction(tx => access.require(tx, reviewerSess.actor, wsA, 'quota.change')), httpError(403, 'ADMIN_ACCESS_DENIED'));

  // 3. Finance/Audit is strictly read-only: costs + sanitized audit only; ops/sources/storage scope & every write/diagnostic denied.
  const financeSess = await loginAs(financeUser);
  assert.equal(financeSess.data.workspaces[0].consoleRole, 'finance_audit');
  await assert.rejects(evidence.query(financeSess.actor, wsA, '', 'ops'), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(evidence.query(financeSess.actor, wsA, '', 'sources'), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(evidence.query(financeSess.actor, wsA, '', 'storage'), httpError(403, 'ADMIN_ACCESS_DENIED'));
  const finEv = await evidence.query(financeSess.actor, wsA, '', 'cost');
  assert.deepEqual(finEv.sources, []);
  assert.deepEqual(finEv.databases, []);
  assert.deepEqual(finEv.backups, []);
  assert.deepEqual(finEv.costs.map(c => c.id), ['exec-alpha-old']);
  const finAudit = await evidence.audit(financeSess.actor, wsA, '');
  assert.equal(finAudit.readOnly, true);
  assert.equal(finAudit.canEmergency, false);
  assert.ok(!JSON.stringify(finAudit).includes('SYNTHETIC-FREE-TEXT-SECRET'));

  await assert.rejects(support.people(financeSess.actor, wsA, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(support.cases(financeSess.actor, wsA, ''), httpError(403, 'ADMIN_ACCESS_DENIED'));
  await assert.rejects(
    support.create(financeSess.actor, wsA, {
      requestId: randomUUID(), ownerId: financeUser.opsUserId,
      reason: 'unknown', nextStep: 'attempt write', reviewAt: new Date(Date.now() + 60_000),
    }),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );
  await assert.rejects(support.change(financeSess.actor, wsA, randomUUID(), { action: 'close', version: 1 }), httpError(403, 'ADMIN_ACCESS_DENIED'));
  assert.equal(typeof support.simulate, 'undefined');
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

  // 4. Existing sessions NEVER inherit newly granted or expanded permissions, even when legacyVersion exists for persisted approvals.
  // 4a. Signed pre-v2 session for unchanged supportUser AND unchanged intakeOnlyUser must BOTH return 401.
  for (const [targetUser, includeIntake] of [[supportUser, false], [intakeOnlyUser, true]]) {
    const { sessionDigest: legacyDigest } = await computePreV2SessionDigest(db, wsA, targetUser.opsUserId, { includeIntake });
    const legacySessionId = randomUUID();
    await db.query(
      `INSERT INTO public.admin_session(id, ops_user_id, authorization_version, expires_at)
       VALUES ($1, $2, $3, now() + interval '20 minutes')`,
      [legacySessionId, targetUser.opsUserId, legacyDigest],
    );
    const nowSec = Math.floor(Date.now() / 1000);
    const legacyToken = await new SignJWT({ version: legacyDigest, amr: ['pwd', 'otp'] })
      .setProtectedHeader({ alg: 'HS256', typ: 'gain-admin-session+jwt' })
      .setIssuer('gain-saas:admin').setAudience(config.origin)
      .setSubject(targetUser.opsUserId).setJti(legacySessionId)
      .setIssuedAt(nowSec).setExpirationTime(nowSec + 600).sign(config.signingKey);
    const legacyActor = await sessions.claims(legacyToken);
    assert.ok(legacyActor);
    await assert.rejects(
      admin.$transaction(tx => access.session(tx, legacyActor)),
      httpError(401, 'ADMIN_SESSION_INVALID'),
    );
  }

  // 4b. Real role upgrade invalidates both active session AND persisted proposal/intake continuity.
  assert.equal(ADMIN_AUTH_POLICY_VERSION, 'admin-roles-v2');
  await db.scoped(wsA, async () => {
    await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [supportUser.opsUserId]);
    await db.query(`UPDATE public.admin_workspace_grant SET role = 'super_admin' WHERE ops_user_id = $1 AND workspace_id = $2`,
      [supportUser.opsUserId, wsA]);
  });
  await assert.rejects(admin.$transaction(tx => access.session(tx, supportSess.actor)), httpError(401, 'ADMIN_SESSION_INVALID'));
  await assert.rejects(evidence.audit(supportSess.actor, wsA, ''), httpError(401, 'ADMIN_SESSION_INVALID'));

  // Promoting operator to super_admin invalidates its remaining pre-upgrade operator proposal in inspect() and approve().
  await db.scoped(wsA, async () => {
    await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [operatorUser.opsUserId]);
    await db.query(`UPDATE public.admin_workspace_grant SET role = 'super_admin' WHERE ops_user_id = $1 AND workspace_id = $2`,
      [operatorUser.opsUserId, wsA]);
  });
  const opGrantAfterChange = await admin.$transaction(tx =>
    access.proposalGrants(tx, superSess.actor, wsA, [operatorUser.opsUserId]));
  assert.notEqual(opGrantAfterChange.get(operatorUser.opsUserId)?.revision, preUpgradeOperatorProposalRev);
  const inspectedAfterPromotion = await limits.inspect(reviewerSess.actor, wsA);
  assert.ok(!inspectedAfterPromotion.changes.some(c => c.id === preDocInvalidateId));
  await assert.rejects(
    limits.approve(reviewerSess.actor, wsA, preDocInvalidateId),
    httpError(409, 'REQUESTER_AUTHORIZATION_CHANGED'),
  );
  const [supersededDoc] = await db.scoped(wsA, () => db.query(
    `SELECT state FROM public.admin_document_change WHERE workspace_id = $1 AND id = $2`,
    [wsA, preDocInvalidateId],
  ));
  assert.equal(supersededDoc.state, 'superseded');

  // Changing intakeReviewer's workspace grant invalidates its pre-upgrade approval revision on appApprovedRevokedRef,
  // while leaving already-completed appCompletedRef untouched.
  await db.scoped(wsA, async () => {
    await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [intakeReviewer.opsUserId]);
    await db.query(`UPDATE public.admin_workspace_grant SET role = 'operator' WHERE ops_user_id = $1 AND workspace_id = $2`,
      [intakeReviewer.opsUserId, wsA]);
  });
  await assert.rejects(admin.$transaction(tx => access.session(tx, intakeReviewerSess.actor)), httpError(401, 'ADMIN_SESSION_INVALID'));
  const intakeReviewerRelogin = await loginAs(intakeReviewer, 30_000);
  const revokedExecPreview = await applicationsExec.process(intakeReviewerRelogin.actor, appApprovedRevokedRef);
  assert.equal(revokedExecPreview.execution?.state, 'waiting');
  await assert.rejects(
    applicationsExec.process(intakeReviewerRelogin.actor, appApprovedRevokedRef, {
      action: 'execute', version: 3, requestId: randomUUID(), reason: '尝试在授权变更后执行旧批准',
    }),
    httpError(403, 'ADMIN_ACCESS_DENIED'),
  );
  const completedAfterRoleChange = await applicationsExec.process(intakeReviewerRelogin.actor, appCompletedRef);
  assert.equal(completedAfterRoleChange.execution?.state, 'completed');
  assert.equal(completedAfterRoleChange.execution?.workspaceId, wsCompleted);

  // Granting super_admin to intakeOnlyUser invalidates both its old session AND its pre-upgrade handlerRevision.
  await db.scoped(wsA, async () => {
    await db.query(`SELECT set_config('app.current_admin_user_id', $1, true)`, [intakeOnlyUser.opsUserId]);
    await db.query(`INSERT INTO public.admin_workspace_grant(ops_user_id, workspace_id, role, expires_at)
      VALUES ($1, $2, 'super_admin', now() + interval '2 hours')`, [intakeOnlyUser.opsUserId, wsA]);
  });
  await assert.rejects(admin.$transaction(tx => access.session(tx, intakeSess.actor)), httpError(401, 'ADMIN_SESSION_INVALID'));
  // Even after re-login as intake + super_admin (next TOTP step in window=1), the pre-upgrade handlerRevision is no longer valid because grants changed.
  const intakeRelogin = await loginAs(intakeOnlyUser, 30_000);
  const detailAfterGrantChange = await applications.process(intakeRelogin.actor, appRef);
  assert.equal(detailAfterGrantChange.handlerValid, false);

  // Adding intake_role to financeUser invalidates its existing session.
  await db.query(
    `UPDATE public.admin_identity SET intake_role = 'handler', intake_expires_at = now() + interval '1 hour'
     WHERE ops_user_id = $1`,
    [financeUser.opsUserId],
  );
  await assert.rejects(admin.$transaction(tx => access.session(tx, financeSess.actor)), httpError(401, 'ADMIN_SESSION_INVALID'));

  // 5. Logout revokes session and blocks reuse.
  await sessions.revoke(superSess.token);
  await assert.rejects(admin.$transaction(tx => access.session(tx, superSess.actor)), httpError(401, 'ADMIN_SESSION_INVALID'));
  const [revokedRow] = await db.query(
    `SELECT revoked_at IS NOT NULL AS revoked FROM public.admin_session WHERE id = $1`,
    [superSess.actor.sessionId],
  );
  assert.equal(revokedRow.revoked, true);
  } finally {
    await docStub.close();
  }
});
