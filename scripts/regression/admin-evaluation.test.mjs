// Exercise PR 04 (Evaluation sets, labels, precision@k report and Chapman coverage) end-to-end
// against dual isolated PostgreSQL 18 databases (SaaS DB + FORCE-RLS simulated Engine Evaluation DB):
// - strict workspace diagnose authorization (finance, cross-workspace, platform-only, intake-only -> 403, 0 bridge/engine calls)
// - strict path-only workspaceId binding (reject bad UUID, sentinel, query/body workspaceId override -> 400)
// - cross-workspace setId / engineRunId / SaaS task_run.id / icpId / canonicalCompanyId -> unified 404, 0 engine calls
// - OpsDatabase unavailable -> 503 EVALUATION_DB_UNAVAILABLE (never silent empty list)
// - exact precision@k denominators (evaluated=min(k, candidates), precisionAtK=1/3, precisionAtLabeledK=1/2, null when 0)
// - exact Chapman dual-source coverage (A=3,B=2,overlap=1 -> union=4, estimate=5, ciHigh=7.771859, recall=0.8, dedup, ZERO_OVERLAP, EMPTY_SOURCE)
// - zero side-effect writes on all admin GET endpoints + SaaS audit_log readback.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { api, createEmployeeFixture, migration } from './employee-postgres-fixture.mjs';

const { NestFactory } = api('@nestjs/core');
const { Module } = api('@nestjs/common');
const express = api('express');
const { EncryptJWT, createLocalJWKSet, jwtVerify } = api('jose');
const argon2 = api('argon2');
const { TOTP } = api('otpauth');
const { Pool } = api('pg');
const { OpsPg } = api('@gain-saas/ops-pg');

const { AdminAccessService } = api('./dist/admin/access.service.js');
const { AdminBridgeClient } = api('./dist/admin/admin-bridge.client.js');
const { AdminEvaluationService } = api('./dist/admin/evaluation.service.js');
const { AdminSessionService } = api('./dist/admin/session.service.js');
const {
  canonicalEvaluationRegion,
  projectCoverageHistoryItem,
  projectCoverageReport,
  projectEvaluationReport,
  projectEvaluationRunOption,
  projectEvaluationSetSummary,
  projectEvaluationSetView,
} = api('./dist/shared/evaluation.dto.js');
const { AdminBridgeEvaluationController } = api('./dist/admin-bridge/admin-bridge-evaluation.controller.js');
const {
  ADMIN_BRIDGE_EVALUATION_TIMEOUT_MS,
  AdminBridgeEvaluationService,
} = api('./dist/admin-bridge/admin-bridge-evaluation.service.js');
const { AdminBridgeGuard } = api('./dist/admin-bridge/admin-bridge.guard.js');
const { OpsDatabase } = api('./dist/ops/ops-database.service.js');
const { OpsEngineClient } = api('./dist/ops/ops-engine.client.js');
const { OpsPlatformCapabilitiesService } = api('./dist/ops/ops-platform-capabilities.service.js');
const { EngineTokenSigner, OPS_ENGINE_WORKSPACE } = api('./dist/service/engine-token.signer.js');
const { AuditService } = api('./dist/shared/audit.service.js');
const { APP_CONFIG } = api('./dist/shared/config.module.js');
const { GlobalHttpExceptionFilter } = api('./dist/shared/http-exception.filter.js');
const { parsePiiKeyring } = api('./dist/shared/pii-crypto.js');
const { PrismaService } = api('./dist/shared/prisma.service.js');

const httpError = (status, code) => (error) =>
  error?.getStatus?.() === status &&
  (error?.getResponse?.()?.code === code || error?.getResponse?.()?.error?.code === code);

function candidateKey(entry) {
  if (entry.canonicalCompanyId) return `canonical:${entry.canonicalCompanyId.toLowerCase()}`;
  const domain = entry.domain?.trim().toLowerCase();
  if (domain) return `domain:${domain}`;
  const name = entry.name?.trim().replace(/\s+/gu, ' ').toLowerCase();
  if (name) {
    const country = (entry.country ?? '').trim().toUpperCase();
    return `name:${name}|${country}`;
  }
  throw new Error('EVALUATION_LABEL_CANDIDATE_MISSING');
}

function coverageIdentityKey({ region, category, sourceA, sourceB, countA, countB, overlap }) {
  const canonical = [
    'chapman/v1',
    region.trim().toLowerCase(),
    category.trim().toLowerCase(),
    sourceA,
    sourceB,
    String(countA),
    String(countB),
    String(overlap),
  ].join('|');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function computeChapman(n1, n2, overlap) {
  const observedUnion = n1 + n2 - overlap;
  if (n1 === 0 || n2 === 0) {
    return {
      estimable: false,
      estimator: 'chapman/v1',
      observedUnion,
      reason: 'EMPTY_SOURCE',
      estimate: null,
      ciLow: null,
      ciHigh: null,
      recallEstimate: null,
      warning: null,
    };
  }
  const estimate = ((n1 + 1) * (n2 + 1)) / (overlap + 1) - 1;
  const variance =
    ((n1 + 1) * (n2 + 1) * (n1 - overlap) * (n2 - overlap)) /
    ((overlap + 1) * (overlap + 1) * (overlap + 2));
  const half = 1.96 * Math.sqrt(variance);
  const ciLow = Math.min(Math.max(estimate - half, observedUnion), estimate);
  const ciHigh = Math.max(estimate + half, estimate);
  return {
    estimable: true,
    estimator: 'chapman/v1',
    observedUnion,
    reason: null,
    estimate,
    ciLow,
    ciHigh,
    recallEstimate: observedUnion / estimate,
    warning: overlap === 0 ? 'ZERO_OVERLAP' : null,
  };
}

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

test('admin evaluation enforces workspace diagnose isolation, RLS ownership checks, exact precision@k and Chapman coverage', async () => {
  const db = createEmployeeFixture();
  const { owner, app, admin, appUrl } = await db.prepareDatabase('20261228190000_admin_platform_role');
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
  const ownerUserA = randomUUID();
  const ownerUserB = randomUUID();
  const taskA = randomUUID();
  const taskB = randomUUID();
  const saasTaskRunIdA = randomUUID();
  const engineRunIdA = randomUUID();
  const saasTaskRunIdB = randomUUID();
  const engineRunIdB = randomUUID();
  const saasTaskRunNoEngine = randomUUID();

  for (const [id, name, uid, taskId, trId, engRunId] of [
    [wsA, 'Alpha Eval Corp', ownerUserA, taskA, saasTaskRunIdA, engineRunIdA],
    [wsB, 'Beta Eval Corp', ownerUserB, taskB, saasTaskRunIdB, engineRunIdB],
  ]) {
    await db.scoped(id, async () => {
      await db.query(
        `INSERT INTO public.workspace(id, name, onboarding_company_id, onboarding_completed_at, updated_at)
         VALUES ($1, $2, gen_random_uuid(), now(), now())`,
        [id, name],
      );
      await db.query(
        `INSERT INTO public.acquisition_task(id, workspace_id, name, icp_id, created_by, updated_at)
         VALUES ($1, $2, 'Eval Task', gen_random_uuid(), $3, now())`,
        [taskId, id, uid],
      );
      await db.query(
        `INSERT INTO public.task_run(id, workspace_id, task_id, engine_run_id, requested_by, status)
         VALUES ($1, $2, $3, $4, $5, 'DONE')`,
        [trId, id, taskId, engRunId, uid],
      );
    });
  }
  // Insert a task_run WITHOUT engine_run_id in wsA to verify /runs excludes it.
  await db.scoped(wsA, async () => {
    await db.query(
      `INSERT INTO public.task_run(id, workspace_id, task_id, attempt, engine_run_id, requested_by, status)
       VALUES ($1, $2, $3, 2, NULL, $4, 'QUEUED')`,
      [saasTaskRunNoEngine, wsA, taskA, ownerUserA],
    );
  });

  // Create separate simulated Engine Evaluation database on the SAME private PG18 socket.
  const socketDir = new URL(appUrl).searchParams.get('host');
  assert.ok(socketDir, 'expected private PG18 Unix socket path');
  const engineDbName = `engine_eval_${randomBytes(4).toString('hex')}`;
  const bootstrapPool = new Pool({ host: socketDir, port: 5432, user: 'bootstrap', database: 'postgres', ssl: false });
  try {
    await bootstrapPool.query(`CREATE DATABASE ${engineDbName} OWNER saas_owner`);
    await bootstrapPool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'eval_ops_ro') THEN
          CREATE ROLE eval_ops_ro LOGIN PASSWORD 'eval_ops_ro';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'eval_engine_rw') THEN
          CREATE ROLE eval_engine_rw LOGIN PASSWORD 'eval_engine_rw';
        END IF;
      END $$`);
  } finally {
    await bootstrapPool.end();
  }

  const engineUrlFor = (user) =>
    `postgresql://${user}@localhost/${engineDbName}?host=${encodeURIComponent(socketDir)}`;
  const engineOwnerPool = new Pool({ host: socketDir, port: 5432, user: 'bootstrap', database: engineDbName, ssl: false });
  const engineRwPool = new Pool({ host: socketDir, port: 5432, user: 'eval_engine_rw', database: engineDbName, ssl: false });
  const engineRoUrl = engineUrlFor('eval_ops_ro');

  await engineOwnerPool.query(`
    CREATE OR REPLACE FUNCTION public.current_workspace_id() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    $$;
    CREATE TABLE public.icp_definition (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL,
      name text NOT NULL
    );
    CREATE TABLE public.canonical_company (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL,
      name text NOT NULL,
      domain text,
      country text,
      industry text,
      status text NOT NULL DEFAULT 'ACTIVE'
    );
    CREATE TABLE public.evaluation_set (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL,
      name varchar(200) NOT NULL,
      version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
      icp_id uuid REFERENCES public.icp_definition(id) ON DELETE SET NULL,
      description text,
      created_by varchar(200),
      created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (workspace_id, id),
      UNIQUE (workspace_id, name, version)
    );
    CREATE TABLE public.evaluation_label (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL,
      set_id uuid NOT NULL,
      canonical_company_id uuid,
      domain varchar(253),
      name varchar(400),
      country varchar(64),
      label varchar(8) NOT NULL CHECK (label IN ('POSITIVE', 'NEGATIVE')),
      candidate_key varchar(400) NOT NULL,
      labeled_by varchar(200) NOT NULL,
      labeled_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      note text,
      FOREIGN KEY (workspace_id, set_id) REFERENCES public.evaluation_set(workspace_id, id) ON DELETE RESTRICT,
      UNIQUE (set_id, candidate_key)
    );
    CREATE TABLE public.coverage_estimate (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id uuid NOT NULL,
      region varchar(80) NOT NULL,
      category varchar(200) NOT NULL,
      source_a varchar(128) NOT NULL,
      source_b varchar(128) NOT NULL,
      count_a integer NOT NULL CHECK (count_a >= 0),
      count_b integer NOT NULL CHECK (count_b >= 0),
      overlap_count integer NOT NULL CHECK (overlap_count >= 0 AND overlap_count <= LEAST(count_a, count_b)),
      estimate numeric(20, 6),
      ci_low numeric(20, 6),
      ci_high numeric(20, 6),
      estimator varchar(32) NOT NULL DEFAULT 'chapman/v1',
      identity_key char(64) NOT NULL,
      computed_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (workspace_id, identity_key)
    );
    ALTER TABLE public.icp_definition ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.icp_definition FORCE ROW LEVEL SECURITY;
    CREATE POLICY icp_rls ON public.icp_definition USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());

    ALTER TABLE public.canonical_company ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.canonical_company FORCE ROW LEVEL SECURITY;
    CREATE POLICY cc_rls ON public.canonical_company USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());

    ALTER TABLE public.evaluation_set ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.evaluation_set FORCE ROW LEVEL SECURITY;
    CREATE POLICY es_rls ON public.evaluation_set USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());

    ALTER TABLE public.evaluation_label ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.evaluation_label FORCE ROW LEVEL SECURITY;
    CREATE POLICY el_rls ON public.evaluation_label USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());

    ALTER TABLE public.coverage_estimate ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.coverage_estimate FORCE ROW LEVEL SECURITY;
    CREATE POLICY ce_rls ON public.coverage_estimate USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());

    GRANT USAGE ON SCHEMA public TO eval_ops_ro, eval_engine_rw;
    GRANT EXECUTE ON FUNCTION public.current_workspace_id() TO eval_ops_ro, eval_engine_rw;
    GRANT SELECT ON public.icp_definition, public.canonical_company, public.evaluation_set, public.evaluation_label, public.coverage_estimate TO eval_ops_ro;
    GRANT SELECT, INSERT, UPDATE ON public.evaluation_set, public.evaluation_label TO eval_engine_rw;
    GRANT SELECT, INSERT ON public.coverage_estimate TO eval_engine_rw;
    GRANT SELECT ON public.icp_definition, public.canonical_company TO eval_engine_rw;
  `);

  const icpA = randomUUID();
  const icpB = randomUUID();
  const compA1 = randomUUID();
  const compA2 = randomUUID();
  const compA3 = randomUUID();
  const compB1 = randomUUID();

  await engineOwnerPool.query(
    `INSERT INTO public.icp_definition(id, workspace_id, name) VALUES ($1, $2, 'ICP A'), ($3, $4, 'ICP B')`,
    [icpA, wsA, icpB, wsB],
  );
  await engineOwnerPool.query(
    `INSERT INTO public.canonical_company(id, workspace_id, name, domain, country, industry) VALUES
      ($1, $2, 'Alpha One GmbH', 'alpha-1.example', 'DE', 'industrial'),
      ($3, $2, 'Alpha Two GmbH', 'alpha-2.example', 'DE', 'industrial'),
      ($4, $2, 'Alpha Three GmbH', 'alpha-3.example', 'DE', 'industrial'),
      ($5, $6, 'Beta One GmbH', 'beta-1.example', 'DE', 'industrial')`,
    [compA1, wsA, compA2, compA3, compB1, wsB],
  );

  // Candidate fixture for wsA runA (3 deduped companies, ranked by score desc)
  const runCandidates = new Map([
    [
      `${wsA}:${engineRunIdA}`,
      [
        { canonicalCompanyId: compA1, name: 'Alpha One GmbH', domain: 'alpha-1.example', country: 'DE', verdict: 'FIT', score: 0.92, providers: ['serper', 'exa'] },
        { canonicalCompanyId: compA2, name: 'Alpha Two GmbH', domain: 'alpha-2.example', country: 'DE', verdict: 'FIT', score: 0.81, providers: ['serper'] },
        { canonicalCompanyId: compA3, name: 'Alpha Three GmbH', domain: 'alpha-3.example', country: 'DE', verdict: 'MAYBE', score: 0.65, providers: ['serper'] },
      ],
    ],
  ]);

  // Dual-source coverage company sets per workspace/source/region/category
  const coverageSets = {
    [`${wsA}:DE:industrial`]: {
      serper: [compA1, compA2, compA3], // 3
      exa: [compA1, randomUUID()], // 2 (overlap 1 with serper!)
      zero_a: [compA1, compA2],
      zero_b: [randomUUID(), randomUUID()],
      empty_src: [],
    },
  };

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  let engineHits = 0;
  let engineJwks = null;
  let nextEngineOverride = null;

  const mockEngine = createServer(async (req, res) => {
    engineHits++;
    const auth = req.headers.authorization ?? '';
    assert.ok(auth.startsWith('Bearer '));
    const { payload } = await jwtVerify(auth.slice(7), engineJwks, {
      issuer: 'gain-saas-eval-test',
      audience: 'gain-engine-eval-test',
    });
    assert.deepEqual(payload.roles, ['saas-admin']);
    const ws = String(payload.workspace).toLowerCase();
    assert.notEqual(ws, OPS_ENGINE_WORKSPACE);

    const parsed = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (nextEngineOverride) {
      const handler = nextEngineOverride;
      nextEngineOverride = null;
      await handler(req, res);
      return;
    }

    const withRls = async (fn) => {
      const client = await engineRwPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_workspace_id', $1, true)`, [ws]);
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    };

    try {
      if (req.method === 'POST' && parsed.pathname === '/api/v1/evaluation/sets') {
        try {
          const row = await withRls(async (c) => {
            const r = await c.query(
              `INSERT INTO evaluation_set(workspace_id, name, version, icp_id, description, created_by)
               VALUES ($1, $2, $3, $4, $5, $6)
               RETURNING id::text, name, version, icp_id::text AS "icpId", description, created_by AS "createdBy", created_at AS "createdAt"`,
              [ws, body.name, body.version ?? 1, body.icpId ?? null, body.description ?? null, body.createdBy ?? payload.sub],
            );
            return r.rows[0];
          });
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: { ...row, createdAt: new Date(row.createdAt).toISOString() } }));
        } catch (err) {
          if (err?.code === '23505') {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'EVALUATION_SET_EXISTS', message: 'exists' } }));
            return;
          }
          throw err;
        }
        return;
      }

      const labelsMatch = /^\/api\/v1\/evaluation\/sets\/([0-9a-f-]+)\/labels$/i.exec(parsed.pathname);
      if (req.method === 'POST' && labelsMatch) {
        const setId = labelsMatch[1].toLowerCase();
        const upserted = await withRls(async (c) => {
          const found = await c.query(`SELECT 1 FROM evaluation_set WHERE id = $1::uuid`, [setId]);
          if (!found.rows.length) return null;
          for (const entry of body.labels) {
            const key = candidateKey(entry);
            await c.query(
              `INSERT INTO evaluation_label(workspace_id, set_id, canonical_company_id, domain, name, country, label, candidate_key, labeled_by, note)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
               ON CONFLICT (set_id, candidate_key) DO UPDATE SET
                 canonical_company_id = EXCLUDED.canonical_company_id,
                 domain = EXCLUDED.domain,
                 name = EXCLUDED.name,
                 country = EXCLUDED.country,
                 label = EXCLUDED.label,
                 labeled_by = EXCLUDED.labeled_by,
                 labeled_at = CURRENT_TIMESTAMP,
                 note = EXCLUDED.note`,
              [
                ws, setId, entry.canonicalCompanyId ?? null, entry.domain?.trim().toLowerCase() ?? null,
                entry.name?.trim() ?? null, entry.country?.trim().toUpperCase() ?? null,
                entry.label, key, entry.labeledBy ?? payload.sub, entry.note ?? null,
              ],
            );
          }
          return body.labels.length;
        });
        if (upserted === null) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'EVALUATION_SET_NOT_FOUND' } }));
          return;
        }
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { setId, upserted } }));
        return;
      }

      const reportMatch = /^\/api\/v1\/evaluation\/sets\/([0-9a-f-]+)\/report$/i.exec(parsed.pathname);
      if (req.method === 'GET' && reportMatch) {
        const setId = reportMatch[1].toLowerCase();
        const runId = parsed.searchParams.get('runId').toLowerCase();
        const providerKey = parsed.searchParams.get('providerKey');
        const k = parsed.searchParams.get('k') ? Number(parsed.searchParams.get('k')) : 10;
        const result = await withRls(async (c) => {
          const setRes = await c.query(
            `SELECT id::text, name, version, icp_id::text AS "icpId", description, created_by AS "createdBy", created_at AS "createdAt"
             FROM evaluation_set WHERE id = $1::uuid`,
            [setId],
          );
          if (!setRes.rows.length) return null;
          const labelsRes = await c.query(
            `SELECT canonical_company_id::text AS "canonicalCompanyId", lower(domain) AS domain, lower(name) AS name, label
             FROM evaluation_label WHERE set_id = $1::uuid`,
            [setId],
          );
          const allCandidates = (runCandidates.get(`${ws}:${runId}`) ?? []).filter(
            (cand) => !providerKey || cand.providers.includes(providerKey),
          );
          const ranked = allCandidates.slice(0, k).map((cand) => {
            const matched =
              labelsRes.rows.find((l) => l.canonicalCompanyId === cand.canonicalCompanyId) ??
              labelsRes.rows.find((l) => l.domain && cand.domain && l.domain === cand.domain.toLowerCase()) ??
              labelsRes.rows.find((l) => l.name && l.name === cand.name.toLowerCase());
            return {
              canonicalCompanyId: cand.canonicalCompanyId,
              name: cand.name,
              domain: cand.domain,
              country: cand.country,
              verdict: cand.verdict,
              score: cand.score,
              label: matched?.label ?? null,
            };
          });
          const evaluated = ranked.length;
          const hits = ranked.filter((r) => r.label === 'POSITIVE').length;
          const negatives = ranked.filter((r) => r.label === 'NEGATIVE').length;
          const unlabeled = evaluated - hits - negatives;
          const labeled = hits + negatives;
          return {
            set: { ...setRes.rows[0], createdAt: new Date(setRes.rows[0].createdAt).toISOString() },
            runId,
            providerKey: providerKey ?? null,
            k,
            candidateCount: allCandidates.length,
            evaluated,
            hits,
            negatives,
            unlabeled,
            precisionAtK: evaluated === 0 ? null : hits / evaluated,
            precisionAtLabeledK: labeled === 0 ? null : hits / labeled,
            top: ranked,
          };
        });
        if (!result) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'EVALUATION_SET_NOT_FOUND' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: result }));
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/api/v1/evaluation/coverage') {
        const sourceA = parsed.searchParams.get('sourceA');
        const sourceB = parsed.searchParams.get('sourceB');
        const region = canonicalEvaluationRegion(parsed.searchParams.get('region'));
        const category = parsed.searchParams.get('category').trim();
        const bucket = coverageSets[`${ws}:${region.toUpperCase()}:${category.toLowerCase()}`] ?? {};
        const setA = new Set(bucket[sourceA] ?? []);
        const setB = new Set(bucket[sourceB] ?? []);
        let overlap = 0;
        for (const id of setA) if (setB.has(id)) overlap++;
        const chap = computeChapman(setA.size, setB.size, overlap);
        const identityKey = coverageIdentityKey({
          region, category, sourceA, sourceB, countA: setA.size, countB: setB.size, overlap,
        });
        const round6 = (v) => (v === null ? null : Math.round(v * 1e6) / 1e6);
        const computedAt = new Date().toISOString();
        await withRls(async (c) => {
          await c.query(
            `INSERT INTO coverage_estimate(workspace_id, region, category, source_a, source_b, count_a, count_b, overlap_count, estimate, ci_low, ci_high, estimator, identity_key, computed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
             ON CONFLICT (workspace_id, identity_key) DO NOTHING`,
            [ws, region, category, sourceA, sourceB, setA.size, setB.size, overlap, round6(chap.estimate), round6(chap.ciLow), round6(chap.ciHigh), chap.estimator, identityKey, computedAt],
          );
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: {
            region,
            category,
            sourceA,
            sourceB,
            countA: setA.size,
            countB: setB.size,
            overlap,
            ...chap,
            computedAt,
          },
        }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'INTERNAL', message: String(err) } }));
    }
  });

  await new Promise((resolve) => mockEngine.listen(0, '127.0.0.1', resolve));
  const engineOrigin = `http://127.0.0.1:${mockEngine.address().port}`;

  const signingKey = randomBytes(32);
  const factorKey = randomBytes(32);
  const bridgeSecret = randomBytes(32);
  const bridgeSecretB64 = bridgeSecret.toString('base64url');
  const mockAppConfig = {
    NODE_ENV: 'test',
    ENGINE_ORIGIN: engineOrigin,
    ENGINE_JWT_PRIVATE_KEY: privatePem,
    ENGINE_JWT_KEY_ID: 'test-kid-04',
    ENGINE_JWT_ISSUER: 'gain-saas-eval-test',
    ENGINE_JWT_AUDIENCE: 'gain-engine-eval-test',
    ADMIN_INTERNAL_BRIDGE_SECRET: bridgeSecretB64,
    OPS_APP_DATABASE_URL: engineRoUrl.toString(),
  };

  const signer = new EngineTokenSigner(mockAppConfig);
  await signer.init();
  engineJwks = createLocalJWKSet(await signer.publicJwks());

  const opsPg = new OpsPg({
    APP_DATABASE_URL: engineRoUrl.toString(),
    onWriteRejected: async () => {},
  });
  let opsDbAvailable = true;
  const mockOpsDatabase = {
    get db() {
      if (!opsDbAvailable) throw new Error('OPS_DB_DISABLED');
      return opsPg;
    },
  };

  let bridgeHits = 0;
  class BridgeEvalModule {}
  Module({
    controllers: [AdminBridgeEvaluationController],
    providers: [
      { provide: APP_CONFIG, useValue: mockAppConfig },
      { provide: PrismaService, useValue: app },
      { provide: EngineTokenSigner, useValue: signer },
      { provide: OpsDatabase, useValue: mockOpsDatabase },
      { provide: ADMIN_BRIDGE_EVALUATION_TIMEOUT_MS, useValue: 1_500 },
      AuditService,
      OpsEngineClient,
      OpsPlatformCapabilitiesService,
      AdminBridgeEvaluationService,
      AdminBridgeGuard,
    ],
  })(BridgeEvalModule);

  const nestApp = await NestFactory.create(BridgeEvalModule, { logger: false, bodyParser: false });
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
      origin: 'http://127.0.0.1:18450',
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
    const evaluation = new AdminEvaluationService(admin, access, bridgeClient);

    const superAB = await enrollOperator(db, config, {
      email: 'super-ab-eval@example.invalid', password: 'Password!123',
      grants: [{ workspaceId: wsA, role: 'super_admin' }, { workspaceId: wsB, role: 'super_admin' }],
    });
    const opsA = await enrollOperator(db, config, {
      email: 'ops-a-eval@example.invalid', password: 'Password!123',
      grants: [{ workspaceId: wsA, role: 'operator' }],
    });
    const financeA = await enrollOperator(db, config, {
      email: 'finance-a-eval@example.invalid', password: 'Password!123',
      grants: [{ workspaceId: wsA, role: 'finance' }],
    });
    const platOnly = await enrollOperator(db, config, {
      email: 'plat-only-eval@example.invalid', password: 'Password!123',
      platformRole: 'super_admin',
    });
    const intakeOnly = await enrollOperator(db, config, {
      email: 'intake-only-eval@example.invalid', password: 'Password!123',
      intakeRole: 'handler',
    });

    const loginAs = async (op) => {
      const res = await sessions.login({ email: op.email, password: op.password, code: op.code() }, '127.0.0.1');
      const claims = await sessions.claims(res.token);
      assert.ok(claims);
      return claims;
    };
    const superABSess = await loginAs(superAB);
    const opsASess = await loginAs(opsA);
    const financeASess = await loginAs(financeA);
    const platOnlySess = await loginAs(platOnly);
    const intakeOnlySess = await loginAs(intakeOnly);

    // 1. Authorization isolation (0 bridge & 0 engine calls).
    const hits0 = { bridgeHits, engineHits };
    const dummySet = randomUUID();
    for (const denied of [
      [financeASess, wsA],
      [opsASess, wsB],
      [platOnlySess, wsA],
      [intakeOnlySess, wsA],
    ]) {
      const [actor, targetWs] = denied;
      await assert.rejects(evaluation.listSets(actor, targetWs, {}), httpError(403, 'ADMIN_ACCESS_DENIED'));
      await assert.rejects(evaluation.listRuns(actor, targetWs, {}), httpError(403, 'ADMIN_ACCESS_DENIED'));
      await assert.rejects(evaluation.createSet(actor, targetWs, {}, { name: 'X' }), httpError(403, 'ADMIN_ACCESS_DENIED'));
      await assert.rejects(
        evaluation.addLabels(actor, targetWs, dummySet, {}, { labels: [{ domain: 'x.example', label: 'POSITIVE' }] }),
        httpError(403, 'ADMIN_ACCESS_DENIED'),
      );
      await assert.rejects(
        evaluation.report(actor, targetWs, dummySet, { runId: engineRunIdA }),
        httpError(403, 'ADMIN_ACCESS_DENIED'),
      );
      await assert.rejects(
        evaluation.computeCoverage(actor, targetWs, {}, { sourceA: 'serper', sourceB: 'exa', region: 'DE', category: 'industrial' }),
        httpError(403, 'ADMIN_ACCESS_DENIED'),
      );
    }
    assert.equal(bridgeHits, hits0.bridgeHits);
    assert.equal(engineHits, hits0.engineHits);

    // 2. Parameter validation & workspace override rejection (0 bridge & 0 engine calls).
    for (const badWs of ['not-uuid', '00000000-0000-0000-0000-000000000000', OPS_ENGINE_WORKSPACE]) {
      await assert.rejects(evaluation.listSets(opsASess, badWs, {}), httpError(400, 'VALIDATION_FAILED'));
    }
    await assert.rejects(evaluation.listSets(opsASess, wsA, { workspaceId: wsB }), httpError(400, 'VALIDATION_FAILED'));
    await assert.rejects(
      evaluation.createSet(opsASess, wsA, {}, { workspaceId: wsB, name: 'Bad' }),
      httpError(400, 'VALIDATION_FAILED'),
    );
    await assert.rejects(
      evaluation.computeCoverage(opsASess, wsA, {}, { sourceA: 'serper', sourceB: 'serper', region: 'DE', category: 'industrial' }),
      httpError(400, 'VALIDATION_FAILED'),
    );
    await assert.rejects(
      evaluation.report(opsASess, wsA, dummySet, { runId: engineRunIdA, k: '51' }),
      httpError(400, 'VALIDATION_FAILED'),
    );
    await assert.rejects(
      evaluation.addLabels(opsASess, wsA, dummySet, {}, { labels: [{ label: 'POSITIVE' }] }),
      httpError(400, 'VALIDATION_FAILED'),
    );
    assert.equal(bridgeHits, hits0.bridgeHits);
    assert.equal(engineHits, hits0.engineHits);

    // 3. /runs returns ONLY engine_run_id IS NOT NULL for wsA (never wsB or NULL engine_run_id).
    const runsA = await evaluation.listRuns(opsASess, wsA, {});
    assert.equal(runsA.workspaceId, wsA);
    assert.equal(runsA.runs.length, 1);
    assert.equal(runsA.runs[0].runId, engineRunIdA);

    // 4. Create sets in wsA and wsB (same name+version allowed across workspaces, duplicate rejected with 409).
    const createdA = await evaluation.createSet(opsASess, wsA, {}, {
      name: 'DE Industrial Golden',
      version: 1,
      icpId: icpA,
      description: 'wsA set',
    });
    const setA = createdA.data.id;
    await assert.rejects(
      evaluation.createSet(opsASess, wsA, {}, { name: 'DE Industrial Golden', version: 1 }),
      httpError(409, 'EVALUATION_SET_EXISTS'),
    );
    const createdB = await evaluation.createSet(superABSess, wsB, {}, {
      name: 'DE Industrial Golden',
      version: 1,
      icpId: icpB,
      description: 'wsB set',
    });
    const setB = createdB.data.id;
    assert.notEqual(setA, setB);

    // Cross-workspace icpId rejected with unified 404 and 0 engine calls.
    const hitsBeforeCross = engineHits;
    await assert.rejects(
      evaluation.createSet(opsASess, wsA, {}, { name: 'Cross ICP', version: 1, icpId: icpB }),
      httpError(404, 'EVALUATION_ICP_NOT_FOUND'),
    );
    await assert.rejects(
      evaluation.createSet(opsASess, wsA, {}, { name: 'Missing ICP', version: 1, icpId: randomUUID() }),
      httpError(404, 'EVALUATION_ICP_NOT_FOUND'),
    );
    assert.equal(engineHits, hitsBeforeCross);

    // 5. Cross-workspace setId / canonicalCompanyId / runId & SaaS task_run.id rejected with unified 404 & 0 engine calls.
    await assert.rejects(
      evaluation.addLabels(opsASess, wsA, setB, {}, { labels: [{ domain: 'alpha-1.example', label: 'POSITIVE' }] }),
      httpError(404, 'EVALUATION_SET_NOT_FOUND'),
    );
    await assert.rejects(
      evaluation.addLabels(opsASess, wsA, randomUUID(), {}, { labels: [{ domain: 'alpha-1.example', label: 'POSITIVE' }] }),
      httpError(404, 'EVALUATION_SET_NOT_FOUND'),
    );
    await assert.rejects(
      evaluation.addLabels(opsASess, wsA, setA, {}, { labels: [{ canonicalCompanyId: compB1, label: 'POSITIVE' }] }),
      httpError(404, 'EVALUATION_COMPANY_NOT_FOUND'),
    );
    await assert.rejects(
      evaluation.report(opsASess, wsA, setB, { runId: engineRunIdA }),
      httpError(404, 'EVALUATION_SET_NOT_FOUND'),
    );
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdB }),
      httpError(404, 'EVALUATION_RUN_NOT_FOUND'),
    );
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: saasTaskRunIdA }),
      httpError(404, 'EVALUATION_RUN_NOT_FOUND'),
    );
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: randomUUID() }),
      httpError(404, 'EVALUATION_RUN_NOT_FOUND'),
    );
    assert.equal(engineHits, hitsBeforeCross);

    // 6. Labels upsert, re-label overwrite without duplicate rows, and listSets counts readback.
    const labelRes = await evaluation.addLabels(opsASess, wsA, setA, {}, {
      labels: [
        { canonicalCompanyId: compA1, label: 'POSITIVE', note: 'good fit' },
        { domain: 'alpha-2.example', label: 'NEGATIVE', note: 'wrong segment' },
      ],
    });
    assert.deepEqual(labelRes.data, { setId: setA, upserted: 2 });

    // Re-label alpha-2 -> POSITIVE, then back to NEGATIVE; total row count MUST stay 2.
    await evaluation.addLabels(opsASess, wsA, setA, {}, {
      labels: [{ domain: 'ALPHA-2.EXAMPLE', label: 'POSITIVE', note: 'flipped' }],
    });
    let listedA = await evaluation.listSets(opsASess, wsA, {});
    assert.equal(listedA.sets.length, 1);
    assert.equal(listedA.sets[0].labelCount, 2);
    assert.equal(listedA.sets[0].positiveCount, 2);
    assert.equal(listedA.sets[0].negativeCount, 0);

    await evaluation.addLabels(opsASess, wsA, setA, {}, {
      labels: [{ domain: 'alpha-2.example', label: 'NEGATIVE', note: 'restored' }],
    });
    listedA = await evaluation.listSets(opsASess, wsA, {});
    assert.equal(listedA.sets[0].labelCount, 2);
    assert.equal(listedA.sets[0].positiveCount, 1);
    assert.equal(listedA.sets[0].negativeCount, 1);

    // 7. Precision@K exact denominators (3 candidates, k=10 -> evaluated=3, precisionAtK=1/3, precisionAtLabeledK=1/2).
    const reportAll = await evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA, k: '10' });
    assert.equal(reportAll.data.candidateCount, 3);
    assert.equal(reportAll.data.evaluated, 3);
    assert.equal(reportAll.data.hits, 1);
    assert.equal(reportAll.data.negatives, 1);
    assert.equal(reportAll.data.unlabeled, 1);
    assert.ok(Math.abs(reportAll.data.precisionAtK - 1 / 3) < 1e-12);
    assert.equal(reportAll.data.precisionAtLabeledK, 0.5);

    // Filter by providerKey with zero candidates -> both metrics null (never 0).
    const reportEmpty = await evaluation.report(opsASess, wsA, setA, {
      runId: engineRunIdA,
      providerKey: 'nonexistent_source',
      k: '5',
    });
    assert.equal(reportEmpty.data.candidateCount, 0);
    assert.equal(reportEmpty.data.evaluated, 0);
    assert.equal(reportEmpty.data.precisionAtK, null);
    assert.equal(reportEmpty.data.precisionAtLabeledK, null);

    // Confirm ZERO coverage_estimate rows were written by all preceding GETs!
    const covCountBefore = await engineOwnerPool.query(`SELECT count(*)::int AS n FROM public.coverage_estimate`);
    assert.equal(covCountBefore.rows[0].n, 0);

    // 8. Explicit POST /coverage (A=3, B=2, overlap=1 -> union=4, estimate=5, ciLow=4, ciHigh≈7.77185858, recall=0.8).
    const cov1 = await evaluation.computeCoverage(opsASess, wsA, {}, {
      sourceA: 'serper',
      sourceB: 'exa',
      region: 'DE',
      category: 'industrial',
    });
    assert.equal(cov1.data.estimable, true);
    assert.equal(cov1.data.observedUnion, 4);
    assert.equal(cov1.data.estimate, 5);
    assert.equal(cov1.data.ciLow, 4);
    assert.ok(Math.abs(cov1.data.ciHigh - 7.77185858) < 1e-5);
    assert.ok(Math.abs(cov1.data.recallEstimate - 0.8) < 1e-12);
    assert.equal(cov1.data.warning, null);

    // Repeat identical coverage -> deduplicated (still 1 row in coverage_estimate, ci_high rounded to 7.771859).
    await evaluation.computeCoverage(opsASess, wsA, {}, {
      sourceA: 'serper',
      sourceB: 'exa',
      region: 'DE',
      category: 'industrial',
    });
    const covRows = await engineOwnerPool.query(
      `SELECT count_a, count_b, overlap_count, estimate::text, ci_low::text, ci_high::text
       FROM public.coverage_estimate WHERE workspace_id = $1::uuid`,
      [wsA],
    );
    assert.equal(covRows.rows.length, 1);
    assert.equal(covRows.rows[0].ci_high, '7.771859');

    // Zero overlap -> warning ZERO_OVERLAP; empty source -> estimable=false, reason=EMPTY_SOURCE.
    const covZero = await evaluation.computeCoverage(opsASess, wsA, {}, {
      sourceA: 'zero_a', sourceB: 'zero_b', region: 'DE', category: 'industrial',
    });
    assert.equal(covZero.data.estimable, true);
    assert.equal(covZero.data.warning, 'ZERO_OVERLAP');

    const covEmpty = await evaluation.computeCoverage(opsASess, wsA, {}, {
      sourceA: 'empty_src', sourceB: 'exa', region: 'DE', category: 'industrial',
    });
    assert.equal(covEmpty.data.estimable, false);
    assert.equal(covEmpty.data.reason, 'EMPTY_SOURCE');
    assert.equal(covEmpty.data.estimate, null);
    assert.equal(covEmpty.data.recallEstimate, null);

    // Verify GET /sets returns history without adding rows, and wsB NEVER sees wsA sets or coverage!
    const covCountAfterWrites = (await engineOwnerPool.query(`SELECT count(*)::int AS n FROM public.coverage_estimate`)).rows[0].n;
    const listedAfter = await evaluation.listSets(opsASess, wsA, {});
    assert.equal(listedAfter.coverageHistory.length, 3);
    const listedB = await evaluation.listSets(superABSess, wsB, {});
    assert.equal(listedB.sets.length, 1);
    assert.equal(listedB.sets[0].id, setB);
    assert.equal(listedB.coverageHistory.length, 0);
    const covCountAfterGets = (await engineOwnerPool.query(`SELECT count(*)::int AS n FROM public.coverage_estimate`)).rows[0].n;
    assert.equal(covCountAfterGets, covCountAfterWrites);

    // 9. OpsDatabase unavailable -> 503 EVALUATION_DB_UNAVAILABLE (never silent empty list!).
    opsDbAvailable = false;
    try {
      await assert.rejects(evaluation.listSets(opsASess, wsA, {}), httpError(503, 'EVALUATION_DB_UNAVAILABLE'));
    } finally {
      opsDbAvailable = true;
    }

    // 10. Upstream engine error isolation & reserved error code sanitization.
    nextEngineOverride = (_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }));
    };
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA }),
      httpError(502, 'ENGINE_UPSTREAM_FORBIDDEN'),
    );

    nextEngineOverride = (_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'FORBIDDEN' } }));
    };
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA }),
      httpError(502, 'ENGINE_UPSTREAM_FORBIDDEN'),
    );

    for (const spoofed of ['ADMIN_ACCESS_DENIED', 'RECOVERY_HOLD', 'SUPPORT_OWNER_REQUIRED', 'DOCUMENT_RECEIPT_UNKNOWN']) {
      nextEngineOverride = (_req, res) => {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: spoofed } }));
      };
      await assert.rejects(
        evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA }),
        httpError(502, 'ENGINE_UPSTREAM_ERROR'),
      );
    }

    // P2-01: Engine 500 & 413 MUST preserve closed ENGINE_UPSTREAM_ERROR + requestId through AdminBridgeClient!
    for (const upstreamStatus of [500, 413]) {
      nextEngineOverride = (_req, res) => {
        res.writeHead(upstreamStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'RECOVERY_HOLD' } }));
      };
      await assert.rejects(
        evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA }),
        err => err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'ENGINE_UPSTREAM_ERROR' && Boolean(err?.getResponse?.()?.requestId),
      );
    }

    // P2-02: All three admin GET routes MUST reject workspaceId in request body with 400 and ZERO engine calls.
    const hitsBeforeGetBody = engineHits;
    await assert.rejects(
      evaluation.listSets(opsASess, wsA, {}, { workspaceId: wsB }),
      httpError(400, 'VALIDATION_FAILED'),
    );
    await assert.rejects(
      evaluation.listRuns(opsASess, wsA, {}, { workspaceId: wsB }),
      httpError(400, 'VALIDATION_FAILED'),
    );
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA }, { workspaceId: wsB }),
      httpError(400, 'VALIDATION_FAILED'),
    );
    assert.equal(engineHits, hitsBeforeGetBody);

    nextEngineOverride = (_req, res) => {
      res.writeHead(504, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'ADMIN_BRIDGE_TIMEOUT' } }));
    };
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA }),
      httpError(504, 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT'),
    );

    nextEngineOverride = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":{"truncated":');
    };
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA }),
      httpError(502, 'EVALUATION_INVALID_RESPONSE'),
    );

    // P1-01: Write operations MUST write traceable audit rows (with requestId) even when upstream returns
    // malformed DTO JSON or truncated JSON so potentially-committed engine writes are never unaudited.
    const auditBeforeAnomaly = (await db.query(
      `SELECT count(*)::int AS n FROM public.audit_log WHERE realm = 'ops' AND workspace_id = $1::uuid AND action LIKE 'evaluation.%'`,
      [wsA],
    ))[0].n;
    nextEngineOverride = (_req, res) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: {} }));
    };
    let badCreateReqId = null;
    await assert.rejects(
      evaluation.createSet(opsASess, wsA, {}, { name: 'BadResp Set', version: 1 }),
      err => {
        badCreateReqId = err?.getResponse?.()?.requestId;
        return err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(badCreateReqId);
      },
    );
    nextEngineOverride = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: {} }));
    };
    let badCovReqId = null;
    await assert.rejects(
      evaluation.computeCoverage(opsASess, wsA, {}, { sourceA: 'serper', sourceB: 'exa', region: 'DE', category: 'industrial' }),
      err => {
        badCovReqId = err?.getResponse?.()?.requestId;
        return err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(badCovReqId);
      },
    );
    nextEngineOverride = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":{"truncated":');
    };
    let truncCovReqId = null;
    await assert.rejects(
      evaluation.computeCoverage(opsASess, wsA, {}, { sourceA: 'serper', sourceB: 'exa', region: 'DE', category: 'industrial' }),
      err => {
        truncCovReqId = err?.getResponse?.()?.requestId;
        return err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(truncCovReqId);
      },
    );
    // Headers received then body hangs past engineTimeoutMs -> 504 EVALUATION_ENGINE_TIMEOUT + requestId + UNKNOWN audit!
    const openSockets = [];
    nextEngineOverride = (_req, res) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.write('{"data":');
      openSockets.push(res);
    };
    let bodyTimeoutReqId = null;
    try {
      await assert.rejects(
        evaluation.createSet(opsASess, wsA, {}, { name: 'BodyTimeout Set', version: 1 }),
        err => {
          bodyTimeoutReqId = err?.getResponse?.()?.requestId;
          return err?.getStatus?.() === 504 && err?.getResponse?.()?.code === 'EVALUATION_ENGINE_TIMEOUT' && Boolean(bodyTimeoutReqId);
        },
      );
    } finally {
      for (const s of openSockets) s.destroy();
    }
    const anomalyAudits = await db.query(
      `SELECT action, detail FROM public.audit_log
       WHERE realm = 'ops' AND workspace_id = $1::uuid AND detail->>'requestId' = ANY($2::text[])`,
      [wsA, [badCreateReqId, badCovReqId, truncCovReqId, bodyTimeoutReqId]],
    );
    assert.equal(anomalyAudits.length, 4, 'every malformed/truncated/body-timeout write MUST persist a traceable audit row');
    assert.equal(anomalyAudits.find(r => r.detail?.requestId === bodyTimeoutReqId)?.detail?.outcome, 'UNKNOWN');
    assert.equal(
      anomalyAudits.filter(r => r.detail?.requestId !== bodyTimeoutReqId).every(r => r.detail?.outcome === 'FAILED'),
      true,
    );
    const auditAfterAnomaly = (await db.query(
      `SELECT count(*)::int AS n FROM public.audit_log WHERE realm = 'ops' AND workspace_id = $1::uuid AND action LIKE 'evaluation.%'`,
      [wsA],
    ))[0].n;
    assert.equal(auditAfterAnomaly, auditBeforeAnomaly + 4);

    // P1-02a & P1-01a: Upstream report with mismatched k / providerKey, and coverage with mismatched sourceA/sourceB
    // MUST be rejected with 502 EVALUATION_INVALID_RESPONSE + requestId (and coverage MUST audit FAILED under requested sources!).
    nextEngineOverride = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: {
          set: { id: setA, name: 'Golden A', version: 1, icpId: icpA, description: 'wsA golden', createdBy: 'ops:x', createdAt: '2026-12-28T10:00:00.000Z' },
          runId: engineRunIdA,
          providerKey: null,
          k: 1, // requested k=10!
          candidateCount: 3,
          evaluated: 1,
          hits: 1,
          negatives: 0,
          unlabeled: 0,
          precisionAtK: 1,
          precisionAtLabeledK: 1,
          top: [{ canonicalCompanyId: compA1, name: 'Alpha One', domain: 'alpha-1.example', country: 'DE', verdict: 'FIT', score: 0.9, label: 'POSITIVE' }],
        },
      }));
    };
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA, k: '10' }),
      err => err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(err?.getResponse?.()?.requestId),
    );

    nextEngineOverride = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: {
          set: { id: setA, name: 'Golden A', version: 1, icpId: icpA, description: 'wsA golden', createdBy: 'ops:x', createdAt: '2026-12-28T10:00:00.000Z' },
          runId: engineRunIdA,
          providerKey: 'exa', // requested serper!
          k: 10,
          candidateCount: 0,
          evaluated: 0,
          hits: 0,
          negatives: 0,
          unlabeled: 0,
          precisionAtK: null,
          precisionAtLabeledK: null,
          top: [],
        },
      }));
    };
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA, providerKey: 'serper', k: '10' }),
      err => err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(err?.getResponse?.()?.requestId),
    );

    nextEngineOverride = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: {
          region: 'DE',
          category: 'industrial',
          sourceA: 'wrong_a',
          sourceB: 'wrong_b',
          countA: 3,
          countB: 2,
          overlap: 1,
          estimator: 'chapman/v1',
          estimable: true,
          reason: null,
          observedUnion: 4,
          estimate: 5,
          ciLow: 4,
          ciHigh: 7.771859,
          recallEstimate: 0.8,
          warning: null,
          computedAt: '2026-12-28T10:00:00.000Z',
        },
      }));
    };
    let wrongSrcReqId = null;
    await assert.rejects(
      evaluation.computeCoverage(opsASess, wsA, {}, { sourceA: 'serper', sourceB: 'exa', region: 'DE', category: 'industrial' }),
      err => {
        wrongSrcReqId = err?.getResponse?.()?.requestId;
        return err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(wrongSrcReqId);
      },
    );
    const [wrongSrcAudit] = await db.query(
      `SELECT target, detail FROM public.audit_log WHERE realm = 'ops' AND workspace_id = $1::uuid AND detail->>'requestId' = $2`,
      [wsA, wrongSrcReqId],
    );
    assert.equal(wrongSrcAudit.target, 'serper:exa');
    assert.equal(wrongSrcAudit.detail.outcome, 'FAILED');
    assert.equal(wrongSrcAudit.detail.sourceA, 'serper');
    assert.equal(wrongSrcAudit.detail.sourceB, 'exa');

    // P1-R3-01: 128-char source keys MUST NOT silently truncate 129-char upstream mismatches;
    // omitted providerKey MUST also be rejected (explicit null required).
    const maxKey = 'a'.repeat(128);
    nextEngineOverride = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: {
          set: { id: setA, name: 'Golden A', version: 1, icpId: icpA, description: 'wsA golden', createdBy: 'ops:x', createdAt: '2026-12-28T10:00:00.000Z' },
          runId: engineRunIdA,
          providerKey: `${maxKey}x`, // 129 chars!
          k: 10,
          candidateCount: 0,
          evaluated: 0,
          hits: 0,
          negatives: 0,
          unlabeled: 0,
          precisionAtK: null,
          precisionAtLabeledK: null,
          top: [],
        },
      }));
    };
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA, providerKey: maxKey, k: '10' }),
      err => err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(err?.getResponse?.()?.requestId),
    );
    // Exact 128-char providerKey succeeds.
    nextEngineOverride = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: {
          set: { id: setA, name: 'Golden A', version: 1, icpId: icpA, description: 'wsA golden', createdBy: 'ops:x', createdAt: '2026-12-28T10:00:00.000Z' },
          runId: engineRunIdA,
          providerKey: maxKey,
          k: 10,
          candidateCount: 0,
          evaluated: 0,
          hits: 0,
          negatives: 0,
          unlabeled: 0,
          precisionAtK: null,
          precisionAtLabeledK: null,
          top: [],
        },
      }));
    };
    const exact128Report = await evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA, providerKey: maxKey, k: '10' });
    assert.equal(exact128Report.data.providerKey, maxKey);

    // Missing providerKey property (even when omitted in request) MUST be rejected.
    nextEngineOverride = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: {
          set: { id: setA, name: 'Golden A', version: 1, icpId: icpA, description: 'wsA golden', createdBy: 'ops:x', createdAt: '2026-12-28T10:00:00.000Z' },
          runId: engineRunIdA,
          k: 10,
          candidateCount: 0,
          evaluated: 0,
          hits: 0,
          negatives: 0,
          unlabeled: 0,
          precisionAtK: null,
          precisionAtLabeledK: null,
          top: [],
        },
      }));
    };
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA, k: '10' }),
      err => err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(err?.getResponse?.()?.requestId),
    );

    // Coverage 129-char sourceA & sourceB MUST be rejected + audited FAILED under requested 128-char key.
    for (const [reqA, reqB, respA, respB] of [
      [maxKey, 'exa', `${maxKey}x`, 'exa'],
      ['serper', maxKey, 'serper', `${maxKey}x`],
    ]) {
      nextEngineOverride = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: {
            region: 'DE',
            category: 'industrial',
            sourceA: respA,
            sourceB: respB,
            countA: 3,
            countB: 2,
            overlap: 1,
            estimator: 'chapman/v1',
            estimable: true,
            reason: null,
            observedUnion: 4,
            estimate: 5,
            ciLow: 4,
            ciHigh: 7.771859,
            recallEstimate: 0.8,
            warning: null,
            computedAt: '2026-12-28T10:00:00.000Z',
          },
        }));
      };
      let truncKeyReqId = null;
      await assert.rejects(
        evaluation.computeCoverage(opsASess, wsA, {}, { sourceA: reqA, sourceB: reqB, region: 'DE', category: 'industrial' }),
        err => {
          truncKeyReqId = err?.getResponse?.()?.requestId;
          return err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(truncKeyReqId);
        },
      );
      const [truncAudit] = await db.query(
        `SELECT target, detail FROM public.audit_log WHERE realm = 'ops' AND workspace_id = $1::uuid AND detail->>'requestId' = $2`,
        [wsA, truncKeyReqId],
      );
      assert.equal(truncAudit.target, `${reqA}:${reqB}`);
      assert.equal(truncAudit.detail.outcome, 'FAILED');
      assert.equal(truncAudit.detail.sourceA, reqA);
      assert.equal(truncAudit.detail.sourceB, reqB);
    }

    // P1-R3-02: Coverage MUST enforce region & category match (with Backend alias canonicalization),
    // rejecting wrong region/category AND recording FAILED audit with original requested dimensions.
    for (const [respRegion, respCategory] of [
      ['US', 'industrial'],
      ['DE', 'medical'],
      ['de', 'industrial'],
      ['DE', 'INDUSTRIAL'],
    ]) {
      nextEngineOverride = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          data: {
            region: respRegion,
            category: respCategory,
            sourceA: 'serper',
            sourceB: 'exa',
            countA: 3,
            countB: 2,
            overlap: 1,
            estimator: 'chapman/v1',
            estimable: true,
            reason: null,
            observedUnion: 4,
            estimate: 5,
            ciLow: 4,
            ciHigh: 7.771859,
            recallEstimate: 0.8,
            warning: null,
            computedAt: '2026-12-28T10:00:00.000Z',
          },
        }));
      };
      let dimReqId = null;
      await assert.rejects(
        evaluation.computeCoverage(opsASess, wsA, {}, { sourceA: 'serper', sourceB: 'exa', region: 'DE', category: 'industrial' }),
        err => {
          dimReqId = err?.getResponse?.()?.requestId;
          return err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(dimReqId);
        },
      );
      const [dimAudit] = await db.query(
        `SELECT target, detail FROM public.audit_log WHERE realm = 'ops' AND workspace_id = $1::uuid AND detail->>'requestId' = $2`,
        [wsA, dimReqId],
      );
      assert.equal(dimAudit.target, 'serper:exa');
      assert.equal(dimAudit.detail.outcome, 'FAILED');
      assert.equal(dimAudit.detail.region, 'DE');
      assert.equal(dimAudit.detail.category, 'industrial');
    }

    // Valid alias canonicalization ('德国' -> 'DE') and free-text region ('DACH' -> 'DACH') succeed.
    const aliasCov = await evaluation.computeCoverage(opsASess, wsA, {}, {
      sourceA: 'serper',
      sourceB: 'exa',
      region: '德国',
      category: 'industrial',
    });
    assert.equal(aliasCov.data.region, 'DE');
    assert.equal(aliasCov.data.category, 'industrial');
    const freeRegionCov = await evaluation.computeCoverage(opsASess, wsA, {}, {
      sourceA: 'serper',
      sourceB: 'exa',
      region: 'DACH',
      category: 'industrial',
    });
    assert.equal(freeRegionCov.data.region, 'DACH');
    assert.equal(freeRegionCov.data.estimable, false);

    // Secondary Admin-layer projection rejection preserves meta.requestId when bridge returns mismatched data.
    const adminSecSvc = new AdminEvaluationService(
      { $transaction: async (fn) => fn({}) },
      { require: async () => ({}) },
      {
        request: async () => ({
          data: {
            region: 'US',
            category: 'industrial',
            sourceA: 'serper',
            sourceB: 'exa',
            countA: 3,
            countB: 2,
            overlap: 1,
            estimator: 'chapman/v1',
            estimable: true,
            reason: null,
            observedUnion: 4,
            estimate: 5,
            ciLow: 4,
            ciHigh: 7.771859,
            recallEstimate: 0.8,
            warning: null,
            computedAt: '2026-12-28T10:00:00.000Z',
          },
          meta: { requestId: 'sec-admin-req-01' },
        }),
      },
    );
    await assert.rejects(
      adminSecSvc.computeCoverage(opsASess, wsA, {}, {
        sourceA: 'serper',
        sourceB: 'exa',
        region: 'DE',
        category: 'industrial',
      }),
      err =>
        err?.getStatus?.() === 502 &&
        err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' &&
        err?.getResponse?.()?.requestId === 'sec-admin-req-01',
    );

    // P1-R4-01: Duplicate canonicalCompanyId in report.top MUST be rejected (prevents inflated precision).
    nextEngineOverride = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: {
          set: { id: setA, name: 'Golden A', version: 1, icpId: icpA, description: 'wsA golden', createdBy: 'ops:x', createdAt: '2026-12-28T10:00:00.000Z' },
          runId: engineRunIdA,
          providerKey: null,
          k: 10,
          candidateCount: 3,
          evaluated: 3,
          hits: 2,
          negatives: 0,
          unlabeled: 1,
          precisionAtK: 2 / 3,
          precisionAtLabeledK: 1,
          top: [
            { canonicalCompanyId: compA1, name: 'Alpha One', domain: 'alpha-1.example', country: 'DE', verdict: 'FIT', score: 0.9, label: 'POSITIVE' },
            { canonicalCompanyId: compA1, name: 'Alpha One', domain: 'alpha-1.example', country: 'DE', verdict: 'FIT', score: 0.9, label: 'POSITIVE' },
            { canonicalCompanyId: compA3, name: 'Alpha Three', domain: 'alpha-3.example', country: 'DE', verdict: 'FIT', score: 0.4, label: null },
          ],
        },
      }));
    };
    await assert.rejects(
      evaluation.report(opsASess, wsA, setA, { runId: engineRunIdA, k: '10' }),
      err =>
        err?.getStatus?.() === 502 &&
        err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' &&
        Boolean(err?.getResponse?.()?.requestId),
    );

    // P1-R4-02: addLabels upserted count MUST exactly equal submitted labels.length (0, 2, 501 rejected + FAILED audit).
    for (const badUpserted of [0, 2, 501]) {
      nextEngineOverride = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { setId: setA, upserted: badUpserted } }));
      };
      let badUpsertReqId = null;
      await assert.rejects(
        evaluation.addLabels(opsASess, wsA, setA, {}, {
          labels: [{ domain: 'alpha-2.example', label: 'NEGATIVE', note: `bad-upserted-${badUpserted}` }],
        }),
        err => {
          badUpsertReqId = err?.getResponse?.()?.requestId;
          return err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(badUpsertReqId);
        },
      );
      const [badUpsertAudit] = await db.query(
        `SELECT target, detail FROM public.audit_log WHERE realm = 'ops' AND workspace_id = $1::uuid AND detail->>'requestId' = $2`,
        [wsA, badUpsertReqId],
      );
      assert.equal(badUpsertAudit.target, setA);
      assert.equal(badUpsertAudit.detail.outcome, 'FAILED');
      assert.equal(badUpsertAudit.detail.reason, 'INVALID_RESPONSE');
      assert.equal(badUpsertAudit.detail.count, 1);
    }

    // Secondary Admin-layer addLabels upserted mismatch rejection preserves meta.requestId.
    for (const badUpserted of [0, 2]) {
      const secLblSvc = new AdminEvaluationService(
        { $transaction: async (fn) => fn({}) },
        { require: async () => ({}) },
        {
          request: async () => ({
            data: { setId: setA, upserted: badUpserted },
            meta: { requestId: `sec-lbl-req-${badUpserted}` },
          }),
        },
      );
      await assert.rejects(
        secLblSvc.addLabels(opsASess, wsA, setA, {}, {
          labels: [{ domain: 'alpha-2.example', label: 'NEGATIVE' }],
        }),
        err =>
          err?.getStatus?.() === 502 &&
          err?.getResponse?.()?.code === 'ADMIN_BRIDGE_INVALID_RESPONSE' &&
          err?.getResponse?.()?.requestId === `sec-lbl-req-${badUpserted}`,
      );
    }

    // P2-R4-01: Missing required nullable fields (icpId, description, createdBy) on createSet MUST reject + FAILED audit.
    for (const omitField of ['icpId', 'description', 'createdBy']) {
      nextEngineOverride = (_req, res) => {
        const body = {
          id: randomUUID(),
          name: `Omit-${omitField}`,
          version: 1,
          icpId: null,
          description: null,
          createdBy: 'ops:x',
          createdAt: '2026-12-28T10:00:00.000Z',
        };
        delete body[omitField];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: body }));
      };
      let omitReqId = null;
      await assert.rejects(
        evaluation.createSet(opsASess, wsA, {}, { name: `Omit-${omitField}` }),
        err => {
          omitReqId = err?.getResponse?.()?.requestId;
          return err?.getStatus?.() === 502 && err?.getResponse?.()?.code === 'EVALUATION_INVALID_RESPONSE' && Boolean(omitReqId);
        },
      );
      const [omitAudit] = await db.query(
        `SELECT detail FROM public.audit_log WHERE realm = 'ops' AND workspace_id = $1::uuid AND detail->>'requestId' = $2`,
        [wsA, omitReqId],
      );
      assert.equal(omitAudit.detail.outcome, 'FAILED');
      assert.equal(omitAudit.detail.reason, 'INVALID_RESPONSE');
    }

    // Audit write failure on write endpoint -> 503 EVALUATION_AUDIT_INCOMPLETE (never silently swallowed).
    await owner.query(`
      CREATE OR REPLACE FUNCTION public._test_fail_eval_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'evaluation.labels.upsert' THEN
          RAISE EXCEPTION 'simulated evaluation audit failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER _test_fail_eval_audit_trg BEFORE INSERT ON public.audit_log
      FOR EACH ROW EXECUTE FUNCTION public._test_fail_eval_audit();
    `);
    try {
      await assert.rejects(
        evaluation.addLabels(opsASess, wsA, setA, {}, {
          labels: [{ domain: 'alpha-2.example', label: 'NEGATIVE', note: 'audit-fail-probe' }],
        }),
        httpError(503, 'EVALUATION_AUDIT_INCOMPLETE'),
      );
    } finally {
      await owner.query(`
        DROP TRIGGER IF EXISTS _test_fail_eval_audit_trg ON public.audit_log;
        DROP FUNCTION IF EXISTS public._test_fail_eval_audit();
      `);
    }

    // P2-R5-01 PG18 integration: existing Backend-valid Unicode boundary set (200-char name/createdBy, 4000-char description
    // with UTF-16 surrogate pairs) stored in PG18 VARCHAR(200)/TEXT MUST load cleanly in listSets + report without breaking workspace.
    const unicodeSetId = randomUUID();
    const pgUnicodeName = `𠮷${'中'.repeat(199)}`;
    const pgUnicodeCreator = `𠮷${'中'.repeat(199)}`;
    const pgUnicodeDesc = `𠮷${'中'.repeat(3999)}`;
    await engineOwnerPool.query(
      `INSERT INTO evaluation_set (id, workspace_id, name, version, icp_id, description, created_by)
       VALUES ($1::uuid, $2::uuid, $3, 1, NULL, $4, $5)`,
      [unicodeSetId, wsA, pgUnicodeName, pgUnicodeDesc, pgUnicodeCreator],
    );
    const listedWithUnicode = await evaluation.listSets(opsASess, wsA, {});
    const foundUnicode = listedWithUnicode.sets.find((s) => s.id === unicodeSetId);
    assert.ok(foundUnicode, 'listSets must load workspace containing Backend-valid Unicode boundary set');
    assert.equal(foundUnicode.name, pgUnicodeName);
    assert.equal(foundUnicode.description, pgUnicodeDesc);
    assert.equal(foundUnicode.createdBy, pgUnicodeCreator);
    assert.ok(listedWithUnicode.coverageHistory.length >= 1, 'coverageHistory must stay available alongside Unicode set');
    const unicodeReport = await evaluation.report(opsASess, wsA, unicodeSetId, { runId: engineRunIdA, k: '10' });
    assert.equal(unicodeReport.data.set.id, unicodeSetId);
    assert.equal(unicodeReport.data.set.description, pgUnicodeDesc);

    // P2-R6-01 PG18 integration: Backend-valid historical empty-name set ('') stored in PG18 VARCHAR(200) NOT NULL
    // MUST NOT break workspace listSets, coverageHistory, or report, while admin createSet still rejects empty names.
    const emptyNameSetId = randomUUID();
    await engineOwnerPool.query(
      `INSERT INTO evaluation_set (id, workspace_id, name, version, icp_id, description, created_by)
       VALUES ($1::uuid, $2::uuid, '', 1, NULL, 'legacy empty-name set', 'backend:seed')`,
      [emptyNameSetId, wsA],
    );
    const listedWithEmptyName = await evaluation.listSets(opsASess, wsA, {});
    const foundEmptyName = listedWithEmptyName.sets.find((s) => s.id === emptyNameSetId);
    assert.ok(foundEmptyName, 'listSets must load workspace containing Backend-valid empty-name set');
    assert.equal(foundEmptyName.name, '');
    assert.ok(listedWithEmptyName.coverageHistory.length >= 1, 'coverageHistory must stay available alongside empty-name set');
    const emptyNameReport = await evaluation.report(opsASess, wsA, emptyNameSetId, { runId: engineRunIdA, k: '10' });
    assert.equal(emptyNameReport.data.set.id, emptyNameSetId);
    assert.equal(emptyNameReport.data.set.name, '');
    await assert.rejects(
      evaluation.createSet(opsASess, wsA, {}, { name: '   ' }),
      httpError(400, 'VALIDATION_FAILED'),
    );

    // 11. SaaS audit_log readback for createSet, addLabels, computeCoverage.
    const auditActions = await db.query(
      `SELECT action, count(*)::int AS n FROM public.audit_log
       WHERE realm = 'ops' AND workspace_id = $1::uuid AND action LIKE 'evaluation.%'
       GROUP BY action ORDER BY action`,
      [wsA],
    );
    const byAction = Object.fromEntries(auditActions.map((r) => [r.action, r.n]));
    assert.ok(byAction['evaluation.set.create'] >= 1);
    assert.ok(byAction['evaluation.labels.upsert'] >= 3);
    assert.ok(byAction['evaluation.coverage.compute'] >= 4);
  } finally {
    await nestApp.close();
    await new Promise((resolve) => mockEngine.close(resolve));
    await opsPg.close();
    await engineRwPool.end();
    await engineOwnerPool.end();
    await db.close();
  }
});

test('evaluation DTO projection rejects impossible calendar dates and count/metric inconsistencies', () => {
  const validSet = {
    id: randomUUID(),
    name: 'Golden Set',
    version: 1,
    icpId: null,
    description: null,
    createdBy: 'ops:tester',
    createdAt: '2026-12-28T10:00:00.000Z',
    labelCount: 2,
    positiveCount: 1,
    negativeCount: 1,
  };
  assert.equal(projectEvaluationSetSummary(validSet).labelCount, 2);

  for (const badDate of ['2026-02-29T00:00:00Z', '2026-04-31T12:00:00Z', '0', 'not-a-date']) {
    assert.throws(
      () => projectEvaluationSetSummary({ ...validSet, createdAt: badDate }),
      httpError(502, 'EVALUATION_INVALID_RESPONSE'),
    );
  }
  assert.throws(
    () => projectEvaluationSetSummary({ ...validSet, labelCount: 1, positiveCount: 1, negativeCount: 1 }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  // P1-02: positiveCount + negativeCount MUST equal labelCount (rejects < as well as >).
  assert.throws(
    () => projectEvaluationSetSummary({ ...validSet, labelCount: 3, positiveCount: 1, negativeCount: 1 }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );

  const runId = randomUUID();
  const sampleRow = {
    canonicalCompanyId: randomUUID(),
    name: 'Acme GmbH',
    domain: 'acme.example',
    country: 'DE',
    verdict: 'FIT',
    score: 0.9,
    label: 'POSITIVE',
  };
  assert.throws(
    () => projectEvaluationReport({
      set: validSet,
      runId,
      providerKey: null,
      k: 5,
      candidateCount: 1,
      evaluated: 1,
      hits: 1,
      negatives: 0,
      unlabeled: 0,
      precisionAtK: 1,
      precisionAtLabeledK: 1,
      top: [],
    }, validSet.id, runId),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  // P1-02: precisionAtK=0 / precisionAtLabeledK=0 with hits=1, evaluated=1 MUST be rejected.
  assert.throws(
    () => projectEvaluationReport({
      set: validSet,
      runId,
      providerKey: null,
      k: 5,
      candidateCount: 1,
      evaluated: 1,
      hits: 1,
      negatives: 0,
      unlabeled: 0,
      precisionAtK: 0,
      precisionAtLabeledK: 0,
      top: [sampleRow],
    }, validSet.id, runId),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  // P1-02: evaluated MUST equal min(k, candidateCount) (rejects k=10, candidateCount=3, evaluated=1).
  assert.throws(
    () => projectEvaluationReport({
      set: validSet,
      runId,
      providerKey: null,
      k: 10,
      candidateCount: 3,
      evaluated: 1,
      hits: 1,
      negatives: 0,
      unlabeled: 0,
      precisionAtK: 1,
      precisionAtLabeledK: 1,
      top: [sampleRow],
    }, validSet.id, runId),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );

  // P1-02: Chapman recallEstimate, CI, estimate and ZERO_OVERLAP warning MUST match counts mathematically.
  assert.throws(
    () => projectCoverageReport({
      region: 'DE',
      category: 'industrial',
      sourceA: 'serper',
      sourceB: 'exa',
      countA: 2,
      countB: 2,
      overlap: 1,
      estimator: 'chapman/v1',
      estimable: true,
      reason: null,
      observedUnion: 4, // inconsistent: should be 3
      estimate: 3.5,
      ciLow: 3,
      ciHigh: 5,
      recallEstimate: 0.85,
      warning: null,
      computedAt: '2026-12-28T10:00:00.000Z',
    }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  assert.throws(
    () => projectCoverageReport({
      region: 'DE',
      category: 'industrial',
      sourceA: 'serper',
      sourceB: 'exa',
      countA: 3,
      countB: 2,
      overlap: 1,
      estimator: 'chapman/v1',
      estimable: true,
      reason: null,
      observedUnion: 4,
      estimate: 5,
      ciLow: 4,
      ciHigh: 7.771859,
      recallEstimate: 2, // impossible: should be 0.8
      warning: null,
      computedAt: '2026-12-28T10:00:00.000Z',
    }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  assert.throws(
    () => projectCoverageReport({
      region: 'DE',
      category: 'industrial',
      sourceA: 'serper',
      sourceB: 'exa',
      countA: 3,
      countB: 2,
      overlap: 1,
      estimator: 'chapman/v1',
      estimable: true,
      reason: null,
      observedUnion: 4,
      estimate: 5,
      ciLow: 4,
      ciHigh: 7.771859,
      recallEstimate: 0.8,
      warning: 'ZERO_OVERLAP', // contradictory when overlap === 1
      computedAt: '2026-12-28T10:00:00.000Z',
    }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  // P2-R2-01: Hard [0,1] bounds on precisionAtK, precisionAtLabeledK and recallEstimate MUST be enforced.
  assert.throws(
    () => projectEvaluationReport({
      set: validSet,
      runId,
      providerKey: null,
      k: 5,
      candidateCount: 1,
      evaluated: 1,
      hits: 1,
      negatives: 0,
      unlabeled: 0,
      precisionAtK: 1.0000000005,
      precisionAtLabeledK: 1,
      top: [sampleRow],
    }, validSet.id, runId, { k: 5, providerKey: null }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  assert.throws(
    () => projectEvaluationReport({
      set: validSet,
      runId,
      providerKey: null,
      k: 5,
      candidateCount: 1,
      evaluated: 1,
      hits: 0,
      negatives: 1,
      unlabeled: 0,
      precisionAtK: 0,
      precisionAtLabeledK: -0.0000000005,
      top: [{ ...sampleRow, label: 'NEGATIVE' }],
    }, validSet.id, runId, { k: 5, providerKey: null }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  assert.throws(
    () => projectCoverageReport({
      region: 'DE',
      category: 'industrial',
      sourceA: 'serper',
      sourceB: 'exa',
      countA: 3,
      countB: 3,
      overlap: 3,
      estimator: 'chapman/v1',
      estimable: true,
      reason: null,
      observedUnion: 3,
      estimate: 3,
      ciLow: 3,
      ciHigh: 3,
      recallEstimate: 1.000009,
      warning: null,
      computedAt: '2026-12-28T10:00:00.000Z',
    }, { sourceA: 'serper', sourceB: 'exa', region: 'DE', category: 'industrial' }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );

  // P1-R3-01 & P1-R3-02 DTO unit assertions: strict non-truncating length limits, required providerKey,
  // canonicalEvaluationRegion parity, and region/category/set-name mismatch rejection.
  assert.equal(canonicalEvaluationRegion('DE'), 'DE');
  assert.equal(canonicalEvaluationRegion('de'), 'DE');
  assert.equal(canonicalEvaluationRegion('德国'), 'DE');
  assert.equal(canonicalEvaluationRegion('Germany'), 'DE');
  assert.equal(canonicalEvaluationRegion('DEU'), 'DE');
  assert.equal(canonicalEvaluationRegion('DACH'), 'DACH');

  const maxRegion = 'r'.repeat(80);
  const maxCategory = 'c'.repeat(200);
  assert.throws(
    () => projectCoverageReport({
      region: `${maxRegion}x`,
      category: maxCategory,
      sourceA: 'serper',
      sourceB: 'exa',
      countA: 3,
      countB: 2,
      overlap: 1,
      estimator: 'chapman/v1',
      estimable: true,
      reason: null,
      observedUnion: 4,
      estimate: 5,
      ciLow: 4,
      ciHigh: 7.771859,
      recallEstimate: 0.8,
      warning: null,
      computedAt: '2026-12-28T10:00:00.000Z',
    }, { sourceA: 'serper', sourceB: 'exa', region: maxRegion, category: maxCategory }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  assert.throws(
    () => projectCoverageReport({
      region: maxRegion,
      category: `${maxCategory}x`,
      sourceA: 'serper',
      sourceB: 'exa',
      countA: 3,
      countB: 2,
      overlap: 1,
      estimator: 'chapman/v1',
      estimable: true,
      reason: null,
      observedUnion: 4,
      estimate: 5,
      ciLow: 4,
      ciHigh: 7.771859,
      recallEstimate: 0.8,
      warning: null,
      computedAt: '2026-12-28T10:00:00.000Z',
    }, { sourceA: 'serper', sourceB: 'exa', region: maxRegion, category: maxCategory }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  assert.throws(
    () => projectEvaluationSetView({ ...validSet, name: `${'n'.repeat(200)}x` }, { name: 'n'.repeat(200), version: 1 }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );

  // P1-R4-01 DTO unit check: duplicate canonicalCompanyId in top rejected even when counts match formula.
  assert.throws(
    () => projectEvaluationReport({
      set: validSet,
      runId,
      providerKey: null,
      k: 5,
      candidateCount: 2,
      evaluated: 2,
      hits: 2,
      negatives: 0,
      unlabeled: 0,
      precisionAtK: 1,
      precisionAtLabeledK: 1,
      top: [sampleRow, { ...sampleRow }],
    }, validSet.id, runId, { k: 5, providerKey: null }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );

  // P2-R4-01 DTO unit check: omitting ANY required nullable field across set, report row, history, run option rejected.
  for (const omitSetField of ['icpId', 'description', 'createdBy']) {
    const partial = { ...validSet };
    delete partial[omitSetField];
    assert.throws(() => projectEvaluationSetView(partial), httpError(502, 'EVALUATION_INVALID_RESPONSE'));
  }
  for (const omitRowField of ['domain', 'country', 'label']) {
    const partialRow = { ...sampleRow };
    delete partialRow[omitRowField];
    assert.throws(
      () => projectEvaluationReport({
        set: validSet,
        runId,
        providerKey: null,
        k: 5,
        candidateCount: 1,
        evaluated: 1,
        hits: omitRowField === 'label' ? 0 : 1,
        negatives: 0,
        unlabeled: omitRowField === 'label' ? 1 : 0,
        precisionAtK: omitRowField === 'label' ? 0 : 1,
        precisionAtLabeledK: omitRowField === 'label' ? null : 1,
        top: [partialRow],
      }, validSet.id, runId, { k: 5, providerKey: null }),
      httpError(502, 'EVALUATION_INVALID_RESPONSE'),
    );
  }
  const validHistory = {
    id: randomUUID(),
    region: 'DE',
    category: 'industrial',
    sourceA: 'serper',
    sourceB: 'exa',
    countA: 3,
    countB: 2,
    overlap: 1,
    estimate: 5,
    ciLow: 4,
    ciHigh: 7.771859,
    estimator: 'chapman/v1',
    computedAt: '2026-12-28T10:00:00.000Z',
  };
  for (const omitHistField of ['estimate', 'ciLow', 'ciHigh']) {
    const partialHist = { ...validHistory };
    delete partialHist[omitHistField];
    assert.throws(() => projectCoverageHistoryItem(partialHist), httpError(502, 'EVALUATION_INVALID_RESPONSE'));
  }
  assert.throws(
    () => projectEvaluationRunOption({ runId, status: 'SUCCEEDED', createdAt: '2026-12-28T10:00:00.000Z' }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );

  // P2-R5-01: Align Unicode length counting with Backend class-validator @MaxLength (surrogate pairs & variation selectors).
  const unicodeDesc4000 = `𠮷${'中'.repeat(3999)}`; // 4000 Unicode chars, 4001 UTF-16 code units
  const emojiDesc4000 = `❤\uFE0F${'中'.repeat(3999)}`; // 4000 validator chars, 4001 UTF-16 code units
  const unicodeName200 = `𠮷${'中'.repeat(199)}`; // 200 Unicode chars, 201 UTF-16 code units
  const unicodeCreator200 = `𠮷${'中'.repeat(199)}`; // 200 Unicode chars, 201 UTF-16 code units
  assert.equal(unicodeDesc4000.length, 4001);
  assert.equal(unicodeName200.length, 201);
  const projectedUnicodeSet = projectEvaluationSetSummary({
    ...validSet,
    name: unicodeName200,
    description: unicodeDesc4000,
    createdBy: unicodeCreator200,
  });
  assert.equal(projectedUnicodeSet.name, unicodeName200);
  assert.equal(projectedUnicodeSet.description, unicodeDesc4000);
  assert.equal(projectedUnicodeSet.createdBy, unicodeCreator200);
  assert.equal(
    projectEvaluationSetView({ ...validSet, description: emojiDesc4000 }).description,
    emojiDesc4000,
  );
  // Over-limit Unicode strings (4001 / 201 validator chars) are STILL rejected.
  assert.throws(
    () => projectEvaluationSetView({ ...validSet, description: `𠮷${'中'.repeat(4000)}` }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  assert.throws(
    () => projectEvaluationSetView({ ...validSet, createdBy: `𠮷${'中'.repeat(200)}` }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  assert.throws(
    () => projectEvaluationSetView({ ...validSet, name: `𠮷${'中'.repeat(200)}` }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  // Coverage history Unicode boundary rows (VARCHAR(80)/(200)) are accepted while 81/201 rejected.
  const unicodeRegion80 = `𠮷${'中'.repeat(79)}`;
  const unicodeCategory200 = `𠮷${'中'.repeat(199)}`;
  assert.equal(
    projectCoverageHistoryItem({ ...validHistory, region: unicodeRegion80, category: unicodeCategory200 }).region,
    unicodeRegion80,
  );
  assert.throws(
    () => projectCoverageHistoryItem({ ...validHistory, region: `𠮷${'中'.repeat(80)}` }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  assert.throws(
    () => projectCoverageHistoryItem({ ...validHistory, category: `𠮷${'中'.repeat(200)}` }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
  // P2-R6-01 DTO unit check: historical empty-name set allowed on read, rejected when expected.name is non-empty.
  assert.equal(projectEvaluationSetSummary({ ...validSet, name: '' }).name, '');
  assert.throws(
    () => projectEvaluationSetView({ ...validSet, name: '' }, { name: 'Expected Set', version: 1 }),
    httpError(502, 'EVALUATION_INVALID_RESPONSE'),
  );
});
