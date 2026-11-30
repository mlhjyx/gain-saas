#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FINANCE_ASSERTION_IDS,
  assertAllWalletWorkspacesUnknown,
  assertBrowserProfitRow,
  assertKnownFinanceRow,
  assertUnknownFinanceRow,
  buildFailureReceipt,
  canonicalSha256,
  redactSensitiveText,
  verifyExpectedAssertions,
  verifyReadOnlyConservation,
} from './assertions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAAS_ROOT = path.resolve(process.env.SAAS_ROOT || path.join(__dirname, '../../..'));
const ENGINE_ROOT = path.resolve(process.env.ENGINE_CHECKOUT || '/global/backend');
const SERVER_CWD = path.join(SAAS_ROOT, 'apps/server');
const SERVER_DIST_DIR = path.resolve(process.env.SERVER_DIST_DIR || path.join(SERVER_CWD, 'dist'));
const SPA_DIST_DIR = path.resolve(process.env.SPA_DIST_DIR || path.join(SAAS_ROOT, 'apps/web/dist'));
const DOCKER_BIN = process.env.DOCKER_BIN || 'docker';
const EVIDENCE_DIR = process.env.EVIDENCE_DIR
  ? path.resolve(process.env.EVIDENCE_DIR)
  : path.join(os.tmpdir(), `pr6c-finance-evidence-${process.pid}`);

const PG_IMAGE =
  'pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b';
const DOCKER_ENV = { ...process.env, DOCKER_CONTEXT: 'default' };
delete DOCKER_ENV.DOCKER_HOST;
delete DOCKER_ENV.DOCKER_TLS_VERIFY;
delete DOCKER_ENV.DOCKER_CERT_PATH;

const serverRequire = createRequire(path.join(SERVER_CWD, 'package.json'));
const rootRequire = createRequire(path.join(SAAS_ROOT, 'package.json'));
const { Client } = serverRequire('pg');
const argon2 = serverRequire('argon2');
const { chromium } = rootRequire('@playwright/test');
const activeSecrets = [];

const FIXED_HIST_FROM = '2026-06-15T00:00:00.000Z';
const FIXED_HIST_TO = '2026-06-16T00:00:00.000Z';
const FIXED_ZERO_SUB_FROM = '2026-06-15T06:00:00.000Z';
const FIXED_ZERO_SUB_TO = '2026-06-15T07:00:00.000Z';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function generateLoopbackTls(tempDir) {
  const caKey = path.join(tempDir, 'ca.key');
  const caCrt = path.join(tempDir, 'ca.crt');
  const srvKey = path.join(tempDir, 'server.key');
  const srvCsr = path.join(tempDir, 'server.csr');
  const srvExt = path.join(tempDir, 'server.ext');
  const srvCrt = path.join(tempDir, 'server.crt');

  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=pr6c-loopback-ca', '-keyout', caKey, '-out', caCrt],
    { stdio: 'pipe' },
  );
  execFileSync(
    'openssl',
    ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', srvKey, '-out', srvCsr],
    { stdio: 'pipe' },
  );
  writeFileSync(srvExt, 'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n');
  execFileSync(
    'openssl',
    ['x509', '-req', '-in', srvCsr, '-CA', caCrt, '-CAkey', caKey, '-CAcreateserial', '-days', '2', '-extfile', srvExt, '-out', srvCrt],
    { stdio: 'pipe' },
  );
  return {
    ca: readFileSync(caCrt),
    key: readFileSync(srvKey),
    cert: readFileSync(srvCrt),
  };
}

function requestHttpsJson(baseOrigin, ca, method, urlPath, { body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlPath, baseOrigin);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const headers = {
      accept: 'application/json',
      ...(payload !== undefined
        ? {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          }
        : {}),
      ...(cookie ? { cookie } : {}),
    };
    const req = https.request(
      target,
      {
        method,
        ca,
        headers,
        timeout: 15_000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            setCookie: res.headers['set-cookie'] ?? [],
            text,
            json,
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`HTTPS request timeout: ${method} ${urlPath}`)));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function queryAll(connectionString, sql, params = []) {
  const client = new Client({ connectionString, connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    const res = await client.query(sql, params);
    return res.rows;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function expectPgErrorCode(connectionString, sql, expectedCode, label) {
  let client;
  try {
    client = new Client({ connectionString, connectionTimeoutMillis: 5_000 });
    await client.connect();
    await client.query(sql);
    assert.fail(`${label}: expected PostgreSQL error ${expectedCode}, but query succeeded`);
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    assert.equal(
      err?.code,
      expectedCode,
      `${label}: expected PG code ${expectedCode}, got ${err?.code ?? err?.message}`,
    );
    return { code: err.code, message: String(err.message ?? '') };
  } finally {
    await client?.end().catch(() => undefined);
  }
}

async function captureCrossDbState(saasSuperUrl, engineSuperUrl) {
  const [walletAccounts, walletLedger, usageLedger, completionEvents] = await Promise.all([
    queryAll(
      saasSuperUrl,
      `SELECT workspace_id::text AS "workspaceId",
              currency::text AS "currency",
              available_credits::text AS "availableCredits",
              held_credits::text AS "heldCredits",
              lifetime_topped_up::text AS "lifetimeToppedUp",
              lifetime_spent::text AS "lifetimeSpent",
              status::text AS "status",
              version::text AS "version",
              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"
         FROM public.wallet_account
        ORDER BY workspace_id ASC`,
    ),
    queryAll(
      saasSuperUrl,
      `SELECT id::text AS "id",
              workspace_id::text AS "workspaceId",
              idempotency_key::text AS "idempotencyKey",
              entry_type::text AS "entryType",
              delta_available::text AS "deltaAvailable",
              delta_held::text AS "deltaHeld",
              balance_available::text AS "balanceAvailable",
              balance_held::text AS "balanceHeld",
              revenue_micros::text AS "revenueMicros",
              COALESCE(hold_id::text, '') AS "holdId",
              COALESCE(lot_id::text, '') AS "lotId",
              COALESCE(action_code::text, '') AS "actionCode",
              COALESCE(ref_type::text, '') AS "refType",
              COALESCE(ref_id::text, '') AS "refId",
              COALESCE(billable_units, -1) AS "billableUnits",
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
         FROM public.wallet_ledger
        ORDER BY created_at ASC, id ASC`,
    ),
    queryAll(
      engineSuperUrl,
      `SELECT id::text AS "id",
              workspace_id::text AS "workspaceId",
              resource_type::text AS "resourceType",
              quantity::text AS "quantity",
              COALESCE(cost_usd::text, 'NULL') AS "costUsd",
              COALESCE(ref_type::text, '') AS "refType",
              COALESCE(ref_id::text, '') AS "refId",
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
         FROM public.usage_ledger
        ORDER BY created_at ASC, id ASC`,
    ),
    queryAll(
      engineSuperUrl,
      `SELECT event_id::text AS "eventId",
              workspace_id::text AS "workspaceId",
              event_type::text AS "eventType",
              aggregate_type::text AS "aggregateType",
              aggregate_id::text AS "aggregateId",
              payload::text AS "payloadText",
              encode(sha256(convert_to(payload::text, 'UTF8')), 'hex') AS "payloadSha256",
              to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "occurredAt"
         FROM public.outbox_event
        WHERE event_type = 'DiscoveryRunCompleted'
        ORDER BY event_id ASC`,
    ),
  ]);

  return { walletAccounts, walletLedger, usageLedger, completionEvents };
}

async function startSaasInstance({
  saasAppUrl,
  opsAppDatabaseUrl,
  spaDir,
  tls,
  sessionSecret,
  opsSessionSecret,
  engineJwtPrivateKey,
}) {
  const appPort = await getFreePort();
  const tlsPort = await getFreePort();
  const origin = `https://127.0.0.1:${tlsPort}`;
  const serverLogs = [];

  const proxy = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: appPort,
        method: req.method,
        path: req.url,
        headers: {
          ...req.headers,
          host: `127.0.0.1:${tlsPort}`,
          'x-forwarded-proto': 'https',
          'x-forwarded-for': '127.0.0.1',
        },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'UPSTREAM_UNAVAILABLE' }));
    });
    req.pipe(upstream);
  });

  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(tlsPort, '127.0.0.1', resolve);
  });

  const childEnv = {
    ...process.env,
    NODE_ENV: 'production',
    NODE_PATH: [path.join(SERVER_CWD, 'node_modules'), path.join(SAAS_ROOT, 'node_modules')].join(path.delimiter),
    HOST: '127.0.0.1',
    PORT: String(appPort),
    SPA_DIST_DIR: path.relative(SERVER_CWD, spaDir || SPA_DIST_DIR),
    DATABASE_URL: saasAppUrl,
    APP_DATABASE_URL: saasAppUrl,
    ...(opsAppDatabaseUrl ? { OPS_APP_DATABASE_URL: opsAppDatabaseUrl } : {}),
    SESSION_SECRET: sessionSecret,
    OPS_SESSION_SECRET: opsSessionSecret,
    ENGINE_ORIGIN: 'http://127.0.0.1:9',
    ENGINE_OPENAPI_URL: 'http://127.0.0.1:9/api/docs-json',
    ENGINE_JWT_PRIVATE_KEY: engineJwtPrivateKey,
    ENGINE_JWT_KEY_ID: 'ci-pr6c-jwt',
    ENGINE_JWT_ISSUER: origin,
    ENGINE_JWT_AUDIENCE: 'global-backend',
    PLATFORM_AUTHORITY_MODE: 'internal_db',
    LEGACY_EXECUTION_BUDGET_MODE: 'bypass',
    WALLET_BILLING_ENABLED: 'true',
    WALLET_SIGNUP_BONUS_CREDITS: '0',
    WALLET_HOLD_SWEEP_ENABLED: 'false',
    EVENT_CONSUMER_ENABLED: 'false',
    OUTREACH_SEND_ENABLED: 'false',
    OUTREACH_SENDER_ENABLED: 'false',
    OUTREACH_IMAP_ENABLED: 'false',
    CAMPAIGN_PLAN_JOB_ENABLED: 'false',
  };
  delete childEnv.OPS_OWNER_DATABASE_URL;

  const child = spawn(process.execPath, [path.join(SERVER_DIST_DIR, 'main.js')], {
    cwd: SERVER_CWD,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    if (serverLogs.length >= 80) serverLogs.shift();
    serverLogs.push(chunk.toString('utf8'));
  });
  child.stderr.on('data', (chunk) => {
    if (serverLogs.length >= 80) serverLogs.shift();
    serverLogs.push(chunk.toString('utf8'));
  });

  const stop = async () => {
    await new Promise((resolve) => proxy.close(() => resolve()));
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        sleep(5_000).then(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
        }),
      ]);
    }
  };

  try {
    let liveReady = false;
    for (let i = 0; i < 360; i += 1) {
      if (child.exitCode !== null) {
        throw new Error(`NestJS server exited prematurely (code=${child.exitCode}): ${serverLogs.join('')}`);
      }
      try {
        const res = await requestHttpsJson(origin, tls.ca, 'GET', '/health/live');
        if (res.status === 200) {
          liveReady = true;
          break;
        }
      } catch {
        // wait for listen
      }
      await sleep(250);
    }
    assert.ok(liveReady, `NestJS server failed to become live: ${serverLogs.join('')}`);
    const spaRes = await requestHttpsJson(origin, tls.ca, 'GET', '/ops');
    assert.equal(
      spaRes.status,
      200,
      `SPA /ops HTML entry must return 200 (body=${spaRes.text.slice(0, 300)}, logs=${serverLogs.join('').slice(-500)})`,
    );
    assert.match(String(spaRes.headers['content-type'] ?? ''), /text\/html/i);
    return { origin, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true });
  } catch (primaryErr) {
    if (!process.env.CI && existsSync('/usr/bin/google-chrome')) {
      return await chromium.launch({ headless: true, channel: 'chrome' });
    }
    throw primaryErr;
  }
}

async function inspectOpsWalletInBrowser(browser, origin, opsEmail, opsPassword) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    locale: 'zh-CN',
    viewport: { width: 1440, height: 900 },
  });
  const observedUrls = [];
  const externalUrls = [];

  try {
    const page = await context.newPage();
    page.on('request', (req) => {
      const url = req.url();
      observedUrls.push(url);
      if (!url.startsWith(origin + '/') && url !== origin && !url.startsWith('data:') && !url.startsWith('blob:')) {
        externalUrls.push(url);
      }
    });

    await page.goto(`${origin}/ops?tab=wallet`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const loginCard = page.locator('form.ops__login-card');
    await loginCard.waitFor({ state: 'visible', timeout: 20_000 });
    await loginCard.locator('input[type="email"]').fill(opsEmail);
    await loginCard.locator('input[type="password"]').fill(opsPassword);
    await loginCard.locator('button[type="submit"]').click();

    const panel = page.locator('[data-gs="ops-wallet-panel"]');
    await panel.waitFor({ state: 'visible', timeout: 20_000 });
    await page.locator('[data-gs="ops-profit-totals"]').waitFor({ state: 'visible', timeout: 20_000 });

    // Wait until refresh button settles (loading === false)
    await page
      .locator('[data-gs="ops-wallet-panel"] button', { hasText: '刷新数据' })
      .waitFor({ state: 'visible', timeout: 15_000 });

    const snapshot = await page.evaluate(() => {
      const card = document.querySelector('[data-gs="ops-wallet-profit-card"]');
      const totalsEl = document.querySelector('[data-gs="ops-profit-totals"]');
      const statusP = Array.from(card?.querySelectorAll('p.ops__muted') ?? []).find((el) =>
        (el.textContent ?? '').includes('底层成本状态：'),
      );
      const rows = Array.from(document.querySelectorAll('[data-gs="ops-profit-table"] tbody tr')).map((tr) => {
        const tds = Array.from(tr.querySelectorAll('td')).map((td) => (td.textContent ?? '').trim());
        return {
          workspaceName: tds[0] ?? '',
          settledCredits: tds[1] ?? '',
          paidRevenueCny: tds[2] ?? '',
          engineCostCny: tds[3] ?? '',
          grossProfitCny: tds[4] ?? '',
          grossMarginLabel: tds[5] ?? '',
          topUpBonus: tds[6] ?? '',
        };
      });
      return {
        statusBanner: statusP ? (statusP.textContent ?? '').replace(/\s+/g, ' ').trim() : null,
        totalsText: totalsEl ? (totalsEl.textContent ?? '').replace(/\s+/g, ' ').trim() : '',
        rows,
      };
    });

    assert.deepEqual(externalUrls, [], `Browser issued unexpected non-loopback requests: ${externalUrls.join(', ')}`);
    assert.ok(
      observedUrls.some((u) => u.includes('/api/ops/wallet/profit-reconciliation')),
      'Browser must request /api/ops/wallet/profit-reconciliation without route mock',
    );
    return {
      ...snapshot,
      requestCount: observedUrls.length,
      externalRequestCount: externalUrls.length,
    };
  } finally {
    await context.close().catch(() => undefined);
  }
}

async function main() {
  const startedAtMs = Date.now();
  assert.ok(existsSync(path.join(SERVER_DIST_DIR, 'main.js')), `Missing built server: ${SERVER_DIST_DIR}/main.js`);
  assert.ok(existsSync(path.join(SPA_DIST_DIR, 'index.html')), `Missing built web SPA: ${SPA_DIST_DIR}/index.html`);
  const engineSchemaPath = path.join(ENGINE_ROOT, 'packages/db/prisma/schema.prisma');
  assert.ok(existsSync(engineSchemaPath), `Missing Backend Prisma schema: ${engineSchemaPath}`);

  mkdirSync(EVIDENCE_DIR, { recursive: true });
  // Prefer /tmp directly because TMPDIR in some agent sandboxes points under ~/.t3/... (dotfile segment),
  // and Express 5 res.sendFile(absPath) rejects any path containing a dotfile directory segment.
  const dotfileFreeTmpRoot = existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const tempSecretsDir = mkdtempSync(path.join(dotfileFreeTmpRoot, 'pr6c-secrets-'));
  const spaMountDir = path.join(tempSecretsDir, 'spa-dist');
  symlinkSync(SPA_DIST_DIR, spaMountDir, 'dir');

  const runSuffix = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const project = `ci6c-${runSuffix}`;
  const containerName = `${project}-pg`;
  const dbPrefix = `ci6c_${randomBytes(3).toString('hex')}`;
  const saasDb = `${dbPrefix}_saas`;
  const engineDb = `${dbPrefix}_engine`;
  const engineEmptyDb = `${dbPrefix}_engine_empty`;

  const pw = {
    pg: process.env.TEST_PUBLIC_PG_PLACEHOLDER || randomBytes(18).toString('hex'),
    saasOwner: randomBytes(18).toString('hex'),
    saasApp: randomBytes(18).toString('hex'),
    engineOwner: randomBytes(18).toString('hex'),
    engineAppUser: randomBytes(18).toString('hex'),
    opsCostReader: randomBytes(18).toString('hex'),
    opsDeniedReader: randomBytes(18).toString('hex'),
    opsMissingRelReader: randomBytes(18).toString('hex'),
    opsUserPassword: `Ops-${randomBytes(12).toString('hex')}!9`,
    tenantUserPassword: `Tenant-${randomBytes(12).toString('hex')}!9`,
    sessionSecret: randomBytes(32).toString('hex'),
    opsSessionSecret: randomBytes(32).toString('hex'),
  };
  activeSecrets.push(...Object.values(pw));

  let containerRemoved = false;
  const removePgContainer = () => {
    if (containerRemoved) return;
    containerRemoved = true;
    try {
      execFileSync(DOCKER_BIN, ['rm', '-fv', containerName], {
        env: DOCKER_ENV,
        stdio: 'ignore',
        timeout: 60_000,
      });
    } catch {
      // already removed or removal in progress (--rm)
    }
  };
  const awaitPgContainerGone = async () => {
    removePgContainer();
    for (let i = 0; i < 60; i += 1) {
      const remaining = execFileSync(
        DOCKER_BIN,
        ['ps', '-aq', '--filter', `name=^/${containerName}$`],
        { env: DOCKER_ENV, encoding: 'utf8', timeout: 10_000 },
      ).trim();
      if (!remaining) return;
      try {
        execFileSync(DOCKER_BIN, ['rm', '-fv', containerName], {
          env: DOCKER_ENV,
          stdio: 'ignore',
          timeout: 20_000,
        });
      } catch {
        // ignore removal-in-progress race
      }
      await sleep(500);
    }
  };
  const onSignal = () => {
    removePgContainer();
    process.exit(1);
  };
  process.on('exit', removePgContainer);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let browser = null;
  let activeServer = null;
  const assertionResults = [];
  const recordAssertion = (id, evidence) => {
    assertionResults.push({ id, passed: true, evidence });
    console.log(`[PASS] ${id}`, JSON.stringify(evidence));
  };

  try {
    const tls = generateLoopbackTls(tempSecretsDir);
    const { privateKey: jwtKeyObj } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const engineJwtPrivateKey = jwtKeyObj.export({ type: 'pkcs8', format: 'pem' }).toString();
    activeSecrets.push(engineJwtPrivateKey);

    const dockerLabels = ['--label', `ci.gain.finance-crossdb=${project}`];
    if (process.env.GITHUB_RUN_ID && process.env.GITHUB_RUN_ATTEMPT) {
      dockerLabels.push(
        '--label',
        `ci.gain.finance-crossdb.run=${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`,
      );
    }

    const pgEnvFile = path.join(tempSecretsDir, 'pg.env');
    writeFileSync(pgEnvFile, `POSTGRES_PASSWORD=${pw.pg}\n`, { mode: 0o600 });
    assert.equal(statSync(pgEnvFile).mode & 0o777, 0o600, 'pg.env must have 0600 permissions');
    try {
      execFileSync(
        DOCKER_BIN,
        [
          'run',
          '-d',
          '--rm',
          '--memory=768m',
          ...dockerLabels,
          '--name',
          containerName,
          '--env-file',
          pgEnvFile,
          '-p',
          '127.0.0.1::5432',
          PG_IMAGE,
          'postgres',
          '-c',
          'fsync=off',
          '-c',
          'synchronous_commit=off',
          '-c',
          'full_page_writes=off',
        ],
        { env: DOCKER_ENV, stdio: 'pipe', timeout: 60_000 },
      );
    } catch (dockerErr) {
      const stderrText = Buffer.isBuffer(dockerErr?.stderr)
        ? dockerErr.stderr.toString('utf8').trim()
        : String(dockerErr?.stderr ?? '').trim();
      const rawMsg = stderrText || String(dockerErr?.message || dockerErr);
      const wrapped = new Error(redactSensitiveText(`Failed to start disposable PostgreSQL container: ${rawMsg}`, activeSecrets));
      wrapped.operation = 'docker-run-pg';
      wrapped.status = typeof dockerErr?.status === 'number' ? dockerErr.status : 1;
      throw wrapped;
    } finally {
      rmSync(pgEnvFile, { force: true });
    }

    let pgReady = false;
    for (let attempt = 0; attempt < 180; attempt += 1) {
      try {
        execFileSync(
          DOCKER_BIN,
          ['exec', containerName, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres'],
          { env: DOCKER_ENV, stdio: 'ignore', timeout: 10_000 },
        );
        pgReady = true;
        break;
      } catch {
        await sleep(1_000);
      }
    }
    assert.ok(pgReady, 'Disposable pgvector PostgreSQL did not become ready');

    const portLine = execFileSync(DOCKER_BIN, ['port', containerName, '5432/tcp'], { env: DOCKER_ENV })
      .toString('utf8')
      .trim()
      .split('\n')[0] ?? '';
    const pgPort = portLine.slice(portLine.lastIndexOf(':') + 1);
    assert.match(pgPort, /^\d+$/, `Unexpected docker port mapping: ${portLine}`);

    const dbUrl = (user, password, db) => `postgresql://${user}:${password}@127.0.0.1:${pgPort}/${db}`;
    const superAdminUrl = dbUrl('postgres', pw.pg, 'postgres');
    const saasSuperUrl = dbUrl('postgres', pw.pg, saasDb);
    const engineSuperUrl = dbUrl('postgres', pw.pg, engineDb);
    const saasOwnerUrl = dbUrl('ci_saas_owner', pw.saasOwner, saasDb);
    const saasAppUrl = dbUrl('gain_saas_app', pw.saasApp, saasDb);
    const engineMigrateUrl = dbUrl('global', pw.engineOwner, engineDb);
    const engineCostReaderUrl = dbUrl('ci_ops_cost_reader', pw.opsCostReader, engineDb);
    const engineDeniedReaderUrl = dbUrl('ci_ops_denied_reader', pw.opsDeniedReader, engineDb);
    const engineAppUserUrl = dbUrl('app_user', pw.engineAppUser, engineDb);
    const engineMissingRelUrl = dbUrl('ci_ops_missing_rel_reader', pw.opsMissingRelReader, engineEmptyDb);

    // 1. Provision isolated databases & owners with PUBLIC connect revoked
    await queryAll(
      superAdminUrl,
      `CREATE ROLE global LOGIN SUPERUSER PASSWORD '${pw.engineOwner}';
       CREATE ROLE gain_saas_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
       CREATE ROLE ci_saas_owner LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${pw.saasOwner}';`,
    );
    for (const [dbName, owner] of [
      [saasDb, 'ci_saas_owner'],
      [engineDb, 'global'],
      [engineEmptyDb, 'global'],
    ]) {
      await queryAll(superAdminUrl, `CREATE DATABASE "${dbName}" OWNER "${owner}"`);
      await queryAll(superAdminUrl, `REVOKE CONNECT ON DATABASE "${dbName}" FROM PUBLIC`);
    }

    // 2. Apply all real SaaS & Backend Prisma migrations
    const prismaCli = path.join(SERVER_CWD, 'node_modules/.bin/prisma');
    execFileSync(prismaCli, ['migrate', 'deploy', '--schema', path.join(SERVER_CWD, 'prisma/schema.prisma')], {
      cwd: SERVER_CWD,
      env: { ...process.env, DATABASE_URL: saasOwnerUrl },
      stdio: 'pipe',
      timeout: 180_000,
    });
    execFileSync(prismaCli, ['migrate', 'deploy', '--schema', engineSchemaPath], {
      cwd: SERVER_CWD,
      env: { ...process.env, DATABASE_URL: engineMigrateUrl },
      stdio: 'pipe',
      timeout: 240_000,
    });

    const [saasMigrationCountRow] = await queryAll(
      saasSuperUrl,
      `SELECT count(*)::int AS n FROM public._prisma_migrations WHERE finished_at IS NOT NULL`,
    );
    const [engineMigrationCountRow] = await queryAll(
      engineSuperUrl,
      `SELECT count(*)::int AS n FROM public._prisma_migrations WHERE finished_at IS NOT NULL`,
    );
    assert.ok(saasMigrationCountRow.n >= 50, `Expected SaaS migrations >= 50, got ${saasMigrationCountRow.n}`);
    assert.ok(engineMigrationCountRow.n >= 280, `Expected Backend migrations >= 280, got ${engineMigrationCountRow.n}`);

    // 3. Provision restricted runtime & Ops cross-DB roles
    await queryAll(
      saasSuperUrl,
      `ALTER ROLE gain_saas_app WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${pw.saasApp}';
       GRANT CONNECT ON DATABASE "${saasDb}" TO gain_saas_app;`,
    );
    await queryAll(
      engineSuperUrl,
      `ALTER ROLE app_user WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${pw.engineAppUser}';
       CREATE ROLE ci_ops_cost_reader LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS PASSWORD '${pw.opsCostReader}';
       CREATE ROLE ci_ops_denied_reader LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${pw.opsDeniedReader}';
       GRANT CONNECT ON DATABASE "${engineDb}" TO app_user, ci_ops_cost_reader, ci_ops_denied_reader;
       GRANT USAGE ON SCHEMA public TO ci_ops_cost_reader, ci_ops_denied_reader;
       REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ci_ops_cost_reader, ci_ops_denied_reader;
       REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ci_ops_cost_reader, ci_ops_denied_reader;
       REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM ci_ops_cost_reader, ci_ops_denied_reader;
       GRANT SELECT ON TABLE public.usage_ledger TO ci_ops_cost_reader;`,
    );
    await queryAll(
      dbUrl('postgres', pw.pg, engineEmptyDb),
      `CREATE ROLE ci_ops_missing_rel_reader LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${pw.opsMissingRelReader}';
       GRANT CONNECT ON DATABASE "${engineEmptyDb}" TO ci_ops_missing_rel_reader;
       GRANT USAGE ON SCHEMA public TO ci_ops_missing_rel_reader;`,
    );

    // 4. Verify Cross-DB & Least-Privilege Role Isolation
    await expectPgErrorCode(
      dbUrl('gain_saas_app', pw.saasApp, engineDb),
      'SELECT 1',
      '42501',
      'gain_saas_app must not connect to engineDb',
    );
    await expectPgErrorCode(
      dbUrl('ci_ops_cost_reader', pw.opsCostReader, saasDb),
      'SELECT 1',
      '42501',
      'ci_ops_cost_reader must not connect to saasDb',
    );
    const [costReaderRoleMeta] = await queryAll(
      engineCostReaderUrl,
      `SELECT current_user::text AS role_name, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    assert.deepEqual(costReaderRoleMeta, {
      role_name: 'ci_ops_cost_reader',
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: true,
    });
    await expectPgErrorCode(
      engineCostReaderUrl,
      `INSERT INTO public.usage_ledger (id, workspace_id, resource_type, quantity, cost_usd)
       VALUES (gen_random_uuid(), gen_random_uuid(), 'llm', 1, 0)`,
      '42501',
      'ci_ops_cost_reader must not INSERT usage_ledger',
    );
    await expectPgErrorCode(
      engineCostReaderUrl,
      `DELETE FROM public.usage_ledger`,
      '42501',
      'ci_ops_cost_reader must not DELETE usage_ledger',
    );
    await expectPgErrorCode(
      engineCostReaderUrl,
      `SELECT count(*) FROM public.outbox_event`,
      '42501',
      'ci_ops_cost_reader must not read outbox_event',
    );

    // 5. Seed minimal active Ops operator + Phase 1 Complete-Coverage Fixtures (A06 + Positive Control)
    const opsEmail = 'ops-finance@example.invalid';
    const opsActorId = randomUUID();
    const opsPasswordHash = await argon2.hash(pw.opsUserPassword);
    await queryAll(
      saasOwnerUrl,
      `INSERT INTO public.ops_user (id, email, password_hash, status, created_at)
       VALUES ($1::uuid, $2, $3, 'active', now())`,
      [opsActorId, opsEmail, opsPasswordHash],
    );

    const ws = {
      zero: randomUUID(),
      pos: randomUUID(),
      neg: randomUUID(),
      engPos: randomUUID(),
      histBoundary: randomUUID(),
      histZero: randomUUID(),
      noMatch: randomUUID(),
      nullRow: randomUUID(),
      mixedNull: randomUUID(),
      engNull: randomUUID(),
    };
    const runs = {
      zero: randomUUID(),
      pos: randomUUID(),
      neg: randomUUID(),
      histBoundary: randomUUID(),
    };

    const { PrismaService } = serverRequire(path.join(SERVER_CWD, 'dist/shared/prisma.service.js'));
    const { AuditService } = serverRequire(path.join(SERVER_CWD, 'dist/shared/audit.service.js'));
    const { WalletService } = serverRequire(path.join(SERVER_CWD, 'dist/wallet/wallet.service.js'));
    const seedPrisma = new PrismaService({ datasourceUrl: saasAppUrl, enforcePrincipal: true });
    await seedPrisma.verifyPrincipal();
    const seedWallet = new WalletService(
      { WALLET_BILLING_ENABLED: true, WALLET_HOLD_TTL_MINUTES: 360, WALLET_HOLD_SWEEP_INTERVAL_MS: 600_000 },
      seedPrisma,
      new AuditService(seedPrisma),
    );

    const createSaasAndEngineWorkspaces = async (entries) => {
      for (const { id, name, saasOnly, engineOnly } of entries) {
        if (!engineOnly) {
          await queryAll(
            saasOwnerUrl,
            `INSERT INTO public.workspace (id, name, updated_at) VALUES ($1::uuid, $2, now())`,
            [id, name],
          );
        }
        if (!saasOnly) {
          await queryAll(
            engineSuperUrl,
            `INSERT INTO public.workspace (id, name, updated_at) VALUES ($1::uuid, $2, now())`,
            [id, name],
          );
        }
      }
    };

    const settleWorkspaceRevenue = async ({ workspaceId, topUpCredits, bonusCredits = 0, holdCredits, billableUnits, tag }) => {
      await seedWallet.topUp(
        workspaceId,
        { credits: String(topUpCredits), unitPriceMicros: '10000', externalOrderId: `ord-${tag}` },
        opsActorId,
      );
      if (bonusCredits > 0) {
        await seedWallet.grantBonus(
          workspaceId,
          {
            credits: String(bonusCredits),
            sourceType: 'PROMO_BONUS',
            expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
            externalOrderId: `bonus-${tag}`,
          },
          opsActorId,
        );
      }
      const held = await seedWallet.holdCredits(workspaceId, {
        idempotencyKey: `hold-${tag}`,
        actionCode: 'DISCOVERY_QUALIFIED_LEAD',
        refType: 'discovery_run',
        refId: `run-${tag}`,
        credits: String(holdCredits),
      });
      return seedWallet.settleHold(workspaceId, {
        holdId: held.hold.id,
        billableUnits,
        note: `settle-${tag}`,
      });
    };

    await createSaasAndEngineWorkspaces([
      { id: ws.zero, name: 'Finance Zero Cost Co' },
      { id: ws.pos, name: 'Finance Positive Margin Co' },
      { id: ws.neg, name: 'Finance Negative Margin Co' },
      { id: ws.engPos, name: 'Engine Only Positive Cost Co', engineOnly: true },
      { id: ws.histBoundary, name: 'Fixed Window Boundary Co' },
      { id: ws.histZero, name: 'Fixed Window Zero Co' },
    ]);

    const anchorNowMs = Date.now();
    const liveEventIso = new Date(anchorNowMs - 120_000).toISOString();
    const liveWindowFrom = new Date(anchorNowMs - 600_000).toISOString();

    await settleWorkspaceRevenue({
      workspaceId: ws.zero,
      topUpCredits: 200,
      holdCredits: 150,
      billableUnits: 10,
      tag: 'zero',
    });
    await settleWorkspaceRevenue({
      workspaceId: ws.pos,
      topUpCredits: 300,
      bonusCredits: 40,
      holdCredits: 200,
      billableUnits: 16,
      tag: 'pos',
    });
    await settleWorkspaceRevenue({
      workspaceId: ws.neg,
      topUpCredits: 100,
      holdCredits: 100,
      billableUnits: 5,
      tag: 'neg',
    });

    // Historical fixed-window workspaces (2026-06-15 UTC, strictly >150d old so isolated from live 30d browser window)
    await settleWorkspaceRevenue({
      workspaceId: ws.histBoundary,
      topUpCredits: 300,
      holdCredits: 100,
      billableUnits: 10,
      tag: 'hist-in',
    });
    const histBeforeHold = await seedWallet.holdCredits(ws.histBoundary, {
      idempotencyKey: 'hold-hist-before',
      actionCode: 'DISCOVERY_QUALIFIED_LEAD',
      refType: 'discovery_run',
      refId: 'run-hist-before',
      credits: '50',
    });
    await seedWallet.settleHold(ws.histBoundary, { holdId: histBeforeHold.hold.id, billableUnits: 5, note: 'before-from' });

    const histAtToHold = await seedWallet.holdCredits(ws.histBoundary, {
      idempotencyKey: 'hold-hist-at-to',
      actionCode: 'DISCOVERY_QUALIFIED_LEAD',
      refType: 'discovery_run',
      refId: 'run-hist-at-to',
      credits: '30',
    });
    await seedWallet.settleHold(ws.histBoundary, { holdId: histAtToHold.hold.id, billableUnits: 3, note: 'at-to' });

    await settleWorkspaceRevenue({
      workspaceId: ws.histZero,
      topUpCredits: 100,
      holdCredits: 40,
      billableUnits: 4,
      tag: 'hist-zero',
    });

    // Align historical window ledger timestamps to exact millisecond boundaries around [2026-06-15T00:00:00.000Z, 2026-06-16T00:00:00.000Z)
    await queryAll(
      saasSuperUrl,
      `UPDATE public.wallet_ledger SET created_at = '2026-06-15T12:00:00.000Z'::timestamptz
        WHERE workspace_id = $1::uuid`,
      [ws.histBoundary],
    );
    await queryAll(
      saasSuperUrl,
      `UPDATE public.wallet_ledger SET created_at = '2026-06-14T23:59:59.999Z'::timestamptz
        WHERE workspace_id = $1::uuid AND hold_id = $2::uuid`,
      [ws.histBoundary, histBeforeHold.hold.id],
    );
    await queryAll(
      saasSuperUrl,
      `UPDATE public.wallet_ledger SET created_at = '2026-06-16T00:00:00.000Z'::timestamptz
        WHERE workspace_id = $1::uuid AND hold_id = $2::uuid`,
      [ws.histBoundary, histAtToHold.hold.id],
    );
    await queryAll(
      saasSuperUrl,
      `UPDATE public.wallet_ledger SET created_at = '2026-06-15T06:30:00.000Z'::timestamptz
        WHERE workspace_id = $1::uuid`,
      [ws.histZero],
    );

    const liveWindowTo = new Date(Date.now() + 60_000).toISOString();

    // Seed Backend usage_ledger + immutable DiscoveryRunCompleted outbox_event rows
    await queryAll(
      engineSuperUrl,
      `INSERT INTO public.usage_ledger (id, workspace_id, resource_type, quantity, cost_usd, ref_type, ref_id, meta, created_at)
       VALUES
         (gen_random_uuid(), $1::uuid, 'llm', 120, 0, 'discovery_run', $7, '{"runId":"zero-1"}'::jsonb, $11::timestamptz),
         (gen_random_uuid(), $1::uuid, 'search', 2, 0, 'discovery_run', $7, '{"runId":"zero-1"}'::jsonb, $11::timestamptz),
         (gen_random_uuid(), $2::uuid, 'llm', 1500, 0.12, 'discovery_run', $8, '{"runId":"pos-1"}'::jsonb, $11::timestamptz),
         (gen_random_uuid(), $2::uuid, 'search', 6, 0.18, 'discovery_run', $8, '{"runId":"pos-1"}'::jsonb, $11::timestamptz),
         (gen_random_uuid(), $3::uuid, 'llm', 8000, 0.80, 'discovery_run', $9, '{"runId":"neg-1"}'::jsonb, $11::timestamptz),
         (gen_random_uuid(), $3::uuid, 'search', 15, 0.45, 'discovery_run', $9, '{"runId":"neg-1"}'::jsonb, $11::timestamptz),
         (gen_random_uuid(), $4::uuid, 'llm', 2400, 0.25, 'discovery_run', 'eng-pos-1', '{"runId":"eng-pos-1"}'::jsonb, $11::timestamptz),
         (gen_random_uuid(), $5::uuid, 'llm', 9000, 9.99, 'discovery_run', $10, '{"boundary":"before_from"}'::jsonb, '2026-06-14T23:59:59.999Z'::timestamptz),
         (gen_random_uuid(), $5::uuid, 'llm', 1000, 0.10, 'discovery_run', $10, '{"boundary":"at_from_inclusive"}'::jsonb, '2026-06-15T00:00:00.000Z'::timestamptz),
         (gen_random_uuid(), $5::uuid, 'search', 5, 0.15, 'discovery_run', $10, '{"boundary":"mid_window"}'::jsonb, '2026-06-15T12:00:00.000Z'::timestamptz),
         (gen_random_uuid(), $5::uuid, 'llm', 8000, 8.88, 'discovery_run', $10, '{"boundary":"at_to_exclusive"}'::jsonb, '2026-06-16T00:00:00.000Z'::timestamptz),
         (gen_random_uuid(), $6::uuid, 'llm', 200, 0, 'discovery_run', 'hist-zero-1', '{"window":"sub_zero"}'::jsonb, '2026-06-15T06:30:00.000Z'::timestamptz)`,
      [
        ws.zero,
        ws.pos,
        ws.neg,
        ws.engPos,
        ws.histBoundary,
        ws.histZero,
        runs.zero,
        runs.pos,
        runs.neg,
        runs.histBoundary,
        liveEventIso,
      ],
    );

    const insertCompletionEvent = async (workspaceId, runId, status, cost, matchUnits, occurredIso) => {
      const eventId = randomUUID();
      const planId = randomUUID();
      const payload = {
        planId,
        runId,
        status,
        cost,
        costBasis: 'usage_ledger-runid/v1',
        stats: { fit: { match: matchUnits } },
      };
      await queryAll(
        engineSuperUrl,
        `INSERT INTO public.outbox_event (event_id, workspace_id, event_type, aggregate_type, aggregate_id, payload, occurred_at, published_at)
         VALUES ($1::uuid, $2::uuid, 'DiscoveryRunCompleted', 'DiscoveryRun', $3, $4::jsonb, $5::timestamptz, $5::timestamptz)`,
        [eventId, workspaceId, runId, JSON.stringify(payload), occurredIso],
      );
      return eventId;
    };

    await insertCompletionEvent(ws.zero, runs.zero, 'DONE', 0, 10, liveEventIso);
    await insertCompletionEvent(ws.pos, runs.pos, 'DONE', 0.3, 16, liveEventIso);
    await insertCompletionEvent(ws.neg, runs.neg, 'PARTIAL', 1.25, 5, liveEventIso);
    await insertCompletionEvent(ws.histBoundary, runs.histBoundary, 'DONE', 0.25, 10, '2026-06-15T12:00:00.000Z');

    // 6. Launch Chromium & NestJS Instance #1 (ci_ops_cost_reader)
    browser = await launchBrowser();
    activeServer = await startSaasInstance({
      saasAppUrl,
      opsAppDatabaseUrl: engineCostReaderUrl,
      spaDir: spaMountDir,
      tls,
      sessionSecret: pw.sessionSecret,
      opsSessionSecret: pw.opsSessionSecret,
      engineJwtPrivateKey,
    });

    // Minimal Ops auth guard sanity check before Snapshot #1 (tenant registration writes workspace, so do it first!)
    const unauthRes = await requestHttpsJson(activeServer.origin, tls.ca, 'GET', '/api/ops/wallet/profit-reconciliation');
    assert.equal(unauthRes.status, 401, 'Unauthenticated Ops profit-reconciliation must return 401');

    const tenantReg = await requestHttpsJson(activeServer.origin, tls.ca, 'POST', '/api/auth/register', {
      body: {
        email: 'tenant-guard-check@example.invalid',
        password: pw.tenantUserPassword,
        companyName: 'Tenant Guard Check Co',
      },
    });
    assert.equal(tenantReg.status, 200, 'Synthetic tenant registration must return 200');
    const tenantCookie = (tenantReg.setCookie.find((c) => c.startsWith('saas_session=')) ?? '').split(';')[0];
    assert.ok(tenantCookie.startsWith('saas_session='), 'Missing saas_session cookie');
    const tenantForbiddenRes = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      '/api/ops/wallet/profit-reconciliation',
      { cookie: tenantCookie },
    );
    assert.equal(tenantForbiddenRes.status, 401, 'Tenant session must be rejected by OpsGuard with 401');

    const opsLoginRes = await requestHttpsJson(activeServer.origin, tls.ca, 'POST', '/api/ops/auth/login', {
      body: { email: opsEmail, password: pw.opsUserPassword },
    });
    assert.equal(opsLoginRes.status, 200, 'Active Ops login must return 200');
    const rawOpsSetCookie = opsLoginRes.setCookie.find((c) => c.startsWith('saas_ops_session=')) ?? '';
    assert.match(rawOpsSetCookie, /;\s*HttpOnly/i, 'Ops cookie must be HttpOnly');
    assert.match(rawOpsSetCookie, /;\s*Secure/i, 'Ops cookie must be Secure in production mode');
    const opsCookie = rawOpsSetCookie.split(';')[0];

    // Take Snapshot #1 BEFORE Phase 1 SQL + HTTP + Browser reconciliation reads
    // Note: Browser login issues a session row in `session` + `audit_log`, NOT touching wallet_account / wallet_ledger / usage_ledger / outbox_event!
    const snapshotPhase1Before = await captureCrossDbState(saasSuperUrl, engineSuperUrl);

    // Direct SQL cross-check on both databases via restricted roles
    const sqlSaasLiveRows = await queryAll(
      saasAppUrl,
      `SELECT workspace_id::text, settled_credits::text, paid_revenue_micros::text
         FROM public.app_ops_wallet_profit_summary($1::timestamptz, $2::timestamptz, NULL)`,
      [liveWindowFrom, liveWindowTo],
    );
    const sqlEngineLiveRows = await queryAll(
      engineCostReaderUrl,
      `SELECT workspace_id::text AS workspace_id,
              CASE WHEN COUNT(cost_usd) = COUNT(*) THEN SUM(cost_usd) END AS cost_usd
         FROM public.usage_ledger
        WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
        GROUP BY workspace_id`,
      [liveWindowFrom, liveWindowTo],
    );
    assert.equal(sqlSaasLiveRows.length, 3, 'Expected 3 workspaces with wallet_ledger rows in live window');
    assert.equal(sqlEngineLiveRows.length, 4, 'Expected 4 workspaces with usage_ledger rows in live window');
    const sqlSaasByWs = new Map(sqlSaasLiveRows.map((r) => [r.workspace_id, r]));
    assert.deepEqual(sqlSaasByWs.get(ws.zero), {
      workspace_id: ws.zero,
      settled_credits: '100',
      paid_revenue_micros: '1000000',
    });
    assert.deepEqual(sqlSaasByWs.get(ws.pos), {
      workspace_id: ws.pos,
      settled_credits: '160',
      paid_revenue_micros: '1200000',
    });
    assert.deepEqual(sqlSaasByWs.get(ws.neg), {
      workspace_id: ws.neg,
      settled_credits: '50',
      paid_revenue_micros: '500000',
    });
    const sqlEnginePhase1ByWs = new Map(sqlEngineLiveRows.map((r) => [r.workspace_id, Number(r.cost_usd)]));
    assert.equal(sqlEnginePhase1ByWs.get(ws.zero), 0);
    assert.equal(sqlEnginePhase1ByWs.get(ws.pos), 0.3);
    assert.equal(sqlEnginePhase1ByWs.get(ws.neg), 1.25);
    assert.equal(sqlEnginePhase1ByWs.get(ws.engPos), 0.25);

    // HTTP Reads for Phase 1 (Live Window, Single-Workspace Zero, Fixed Historical Window, Fixed Pure-Zero Window)
    const httpLivePhase1 = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${encodeURIComponent(liveWindowFrom)}&to=${encodeURIComponent(liveWindowTo)}`,
      { cookie: opsCookie },
    );
    assert.equal(httpLivePhase1.status, 200);
    const p1 = httpLivePhase1.json.data;
    assert.equal(p1.engineCostStatus, 'ok');

    const httpZeroSingle = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${encodeURIComponent(liveWindowFrom)}&to=${encodeURIComponent(liveWindowTo)}&workspaceId=${ws.zero}`,
      { cookie: opsCookie },
    );
    assert.equal(httpZeroSingle.status, 200);

    const httpFixedZeroSub = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${FIXED_ZERO_SUB_FROM}&to=${FIXED_ZERO_SUB_TO}`,
      { cookie: opsCookie },
    );
    assert.equal(httpFixedZeroSub.status, 200);

    const httpFixedHist = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${FIXED_HIST_FROM}&to=${FIXED_HIST_TO}`,
      { cookie: opsCookie },
    );
    assert.equal(httpFixedHist.status, 200);

    // Real Chromium Browser Read #1 (Complete-Coverage Positive Control + A06)
    const browserPhase1 = await inspectOpsWalletInBrowser(
      browser,
      activeServer.origin,
      opsEmail,
      pw.opsUserPassword,
    );
    assert.equal(browserPhase1.statusBanner, null, 'Phase 1 engineCostStatus is ok so unavailable banner must be absent');
    assert.ok(!browserPhase1.totalsText.includes('待核对'), `Phase 1 complete totals must not show 待核对: ${browserPhase1.totalsText}`);
    assert.ok(browserPhase1.totalsText.includes('¥19.44'), `Expected paid revenue ¥19.44 in totals: ${browserPhase1.totalsText}`);
    assert.ok(browserPhase1.totalsText.includes('¥12.96'), `Expected engine cost ¥12.96 in totals: ${browserPhase1.totalsText}`);
    assert.ok(browserPhase1.totalsText.includes('¥6.48'), `Expected gross profit ¥6.48 in totals: ${browserPhase1.totalsText}`);
    assert.ok(browserPhase1.totalsText.includes('毛利率 33.3%'), `Expected 33.3% margin in totals: ${browserPhase1.totalsText}`);

    const findApiRow = (data, id) => data.rows.find((r) => r.workspaceId === id);
    const findDomRow = (dom, name) => dom.rows.find((r) => r.workspaceName === name);

    // Assert A06-01: Confirmed zero cost -> "0" (row & pure-zero window aggregate) + Browser ¥0.00 / 100%
    assertKnownFinanceRow(
      findApiRow(p1, ws.zero),
      {
        paidRevenueMicros: '1000000',
        settledCredits: '100',
        engineCostMicros: '0',
        grossProfitMicros: '1000000',
        grossMarginPct: 100,
      },
      'A06-01 live row',
    );
    assert.equal(httpZeroSingle.json.data.totals.engineCostMicros, '0', 'A06-01 single workspace totals.engineCostMicros must be "0"');
    assert.equal(httpFixedZeroSub.json.data.totals.engineCostMicros, '0', 'A06-01 fixed pure-zero window totals.engineCostMicros must be "0"');
    assert.equal(httpFixedZeroSub.json.data.totals.grossProfitMicros, '400000');
    assertBrowserProfitRow(
      findDomRow(browserPhase1, 'Finance Zero Cost Co'),
      {
        settledCredits: '100',
        paidRevenueCny: '¥7.20',
        engineCostCny: '¥0.00',
        grossProfitCny: '¥7.20',
        grossMarginLabel: '100%',
      },
      'A06-01 browser row',
    );
    recordAssertion('A06-01', {
      workspaceId: ws.zero,
      apiEngineCostMicros: findApiRow(p1, ws.zero).engineCostMicros,
      fixedZeroWindowAggregateCost: httpFixedZeroSub.json.data.totals.engineCostMicros,
      browserCostCny: findDomRow(browserPhase1, 'Finance Zero Cost Co').engineCostCny,
      browserMargin: findDomRow(browserPhase1, 'Finance Zero Cost Co').grossMarginLabel,
    });

    // Assert A06-02: Positive gross profit (with priority bonus + paid credits) — Positive Control
    assertKnownFinanceRow(
      findApiRow(p1, ws.pos),
      {
        paidRevenueMicros: '1200000',
        settledCredits: '160',
        engineCostMicros: '300000',
        grossProfitMicros: '900000',
        grossMarginPct: 75,
      },
      'A06-02 positive margin row',
    );
    assertBrowserProfitRow(
      findDomRow(browserPhase1, 'Finance Positive Margin Co'),
      {
        settledCredits: '160',
        paidRevenueCny: '¥8.64',
        engineCostCny: '¥2.16',
        grossProfitCny: '¥6.48',
        grossMarginLabel: '75%',
      },
      'A06-02 browser row',
    );
    recordAssertion('A06-02', {
      workspaceId: ws.pos,
      paidRevenueMicros: '1200000',
      engineCostMicros: '300000',
      grossProfitMicros: '900000',
      grossMarginPct: 75,
      browserProfitCny: findDomRow(browserPhase1, 'Finance Positive Margin Co').grossProfitCny,
    });

    // Assert A06-03: Negative gross profit (paid revenue < engine cost)
    assertKnownFinanceRow(
      findApiRow(p1, ws.neg),
      {
        paidRevenueMicros: '500000',
        settledCredits: '50',
        engineCostMicros: '1250000',
        grossProfitMicros: '-750000',
        grossMarginPct: -150,
      },
      'A06-03 negative margin row',
    );
    assertBrowserProfitRow(
      findDomRow(browserPhase1, 'Finance Negative Margin Co'),
      {
        settledCredits: '50',
        paidRevenueCny: '¥3.60',
        engineCostCny: '¥9.00',
        grossProfitCny: '-¥5.40',
        grossMarginLabel: '-150%',
      },
      'A06-03 browser row',
    );
    recordAssertion('A06-03', {
      workspaceId: ws.neg,
      paidRevenueMicros: '500000',
      engineCostMicros: '1250000',
      grossProfitMicros: '-750000',
      grossMarginPct: -150,
      browserProfitCny: findDomRow(browserPhase1, 'Finance Negative Margin Co').grossProfitCny,
    });

    // Assert A06-04: Engine-only workspace with known cost -> revenue "0", negative profit, null margin ("—" in UI)
    assertKnownFinanceRow(
      findApiRow(p1, ws.engPos),
      {
        paidRevenueMicros: '0',
        settledCredits: '0',
        engineCostMicros: '250000',
        grossProfitMicros: '-250000',
        grossMarginPct: null,
      },
      'A06-04 engine-only known cost row',
    );
    assertBrowserProfitRow(
      findDomRow(browserPhase1, ws.engPos.slice(0, 8)),
      {
        settledCredits: '0',
        paidRevenueCny: '¥0.00',
        engineCostCny: '¥1.80',
        grossProfitCny: '-¥1.80',
        grossMarginLabel: '—',
      },
      'A06-04 browser row',
    );
    recordAssertion('A06-04', {
      workspaceId: ws.engPos,
      engineCostMicros: '250000',
      grossProfitMicros: '-250000',
      browserMarginLabel: findDomRow(browserPhase1, ws.engPos.slice(0, 8)).grossMarginLabel,
    });

    // Assert A06-05: Complete-window aggregate & fixed half-open [from, to) boundary exclusion
    assert.deepEqual(p1.totals, {
      settledCredits: '310',
      paidRevenueMicros: '2700000',
      engineCostMicros: '1800000',
      grossProfitMicros: '900000',
      grossMarginPct: 33.3,
    });
    const histData = httpFixedHist.json.data;
    assert.deepEqual(histData.window, { from: FIXED_HIST_FROM, to: FIXED_HIST_TO });
    assertKnownFinanceRow(
      findApiRow(histData, ws.histBoundary),
      {
        paidRevenueMicros: '1000000',
        settledCredits: '100',
        engineCostMicros: '250000',
        grossProfitMicros: '750000',
        grossMarginPct: 75,
      },
      'A06-05 fixed historical boundary row',
    );
    assert.deepEqual(histData.totals, {
      settledCredits: '140',
      paidRevenueMicros: '1400000',
      engineCostMicros: '250000',
      grossProfitMicros: '1150000',
      grossMarginPct: 82.1,
    });
    recordAssertion('A06-05', {
      liveTotals: p1.totals,
      fixedWindow: histData.window,
      fixedBoundaryRow: findApiRow(histData, ws.histBoundary),
      browserTotalsText: browserPhase1.totalsText,
    });

    const snapshotPhase1After = await captureCrossDbState(saasSuperUrl, engineSuperUrl);
    const conservationPhase1 = verifyReadOnlyConservation(
      snapshotPhase1Before,
      snapshotPhase1After,
      'Phase 1 complete-coverage reads',
    );

    // 7A. Isolated Engine-Only Incomplete Workspace (`ws.engNull`) BEFORE any wallet-unknown workspace exists!
    // Verifies A05-04 in isolation: when the ONLY workspace with unknown cost has 0 settled credits (engine-only),
    // both single-workspace query (`?workspaceId=ws.engNull`) AND full-window query + Browser taint row & aggregate to null/待核对.
    await createSaasAndEngineWorkspaces([
      { id: ws.engNull, name: 'Engine Only Incomplete Co', engineOnly: true },
    ]);
    const engOnlyEventIso = new Date(Date.now() - 45_000).toISOString();
    const engOnlyWindowTo = new Date(Date.now() + 60_000).toISOString();
    await queryAll(
      engineSuperUrl,
      `INSERT INTO public.usage_ledger (id, workspace_id, resource_type, quantity, cost_usd, ref_type, ref_id, created_at)
       VALUES
         (gen_random_uuid(), $1::uuid, 'llm', 400, 0.10, 'discovery_run', 'eng-null-1', $2::timestamptz),
         (gen_random_uuid(), $1::uuid, 'search', 1, NULL, 'discovery_run', 'eng-null-2', $2::timestamptz)`,
      [ws.engNull, engOnlyEventIso],
    );

    const snapshotEngOnlyBefore = await captureCrossDbState(saasSuperUrl, engineSuperUrl);

    const httpEngOnlySingle = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${encodeURIComponent(liveWindowFrom)}&to=${encodeURIComponent(engOnlyWindowTo)}&workspaceId=${ws.engNull}`,
      { cookie: opsCookie },
    );
    assert.equal(httpEngOnlySingle.status, 200);
    assert.equal(httpEngOnlySingle.json.data.engineCostStatus, 'ok');
    assert.equal(httpEngOnlySingle.json.data.rows.length, 1, 'A05-04 single engine-only query must return 1 row');
    assertUnknownFinanceRow(
      httpEngOnlySingle.json.data.rows[0],
      { paidRevenueMicros: '0', settledCredits: '0' },
      'A05-04 isolated single engine-only row',
    );
    assert.deepEqual(
      httpEngOnlySingle.json.data.totals,
      {
        settledCredits: '0',
        paidRevenueMicros: '0',
        engineCostMicros: null,
        grossProfitMicros: null,
        grossMarginPct: null,
      },
      'A05-04 isolated single engine-only totals must be null (not "0")',
    );

    const httpEngOnlyFull = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${encodeURIComponent(liveWindowFrom)}&to=${encodeURIComponent(engOnlyWindowTo)}`,
      { cookie: opsCookie },
    );
    assert.equal(httpEngOnlyFull.status, 200);
    const pEngOnly = httpEngOnlyFull.json.data;
    assert.equal(pEngOnly.engineCostStatus, 'ok');
    assert.equal(pEngOnly.rows.length, 5, 'Expected 4 known Phase 1 workspaces + 1 engine-only incomplete workspace');
    assertUnknownFinanceRow(
      findApiRow(pEngOnly, ws.engNull),
      { paidRevenueMicros: '0', settledCredits: '0' },
      'A05-04 isolated full-window engine-only row',
    );
    assertKnownFinanceRow(
      findApiRow(pEngOnly, ws.pos),
      {
        paidRevenueMicros: '1200000',
        settledCredits: '160',
        engineCostMicros: '300000',
        grossProfitMicros: '900000',
        grossMarginPct: 75,
      },
      'A05-04 isolated full-window positive control preserved',
    );
    assert.deepEqual(
      pEngOnly.totals,
      {
        settledCredits: '310',
        paidRevenueMicros: '2700000',
        engineCostMicros: null,
        grossProfitMicros: null,
        grossMarginPct: null,
      },
      'A05-04 sole engine-only incomplete workspace must independently taint aggregate cost and profit to null',
    );

    const browserEngOnly = await inspectOpsWalletInBrowser(
      browser,
      activeServer.origin,
      opsEmail,
      pw.opsUserPassword,
    );
    assert.equal(browserEngOnly.statusBanner, null);
    assert.ok(browserEngOnly.totalsText.includes('¥19.44'), `Expected paid revenue ¥19.44 in isolated A05-04 totals: ${browserEngOnly.totalsText}`);
    assert.match(browserEngOnly.totalsText, /引擎底层成本：\s*待核对/);
    assert.match(browserEngOnly.totalsText, /毛利：\s*待核对/);
    assert.ok(browserEngOnly.totalsText.includes('毛利率 待核对'));
    assertBrowserProfitRow(
      findDomRow(browserEngOnly, ws.engNull.slice(0, 8)),
      {
        settledCredits: '0',
        paidRevenueCny: '¥0.00',
        engineCostCny: '待核对',
        grossProfitCny: '待核对',
        grossMarginLabel: '待核对',
      },
      'A05-04 isolated engine-only browser row',
    );

    const snapshotEngOnlyAfter = await captureCrossDbState(saasSuperUrl, engineSuperUrl);
    const conservationEngOnly = verifyReadOnlyConservation(
      snapshotEngOnlyBefore,
      snapshotEngOnlyAfter,
      'Phase 2A isolated engine-only unknown reads',
    );

    // 7B. Seed remaining Wallet-Unknown Fixtures (A05-01..A05-03) while keeping Phase 1 Known Controls intact
    await createSaasAndEngineWorkspaces([
      { id: ws.noMatch, name: 'Finance Missing Usage Co' },
      { id: ws.nullRow, name: 'Finance Null Cost Co' },
      { id: ws.mixedNull, name: 'Finance Mixed Null Co' },
    ]);

    await settleWorkspaceRevenue({
      workspaceId: ws.noMatch,
      topUpCredits: 100,
      holdCredits: 100,
      billableUnits: 8,
      tag: 'no-match',
    });
    await settleWorkspaceRevenue({
      workspaceId: ws.nullRow,
      topUpCredits: 100,
      holdCredits: 100,
      billableUnits: 6,
      tag: 'null-row',
    });
    await settleWorkspaceRevenue({
      workspaceId: ws.mixedNull,
      topUpCredits: 120,
      holdCredits: 100,
      billableUnits: 9,
      tag: 'mixed-null',
    });

    const phase2EventIso = new Date(Date.now() - 20_000).toISOString();
    const phase2WindowTo = new Date(Date.now() + 60_000).toISOString();

    await queryAll(
      engineSuperUrl,
      `INSERT INTO public.usage_ledger (id, workspace_id, resource_type, quantity, cost_usd, ref_type, ref_id, created_at)
       VALUES
         (gen_random_uuid(), $1::uuid, 'llm', 500, NULL, 'discovery_run', 'null-only-1', $3::timestamptz),
         (gen_random_uuid(), $2::uuid, 'llm', 900, 0.18, 'discovery_run', 'mixed-valid-1', $3::timestamptz),
         (gen_random_uuid(), $2::uuid, 'search', 3, NULL, 'discovery_run', 'mixed-null-2', $3::timestamptz)`,
      [ws.nullRow, ws.mixedNull, phase2EventIso],
    );

    await seedPrisma.onModuleDestroy().catch(() => undefined);

    // Take Snapshot #2 BEFORE all Phase 2 & Phase 3 SQL + HTTP + Browser reads across all 4 roles
    const snapshotPhase2Before = await captureCrossDbState(saasSuperUrl, engineSuperUrl);

    // Direct SQL check for mixed NULL aggregation semantics
    const sqlEnginePhase2 = await queryAll(
      engineCostReaderUrl,
      `SELECT workspace_id::text AS workspace_id,
              CASE WHEN COUNT(cost_usd) = COUNT(*) THEN SUM(cost_usd) END AS cost_usd
         FROM public.usage_ledger
        WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
        GROUP BY workspace_id`,
      [liveWindowFrom, phase2WindowTo],
    );
    const sqlByWs = new Map(sqlEnginePhase2.map((r) => [r.workspace_id, r.cost_usd]));
    assert.equal(sqlByWs.has(ws.noMatch), false, 'WS_NO_MATCH must have 0 usage_ledger rows');
    assert.equal(sqlByWs.get(ws.nullRow), null, 'WS_NULL_ROW SQL aggregate must be NULL');
    assert.equal(sqlByWs.get(ws.mixedNull), null, 'WS_MIXED_NULL SQL aggregate must be NULL when 1 of 2 rows is NULL');
    assert.equal(sqlByWs.get(ws.engNull), null, 'WS_ENG_NULL SQL aggregate must be NULL');

    const httpPhase2 = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${encodeURIComponent(liveWindowFrom)}&to=${encodeURIComponent(phase2WindowTo)}`,
      { cookie: opsCookie },
    );
    assert.equal(httpPhase2.status, 200);
    const p2 = httpPhase2.json.data;
    assert.equal(p2.engineCostStatus, 'ok');

    // Single-workspace HTTP checks for A05-01, A05-02, A05-03
    for (const [wsId, expectedRev, expectedCredits] of [
      [ws.noMatch, '800000', '80'],
      [ws.nullRow, '600000', '60'],
      [ws.mixedNull, '900000', '90'],
    ]) {
      const singleRes = await requestHttpsJson(
        activeServer.origin,
        tls.ca,
        'GET',
        `/api/ops/wallet/profit-reconciliation?from=${encodeURIComponent(liveWindowFrom)}&to=${encodeURIComponent(phase2WindowTo)}&workspaceId=${wsId}`,
        { cookie: opsCookie },
      );
      assert.equal(singleRes.status, 200);
      assert.deepEqual(singleRes.json.data.totals, {
        settledCredits: expectedCredits,
        paidRevenueMicros: expectedRev,
        engineCostMicros: null,
        grossProfitMicros: null,
        grossMarginPct: null,
      });
    }

    // Real Chromium Browser Read #2 (Mixed Known Controls + Unknown Pending Rows & Aggregate)
    const browserPhase2 = await inspectOpsWalletInBrowser(
      browser,
      activeServer.origin,
      opsEmail,
      pw.opsUserPassword,
    );
    assert.equal(browserPhase2.statusBanner, null);
    assert.ok(browserPhase2.totalsText.includes('¥36.00'), `Expected paid revenue ¥36.00 in Phase 2 totals: ${browserPhase2.totalsText}`);
    assert.match(browserPhase2.totalsText, /引擎底层成本：\s*待核对/);
    assert.match(browserPhase2.totalsText, /毛利：\s*待核对/);
    assert.ok(browserPhase2.totalsText.includes('毛利率 待核对'));

    // Assert A05-01: No matching usage_ledger row
    assertUnknownFinanceRow(
      findApiRow(p2, ws.noMatch),
      { paidRevenueMicros: '800000', settledCredits: '80' },
      'A05-01 missing row',
    );
    assertBrowserProfitRow(
      findDomRow(browserPhase2, 'Finance Missing Usage Co'),
      {
        settledCredits: '80',
        paidRevenueCny: '¥5.76',
        engineCostCny: '待核对',
        grossProfitCny: '待核对',
        grossMarginLabel: '待核对',
      },
      'A05-01 browser row',
    );
    recordAssertion('A05-01', {
      workspaceId: ws.noMatch,
      paidRevenueMicros: '800000',
      apiRow: findApiRow(p2, ws.noMatch),
      browserRow: findDomRow(browserPhase2, 'Finance Missing Usage Co'),
    });

    // Assert A05-02: Single NULL cost_usd row
    assertUnknownFinanceRow(
      findApiRow(p2, ws.nullRow),
      { paidRevenueMicros: '600000', settledCredits: '60' },
      'A05-02 null row',
    );
    assertBrowserProfitRow(
      findDomRow(browserPhase2, 'Finance Null Cost Co'),
      {
        settledCredits: '60',
        paidRevenueCny: '¥4.32',
        engineCostCny: '待核对',
        grossProfitCny: '待核对',
        grossMarginLabel: '待核对',
      },
      'A05-02 browser row',
    );
    recordAssertion('A05-02', {
      workspaceId: ws.nullRow,
      paidRevenueMicros: '600000',
      apiRow: findApiRow(p2, ws.nullRow),
      browserRow: findDomRow(browserPhase2, 'Finance Null Cost Co'),
    });

    // Assert A05-03: Mixed 1 valid ($0.18) + 1 NULL row in same workspace
    assertUnknownFinanceRow(
      findApiRow(p2, ws.mixedNull),
      { paidRevenueMicros: '900000', settledCredits: '90' },
      'A05-03 mixed valid + null row',
    );
    assertBrowserProfitRow(
      findDomRow(browserPhase2, 'Finance Mixed Null Co'),
      {
        settledCredits: '90',
        paidRevenueCny: '¥6.48',
        engineCostCny: '待核对',
        grossProfitCny: '待核对',
        grossMarginLabel: '待核对',
      },
      'A05-03 browser row',
    );
    recordAssertion('A05-03', {
      workspaceId: ws.mixedNull,
      paidRevenueMicros: '900000',
      apiRow: findApiRow(p2, ws.mixedNull),
      browserRow: findDomRow(browserPhase2, 'Finance Mixed Null Co'),
    });

    // Assert A05-04: Engine-only incomplete cost taints aggregate to null/待核对 while Known Controls stay intact
    assertUnknownFinanceRow(
      findApiRow(p2, ws.engNull),
      { paidRevenueMicros: '0', settledCredits: '0' },
      'A05-04 engine-only incomplete row',
    );
    assertBrowserProfitRow(
      findDomRow(browserPhase2, ws.engNull.slice(0, 8)),
      {
        settledCredits: '0',
        paidRevenueCny: '¥0.00',
        engineCostCny: '待核对',
        grossProfitCny: '待核对',
        grossMarginLabel: '待核对',
      },
      'A05-04 engine-only browser row',
    );
    // Known control workspaces remain exact in the very same response & DOM!
    assertKnownFinanceRow(
      findApiRow(p2, ws.pos),
      {
        paidRevenueMicros: '1200000',
        settledCredits: '160',
        engineCostMicros: '300000',
        grossProfitMicros: '900000',
        grossMarginPct: 75,
      },
      'A05-04 known positive control preserved',
    );
    assertKnownFinanceRow(
      findApiRow(p2, ws.zero),
      {
        paidRevenueMicros: '1000000',
        settledCredits: '100',
        engineCostMicros: '0',
        grossProfitMicros: '1000000',
        grossMarginPct: 100,
      },
      'A05-04 known zero control preserved',
    );
    assertBrowserProfitRow(
      findDomRow(browserPhase2, 'Finance Positive Margin Co'),
      {
        settledCredits: '160',
        paidRevenueCny: '¥8.64',
        engineCostCny: '¥2.16',
        grossProfitCny: '¥6.48',
        grossMarginLabel: '75%',
      },
      'A05-04 known positive control browser row preserved',
    );
    assert.deepEqual(p2.totals, {
      settledCredits: '540',
      paidRevenueMicros: '5000000',
      engineCostMicros: null,
      grossProfitMicros: null,
      grossMarginPct: null,
    });
    recordAssertion('A05-04', {
      isolatedEngineOnlySingleTotals: httpEngOnlySingle.json.data.totals,
      isolatedEngineOnlyFullTotals: pEngOnly.totals,
      isolatedEngineOnlyBrowserTotals: browserEngOnly.totalsText,
      taintedTotals: p2.totals,
      browserTotalsText: browserPhase2.totalsText,
      preservedControlPos: findApiRow(p2, ws.pos),
      preservedControlZero: findApiRow(p2, ws.zero),
    });

    await activeServer.stop();
    activeServer = null;

    const expectedPhase2WalletWorkspaces = [
      { id: ws.pos, name: 'Finance Positive Margin Co', settledCredits: '160', paidRevenueMicros: '1200000', paidRevenueCny: '¥8.64' },
      { id: ws.zero, name: 'Finance Zero Cost Co', settledCredits: '100', paidRevenueMicros: '1000000', paidRevenueCny: '¥7.20' },
      { id: ws.mixedNull, name: 'Finance Mixed Null Co', settledCredits: '90', paidRevenueMicros: '900000', paidRevenueCny: '¥6.48' },
      { id: ws.noMatch, name: 'Finance Missing Usage Co', settledCredits: '80', paidRevenueMicros: '800000', paidRevenueCny: '¥5.76' },
      { id: ws.nullRow, name: 'Finance Null Cost Co', settledCredits: '60', paidRevenueMicros: '600000', paidRevenueCny: '¥4.32' },
      { id: ws.neg, name: 'Finance Negative Margin Co', settledCredits: '50', paidRevenueMicros: '500000', paidRevenueCny: '¥3.60' },
    ];

    // 8. Phase 3A (A05-05): Controlled Permission Denial (`ci_ops_denied_reader` -> PG 42501)
    const deniedPgErr = await expectPgErrorCode(
      engineDeniedReaderUrl,
      `SELECT workspace_id FROM public.usage_ledger LIMIT 1`,
      '42501',
      'ci_ops_denied_reader SQL check',
    );
    activeServer = await startSaasInstance({
      saasAppUrl,
      opsAppDatabaseUrl: engineDeniedReaderUrl,
      spaDir: spaMountDir,
      tls,
      sessionSecret: pw.sessionSecret,
      opsSessionSecret: pw.opsSessionSecret,
      engineJwtPrivateKey,
    });
    const opsLoginDenied = await requestHttpsJson(activeServer.origin, tls.ca, 'POST', '/api/ops/auth/login', {
      body: { email: opsEmail, password: pw.opsUserPassword },
    });
    const opsCookieDenied = (opsLoginDenied.setCookie.find((c) => c.startsWith('saas_ops_session=')) ?? '').split(';')[0];

    const httpDenied = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${encodeURIComponent(liveWindowFrom)}&to=${encodeURIComponent(phase2WindowTo)}`,
      { cookie: opsCookieDenied },
    );
    assert.equal(httpDenied.status, 200);
    const deniedData = httpDenied.json.data;
    assert.equal(deniedData.engineCostStatus, 'unavailable');
    assert.match(String(deniedData.engineCostReason ?? ''), /usage_ledger 不可用.*permission denied/i);
    assert.deepEqual(deniedData.totals, {
      settledCredits: '540',
      paidRevenueMicros: '5000000',
      engineCostMicros: null,
      grossProfitMicros: null,
      grossMarginPct: null,
    });

    const browserDenied = await inspectOpsWalletInBrowser(
      browser,
      activeServer.origin,
      opsEmail,
      pw.opsUserPassword,
    );
    assert.match(String(browserDenied.statusBanner ?? ''), /底层成本状态：unavailable/);
    assert.ok(browserDenied.totalsText.includes('¥36.00'));
    assert.match(browserDenied.totalsText, /引擎底层成本：\s*待核对/);
    assert.match(browserDenied.totalsText, /毛利：\s*待核对/);
    assert.ok(browserDenied.totalsText.includes('毛利率 待核对'));
    assertAllWalletWorkspacesUnknown({
      apiRows: deniedData.rows,
      domRows: browserDenied.rows,
      expectedWorkspaces: expectedPhase2WalletWorkspaces,
      context: 'A05-05 permission-denied',
    });
    recordAssertion('A05-05', {
      pgErrorCode: deniedPgErr.code,
      engineCostStatus: deniedData.engineCostStatus,
      engineCostReason: deniedData.engineCostReason,
      verifiedRowCount: deniedData.rows.length,
      totals: deniedData.totals,
      browserStatusBanner: browserDenied.statusBanner,
    });

    await activeServer.stop();
    activeServer = null;

    // 9. Phase 3B (A05-06): Missing Relation (`42P01`) + Backend As-Migrated `app_user` (`NOBYPASSRLS`) RLS Zero-Row Check
    const missingRelErr = await expectPgErrorCode(
      engineMissingRelUrl,
      `SELECT workspace_id FROM public.usage_ledger LIMIT 1`,
      '42P01',
      'ci_ops_missing_rel_reader SQL check',
    );
    activeServer = await startSaasInstance({
      saasAppUrl,
      opsAppDatabaseUrl: engineMissingRelUrl,
      spaDir: spaMountDir,
      tls,
      sessionSecret: pw.sessionSecret,
      opsSessionSecret: pw.opsSessionSecret,
      engineJwtPrivateKey,
    });
    const opsLoginMissing = await requestHttpsJson(activeServer.origin, tls.ca, 'POST', '/api/ops/auth/login', {
      body: { email: opsEmail, password: pw.opsUserPassword },
    });
    const opsCookieMissing = (opsLoginMissing.setCookie.find((c) => c.startsWith('saas_ops_session=')) ?? '').split(';')[0];
    const httpMissingRel = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${encodeURIComponent(liveWindowFrom)}&to=${encodeURIComponent(phase2WindowTo)}`,
      { cookie: opsCookieMissing },
    );
    assert.equal(httpMissingRel.status, 200);
    const missingRelData = httpMissingRel.json.data;
    assert.equal(missingRelData.engineCostStatus, 'unavailable');
    assert.match(String(missingRelData.engineCostReason ?? ''), /usage_ledger 不可用.*does not exist/i);
    assert.deepEqual(missingRelData.totals, {
      settledCredits: '540',
      paidRevenueMicros: '5000000',
      engineCostMicros: null,
      grossProfitMicros: null,
      grossMarginPct: null,
    });
    const browserMissingRel = await inspectOpsWalletInBrowser(
      browser,
      activeServer.origin,
      opsEmail,
      pw.opsUserPassword,
    );
    assert.match(String(browserMissingRel.statusBanner ?? ''), /底层成本状态：unavailable/);
    assert.ok(browserMissingRel.totalsText.includes('¥36.00'));
    assert.match(browserMissingRel.totalsText, /引擎底层成本：\s*待核对/);
    assert.match(browserMissingRel.totalsText, /毛利：\s*待核对/);
    assert.ok(browserMissingRel.totalsText.includes('毛利率 待核对'));
    assertAllWalletWorkspacesUnknown({
      apiRows: missingRelData.rows,
      domRows: browserMissingRel.rows,
      expectedWorkspaces: expectedPhase2WalletWorkspaces,
      context: 'A05-06 missing-relation',
    });

    await activeServer.stop();
    activeServer = null;

    // Also verify Backend's as-migrated `app_user` (NOSUPERUSER NOBYPASSRLS under FORCE RLS) fail-closes to null (not false "0")
    const appUserDirectRows = await queryAll(
      engineAppUserUrl,
      `SELECT workspace_id::text FROM public.usage_ledger WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz`,
      [liveWindowFrom, phase2WindowTo],
    );
    assert.equal(appUserDirectRows.length, 0, 'Backend app_user without app.current_workspace_id must see 0 usage_ledger rows under FORCE RLS');

    activeServer = await startSaasInstance({
      saasAppUrl,
      opsAppDatabaseUrl: engineAppUserUrl,
      spaDir: spaMountDir,
      tls,
      sessionSecret: pw.sessionSecret,
      opsSessionSecret: pw.opsSessionSecret,
      engineJwtPrivateKey,
    });
    const opsLoginAppUser = await requestHttpsJson(activeServer.origin, tls.ca, 'POST', '/api/ops/auth/login', {
      body: { email: opsEmail, password: pw.opsUserPassword },
    });
    const opsCookieAppUser = (opsLoginAppUser.setCookie.find((c) => c.startsWith('saas_ops_session=')) ?? '').split(';')[0];
    const httpAppUser = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${encodeURIComponent(liveWindowFrom)}&to=${encodeURIComponent(phase2WindowTo)}`,
      { cookie: opsCookieAppUser },
    );
    assert.equal(httpAppUser.status, 200);
    assert.equal(httpAppUser.json.data.engineCostStatus, 'ok');
    assert.deepEqual(httpAppUser.json.data.totals, {
      settledCredits: '540',
      paidRevenueMicros: '5000000',
      engineCostMicros: null,
      grossProfitMicros: null,
      grossMarginPct: null,
    });
    // Even with ?workspaceId=ws.zero, opsDb.db.query does not set app.current_workspace_id, so app_user sees 0 rows -> null (never false "0"!)
    const httpAppUserSingleZero = await requestHttpsJson(
      activeServer.origin,
      tls.ca,
      'GET',
      `/api/ops/wallet/profit-reconciliation?from=${encodeURIComponent(liveWindowFrom)}&to=${encodeURIComponent(phase2WindowTo)}&workspaceId=${ws.zero}`,
      { cookie: opsCookieAppUser },
    );
    assert.equal(httpAppUserSingleZero.status, 200);
    assert.equal(httpAppUserSingleZero.json.data.totals.engineCostMicros, null);
    assertUnknownFinanceRow(
      httpAppUserSingleZero.json.data.rows[0],
      { paidRevenueMicros: '1000000', settledCredits: '100' },
      'A05-06 app_user single zero workspace row',
    );
    const browserAppUser = await inspectOpsWalletInBrowser(
      browser,
      activeServer.origin,
      opsEmail,
      pw.opsUserPassword,
    );
    assert.equal(browserAppUser.statusBanner, null);
    assert.ok(browserAppUser.totalsText.includes('¥36.00'));
    assert.match(browserAppUser.totalsText, /引擎底层成本：\s*待核对/);
    assertAllWalletWorkspacesUnknown({
      apiRows: httpAppUser.json.data.rows,
      domRows: browserAppUser.rows,
      expectedWorkspaces: expectedPhase2WalletWorkspaces,
      context: 'A05-06 app_user-rls',
    });

    await activeServer.stop();
    activeServer = null;

    recordAssertion('A05-06', {
      missingRelationPgCode: missingRelErr.code,
      missingRelationStatus: missingRelData.engineCostStatus,
      missingRelationVerifiedRows: missingRelData.rows.length,
      missingRelationBrowserRows: browserMissingRel.rows.length,
      missingRelationBanner: browserMissingRel.statusBanner,
      appUserRlsVisibleRowsWithoutGuc: appUserDirectRows.length,
      appUserVerifiedRows: httpAppUser.json.data.rows.length,
      appUserFailClosedAggregateCost: httpAppUser.json.data.totals.engineCostMicros,
      appUserSingleWorkspaceZeroCostUnderRls: httpAppUserSingleZero.json.data.totals.engineCostMicros,
    });

    // 10. Final Read-Only Conservation Verification (A06-06) across ALL Phase 2 & Phase 3 multi-role HTTP + Browser reads
    const snapshotPhase2After = await captureCrossDbState(saasSuperUrl, engineSuperUrl);
    const conservationPhase2 = verifyReadOnlyConservation(
      snapshotPhase2Before,
      snapshotPhase2After,
      'Phase 2+3 multi-role HTTP and Browser reads',
    );
    // Completion events in Backend DB never changed across the entire test run (Phase 1 -> Phase 3)!
    assert.equal(
      conservationPhase2.completionEventsSha256,
      conservationPhase1.completionEventsSha256,
      'Backend DiscoveryRunCompleted outbox_event SHA-256 must be invariant across entire run',
    );

    recordAssertion('A06-06', {
      phase1ReadConservation: conservationPhase1,
      isolatedEngineOnlyReadConservation: conservationEngOnly,
      phase2And3ReadConservation: conservationPhase2,
    });

    // 11. Verify all 12 expected assertions passed with non-empty evidence & write desensitized receipt
    const orderedAssertions = verifyExpectedAssertions(assertionResults, FINANCE_ASSERTION_IDS);
    const receipt = {
      schemaVersion: 'finance-crossdb-receipt/v1',
      outcome: 'success',
      durationMs: Date.now() - startedAtMs,
      pgImage: PG_IMAGE,
      migrationsApplied: {
        saas: saasMigrationCountRow.n,
        backend: engineMigrationCountRow.n,
      },
      rolesVerified: [
        'gain_saas_app',
        'ci_ops_cost_reader',
        'ci_ops_denied_reader',
        'ci_ops_missing_rel_reader',
        'app_user',
      ],
      assertionCount: orderedAssertions.length,
      assertionIds: orderedAssertions.map((a) => a.id),
      conservation: conservationPhase2,
    };

    writeFileSync(path.join(EVIDENCE_DIR, 'assertions.json'), JSON.stringify(orderedAssertions, null, 2) + '\n');
    writeFileSync(path.join(EVIDENCE_DIR, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    console.log(`[FINANCE-CROSSDB] SUCCESS: ${orderedAssertions.length}/12 assertions passed in ${receipt.durationMs}ms`);
  } finally {
    if (activeServer) await activeServer.stop().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
    await awaitPgContainerGone().catch(() => undefined);
    rmSync(tempSecretsDir, { recursive: true, force: true });
    process.off('exit', removePgContainer);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

main().catch((err) => {
  console.error('[FINANCE-CROSSDB] FAILED:', redactSensitiveText(err?.stack || err, activeSecrets));
  try {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    writeFileSync(
      path.join(EVIDENCE_DIR, 'receipt.json'),
      JSON.stringify(buildFailureReceipt(err, { secrets: activeSecrets }), null, 2) + '\n',
    );
  } catch {
    // ignore secondary write error
  }
  process.exitCode = 1;
});
