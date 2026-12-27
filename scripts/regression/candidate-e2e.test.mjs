// Run against the two build outputs, with a real cookie session, real application
// database role, and no preview server, worker, upstream API or browser stubs.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { fingerprint } from '../candidate-check.mjs';
import { api, createEmployeeFixture } from './employee-postgres-fixture.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const server = join(root, 'apps/server/dist/main.js');
const web = join(root, 'apps/web/dist');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = ref => execFileSync('git', ['rev-parse', '--verify', ref], {
  cwd: root, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
}).trim();
const projects = '/api/employees/projects';
const secret = () => randomBytes(32).toString('hex');

function snapshot() {
  return {
    head: git('HEAD'), tree: git('HEAD^{tree}'),
    serverSha256: sha256(readFileSync(server)),
    webSha256: sha256(readFileSync(join(web, 'index.html'))),
  };
}

async function seed(db, app) {
  const { IdempotencyService } = api('./dist/shared/idempotency.service.js');
  const { ws, wang, li } = await db.company({ hashes: new IdempotencyService(app) });
  const password = secret();
  const hash = await api('argon2').hash(password);
  const projectId = randomUUID();
  const title = 'Pump order ' + randomUUID();
  await db.scoped(ws, async () => {
    await db.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash, wang.userId]);
    await db.query(`INSERT INTO employee_project_access(workspace_id,membership_id,position,scope)
      VALUES ($1,$2,'sales','self')`, [ws, wang.membershipId]);
  });
  await app.withWorkspace(ws, async tx => {
    const { onboardingCompanyId: sellerCompanyId } = await tx.workspace.findUniqueOrThrow({ where: { id: ws } });
    const scope = { workspaceId: ws, sellerCompanyId };
    await tx.purchaseMode.create({ data: { ...scope, mode: 'active' } });
    await tx.purchaseProject.create({ data: { ...scope, id: projectId, title, ownerMembershipId: wang.membershipId } });
    await tx.purchaseProject.create({ data: { ...scope, title: 'Colleague order', ownerMembershipId: li.membershipId } });
  });
  return { ws, projectId, title, password, email: wang.userId + '@example.invalid', userId: wang.userId };
}

async function withServer(home, appUrl, engineOrigin, signal, visit) {
  // The built load-env searches upwards. Stop it in our empty, private cwd.
  writeFileSync(join(home, '.env'), '', { flag: 'wx' });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const child = fork(server, [], {
    cwd: home, silent: true,
    execArgv: ['--import', new URL('./candidate-server-fixture.mjs', import.meta.url).href],
    env: {
      HOME: home, TMPDIR: home, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
      SPA_DIST_DIR: web, DATABASE_URL: appUrl, APP_DATABASE_URL: appUrl,
      SESSION_SECRET: secret(), ENGINE_JWT_KEY_ID: randomUUID(),
      ENGINE_JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      ENGINE_JWT_ISSUER: engineOrigin ?? 'candidate', ENGINE_JWT_AUDIENCE: 'global-backend',
      ENGINE_ORIGIN: engineOrigin ?? 'http://127.0.0.1:0', TEMPORAL_ADDRESS: '127.0.0.1:0',
      ...(engineOrigin && { CANDIDATE_ENGINE_PORT: new URL(engineOrigin).port }),
    },
  });
  const closed = once(child, 'close');
  const disconnected = new AbortController();
  child.once('disconnect', () => disconnected.abort(new Error('Candidate disconnected')));
  const online = AbortSignal.any([signal, disconnected.signal]);
  const forceStop = () => child.kill('SIGKILL');
  process.once('exit', forceStop);
  let diagnostics = '';
  child.stdout.resume();
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-2500); });
  try {
    const address = await Promise.race([
      once(child, 'message', { signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]) })
        .then(([value]) => value),
      closed.then(() => { throw new Error('Candidate failed to listen. ' + diagnostics); }),
    ]);
    assert.equal(address.address, '127.0.0.1');
    assert.ok(Number.isInteger(address.port) && address.port > 0);
    online.throwIfAborted();
    const result = await visit('http://127.0.0.1:' + address.port, online);
    online.throwIfAborted();
    assert.ok(child.connected, 'Candidate stopped during the browser journey');
    return result;
  } finally {
    const requested = child.kill('SIGTERM');
    const timeout = setTimeout(forceStop, 8_000);
    try {
      const [code, exitSignal] = await closed;
      if (requested) assert.ok(exitSignal === 'SIGTERM' || code === 0, 'Candidate did not shut down cleanly');
    } finally {
      clearTimeout(timeout);
      process.off('exit', forceStop);
    }
  }
}

async function denied(page) {
  const reply = await page.evaluate(async path => {
    const response = await fetch(path, { redirect: 'error', cache: 'no-store' });
    return { status: response.status, code: (await response.json()).error?.code };
  }, projects);
  assert.deepEqual(reply, { status: 401, code: 'AUTH_REQUIRED' });
}

async function localPage(browser, origin, deniedUrl, deniedStatus) {
  const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block' });
  const errors = [];
  context.on('weberror', event => errors.push(event.error().message));
  context.on('console', message => {
    if (message.type() !== 'error') return;
    // Chromium reports each deliberately denied fetch as a resource error.
    if (message.location().url === origin + deniedUrl &&
        message.text().startsWith('Failed to load resource: the server responded with a status of ' + deniedStatus)) return;
    errors.push(message.text());
  });
  context.on('requestfailed', request => {
    if (request.resourceType() === 'script') errors.push('Script load failed: ' + new URL(request.url()).pathname);
  });
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    errors.push('Unexpected cross-origin request');
    return route.abort('blockedbyclient');
  });
  await context.routeWebSocket('**/*', socket => {
    errors.push('Unexpected WebSocket');
    return socket.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return { page, context, errors };
}

async function journey(browser, origin, expected, app, webSha256) {
  const { page, context, errors } = await localPage(browser, origin, projects, 401);
  const passed = [];
  const response = (path, method) => page.waitForResponse(r =>
    new URL(r.url()).pathname === path && r.request().method() === method);
  const login = page.locator('form:has(input[type=email])');
  const project = page.locator('#employee-projects article').filter({ hasText: expected.title });
  async function list(result) {
    assert.equal(result.status(), 200, 'Project read failed');
    const { data } = await result.json();
    assert.equal(data.scope, 'self');
    assert.equal(data.total, 1);
    assert.deepEqual(data.items.map(row => row.id), [expected.projectId]);
    assert.equal(data.items[0].canEdit, true);
    await project.waitFor();
    assert.equal(await page.locator('#employee-projects article').count(), 1);
    return data.items[0];
  }

  const index = await page.goto(origin + '/');
  assert.equal(index.status(), 200);
  assert.equal(index.url(), origin + '/');
  assert.match(index.headers()['content-type'], /^text\/html/);
  const servedIndexSha256 = sha256(await index.body());
  assert.equal(servedIndexSha256, webSha256);
  await login.waitFor();
  passed.push('served-spa');

  await denied(page);
  passed.push('anonymous-denied');

  await login.locator('input[type=email]').fill(expected.email);
  await login.locator('input[type=password]').fill(expected.password);
  const [auth, firstRead] = await Promise.all([
    response('/api/auth/login', 'POST'), response(projects, 'GET'), login.locator('[type=submit]').click(),
  ]);
  assert.equal(auth.status(), 200);
  const { data: identity } = await auth.json();
  assert.equal(identity.user.id, expected.userId);
  assert.equal(identity.workspace.id, expected.ws);
  assert.equal(identity.workspace.role, 'member');
  const first = await list(firstRead);
  assert.equal(await page.locator('#company-email').innerText(), expected.email);
  assert.equal(new URL(page.url()).pathname, '/company/welcome');
  assert.equal(await page.locator('#company-employees').count(), 0);
  passed.push('employee-login');

  const nextStep = 'Confirm quantity ' + randomUUID();
  await project.getByRole('button').click();
  await project.getByRole('textbox').fill('Invalid\nstep');
  await project.getByRole('alert').waitFor();
  assert.ok(await project.locator('[type=submit]').isDisabled());
  await project.getByRole('textbox').fill(nextStep);
  const [write] = await Promise.all([
    response(projects, 'POST'), project.locator('[type=submit]').click(),
  ]);
  assert.equal(write.status(), 200);
  const { data: receipt } = await write.json();
  assert.equal(receipt.projectId, expected.projectId);
  assert.equal(receipt.version, first.version + 1);
  await page.locator('#employee-projects [role=status]').waitFor();
  await project.getByText(nextStep, { exact: false }).waitFor();
  passed.push('project-update');

  const [afterReload] = await Promise.all([response(projects, 'GET'), page.reload()]);
  const persisted = await list(afterReload);
  assert.equal(persisted.nextStep, nextStep);
  assert.equal(persisted.version, receipt.version);
  await project.getByText(nextStep, { exact: false }).waitFor();
  const stored = await app.withWorkspace(expected.ws, tx => tx.purchaseProject.findFirstOrThrow({
    where: { id: expected.projectId }, select: { nextStep: true, version: true },
  }));
  assert.deepEqual(stored, { nextStep, version: receipt.version });
  passed.push('project-reload');

  const [logout] = await Promise.all([
    response('/api/auth/logout', 'POST'), page.locator('#company-logout').click(),
  ]);
  assert.equal(logout.status(), 200);
  await login.waitFor();
  await denied(page);
  passed.push('logout-denied');

  await context.close();
  assert.deepEqual(errors, []);
  passed.push('no-page-errors');
  return { servedIndexSha256, passed, browser: browser.version() };
}

async function withCandidate(signal, visit, engineOrigin) {
  signal.throwIfAborted();
  const home = mkdtempSync(join(tmpdir(), 'candidate-e2e-'));
  const removeHome = () => rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  process.once('exit', removeHome);
  let db;
  try {
    db = createEmployeeFixture({ autoCleanup: false });
    const { app, appUrl } = await db.prepareDatabase();
    signal.throwIfAborted();
    return await withServer(home, appUrl, engineOrigin, signal, (origin, online) =>
      visit({ db, app, origin, home, online }));
  } finally {
    try { await db?.close(); } finally {
      removeHome();
      process.off('exit', removeHome);
    }
  }
}

async function runCandidate(signal, prepare, engineOrigin) {
  return withCandidate(signal, async ({ db, app, origin, home, online }) => {
    const visit = await prepare({ db, app, origin });
    online.throwIfAborted();
    const browser = await chromium.launch({
      executablePath: '/usr/bin/google-chrome',
      timeout: 20_000, handleSIGINT: false, handleSIGTERM: false,
      env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin' },
      args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    try {
      online.throwIfAborted();
      return await Promise.race([
        visit(browser),
        once(online, 'abort').then(() => { throw online.reason; }),
      ]);
    } finally {
      await browser.close();
    }
  }, engineOrigin);
}

async function withDeadline(timeout, action) {
  const controller = new AbortController();
  let forceExit;
  function interrupt(reason) {
    if (controller.signal.aborted) return;
    // Allow normal browser → server → PG cleanup first. On a stalled close,
    // exit hooks still kill this fork, Playwright's process group and private PG.
    forceExit = setTimeout(() => process.exit(1), 15_000);
    controller.abort(new Error('Candidate interrupted: ' + reason));
  }
  const deadline = setTimeout(interrupt, timeout, 'deadline');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  process.on('SIGHUP', interrupt);
  try {
    const result = await action(controller.signal);
    controller.signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(deadline);
    clearTimeout(forceExit);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    process.off('SIGHUP', interrupt);
  }
}

async function standalone() {
  const startedAt = new Date().toISOString();
  const before = snapshot();
  const result = await withDeadline(120_000, signal => runCandidate(signal, async ({ db, app, origin }) => {
    const employee = await seed(db, app);
    return browser => journey(browser, origin, employee, app, before.webSha256);
  }));
  assert.deepEqual(snapshot(), before, 'Candidate changed while testing');
  const { head, tree, serverSha256, webSha256 } = before;
  const runId = process.env.CANDIDATE_RUN_ID ?? null;
  const receipt = JSON.stringify({
    schemaVersion: 1, repository: 'gain-saas', status: runId?.trim() ? 'passed' : 'draft', runId,
    head, tree, artifacts: { serverSha256, webSha256, servedIndexSha256: result.servedIndexSha256 },
    browser: result.browser, passed: result.passed, startedAt, finishedAt: new Date().toISOString(),
  });
  const target = process.env.CANDIDATE_E2E_RECEIPT;
  if (target) writeFileSync(target, receipt + '\n', { flag: 'wx', mode: 0o600 });
  else console.log('CANDIDATE_E2E_RECEIPT=' + receipt);
}

// An agent can drive its own browser against this isolated instance. A matching
// build identifies what was tested, but neither startup nor inspection signs off a journey.
function interactiveBuild(receipt) {
  const gitOutput = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
  });
  assert.notEqual(gitOutput('rev-parse', '--show-toplevel').trim(), '/global/gain-saas',
    'use a dedicated checkout for interactive acceptance');
  const current = {
    ...snapshot(),
    dirty: Boolean(gitOutput('status', '--porcelain=v1', '-z', '--untracked-files=normal')) ||
      gitOutput('ls-files', '-v', '-z').split('\0').some(row => row && !row.startsWith('H ')),
    bundles: { serverSha256: fingerprint(dirname(server)), webSha256: fingerprint(web) },
  };
  if (receipt === undefined) return { ...current, mode: 'exploration' };
  assert.ok(isAbsolute(receipt) && lstatSync(receipt).isFile());
  const raw = readFileSync(receipt);
  const check = JSON.parse(raw);
  const c = check.candidate;
  assert.equal(check.schema, 'gainos-agent-check/v1');
  assert.equal(check.repository, 'gain-saas');
  assert.ok(['candidate', 'full'].includes(check.mode));
  assert.equal(check.overall, 'passed');
  assert.equal(check.head, current.head);
  const step = check.mode === 'full' ? 'candidate-build-and-journey' : 'candidate-check';
  assert.ok(check.checks.some(row => row.id === step && row.required));
  assert.ok(check.checks.every(row => !row.required || (row.status === 'passed' && row.exitCode === 0)));
  assert.equal(c.schema, 'gainos-candidate/v1');
  assert.equal(c.repository, check.repository);
  assert.equal(c.mode, check.mode);
  assert.equal(c.workflow, null);
  assert.equal(c.scope, 'runtime');
  assert.equal(c.status, check.mode === 'full' ? 'passed' : 'built');
  assert.equal(c.dirty, false);
  assert.equal(current.dirty, false);
  assert.equal(c.head, current.head);
  assert.equal(c.tree, current.tree);
  assert.match(check.base, /^[a-f0-9]{40}$/u);
  assert.equal(c.base, check.base);
  assert.equal(check.base, git('refs/heads/main'), 'local main moved since the candidate check');
  gitOutput('merge-base', '--is-ancestor', check.base, current.head);
  assert.match(c.runId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
  assert.deepEqual(c.bundles, current.bundles);
  return { ...current, mode: 'receipt-bound', base: c.base, runId: c.runId, receiptSha256: sha256(raw) };
}

async function interactive() {
  const { values } = parseArgs({ options: { interactive: { type: 'boolean' }, receipt: { type: 'string' } } });
  assert.ok(values.interactive && !process.env.CI && !process.env.GITHUB_ACTIONS &&
    !process.env.NODE_TEST_CONTEXT && !process.env.CANDIDATE_E2E_RECEIPT &&
    !process.env.CANDIDATE_RUN_ID && process.env.NODE_ENV !== 'production');
  const build = interactiveBuild(values.receipt);
  // Reject a build pointed at a real API, including from an ignored local .env file.
  execFileSync(process.execPath, ['scripts/check-web-runtime.mjs', '--release'], {
    cwd: root, timeout: 15_000, stdio: 'pipe',
  });
  const check = () => assert.deepEqual(interactiveBuild(values.receipt), build);
  const sessionId = randomUUID();
  const send = fields => console.log(JSON.stringify({ sessionId, ...fields }));
  await withDeadline(15 * 60_000, signal => withCandidate(signal, async ({ db, app, home, origin, online }) => {
    const employee = await seed(db, app);
    const { ws, projectId, email, password } = employee;
    const accessFile = join(home, 'login.json');
    writeFileSync(accessFile, JSON.stringify({ email, password }), { flag: 'wx', mode: 0o600 });
    const [page] = await once(get(origin, { agent: false, signal: online }), 'response');
    assert.equal(page.statusCode, 200);
    const hash = createHash('sha256');
    for await (const chunk of page) hash.update(chunk);
    assert.equal(hash.digest('hex'), build.webSha256);
    check();
    online.throwIfAborted();
    const input = createInterface({ input: process.stdin, signal: online, terminal: false });
    try {
      send({ event: 'ready', origin, accessFile, projectId, ...build });
      for await (const line of input) {
        online.throwIfAborted();
        if (line.trim() === 'quit') break;
        if (line.trim() !== 'read') {
          send({ event: 'usage', commands: ['read', 'quit'] });
          continue;
        }
        const stored = await app.withWorkspace(ws, tx => tx.purchaseProject.findFirstOrThrow({
          where: { id: projectId }, select: { nextStep: true, version: true },
        }));
        check();
        online.throwIfAborted();
        send({ event: 'read', projectId, ...stored });
      }
    } finally {
      input.close();
    }
  }));
  check();
  send({ event: 'closed' });
}

if (import.meta.main) {
  if (process.argv.length === 2) test('built SPA + BFF: employee edits their own project and signs out', standalone);
  else {
    try {
      await interactive();
    } catch {
      // Never log credentials or child stderr when using an interactive fixture.
      console.error('Interactive candidate unavailable or changed. Check local flags, build receipt, deadline and server.');
      process.exitCode = 1;
    }
  }
}

// These are ordinary pre-existing workspaces. They have no enterprise
// activation or employee policy and never change the employee fixture.
async function ordinaryMember(db, { workspace, id, name }) {
  const userId = randomUUID();
  const email = userId + '@example.invalid';
  const password = secret();
  const hash = await api('argon2').hash(password);
  await db.scoped(workspace, async () => {
    await db.query(`INSERT INTO workspace(id,name,onboarding_company_id,onboarding_completed_at,updated_at)
      VALUES ($1,$2,$3,now(),now())`, [workspace, name, id]);
    await db.query(`INSERT INTO users(id,email,status,password_hash,updated_at)
      VALUES ($1,$2,'active',$3,now())`, [userId, email, hash]);
    await db.query(`INSERT INTO membership(id,user_id,workspace_id,role,status)
      VALUES ($1,$2,$3,'member','active')`, [randomUUID(), userId, workspace]);
  });
  return { email, password, userId };
}

async function pairedReads(browser, origin, account, tenant, other) {
  const list = '/api/companies';
  const foreign = list + '/' + other.id;
  const { page, context, errors } = await localPage(browser, origin, foreign, 404);
  try {
    // Use real same-origin browser requests and the HTTP-only session cookie.
    // Loading the general dashboard would also start unrelated business reads.
    await page.goto(origin + '/auth/login');
    await page.locator('form input[type=email]').waitFor();
    async function request(path, status, body) {
      const result = await page.evaluate(async ({ path, body }) => {
        const response = await fetch(path, {
          cache: 'no-store', redirect: 'error',
          ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        });
        return { status: response.status, payload: await response.json() };
      }, { path, body });
      assert.equal(result.status, status, path + ' returned ' + result.status);
      return result.payload;
    }
    const { data: login } = await request('/api/auth/login', 200, { email: account.email, password: account.password });
    assert.equal(login.user.id, account.userId);
    assert.equal(login.workspace.id, tenant.workspace);
    const { data: session } = await request('/api/auth/session', 200);
    assert.equal(session.user.id, account.userId);
    assert.equal(session.workspace.id, tenant.workspace);
    assert.equal(session.workspace.role, 'member');
    assert.ok(!session.workspace.identityOnly);
    const companies = await request(list, 200);
    assert.deepEqual(companies.data.map(row => [row.id, row.name]), [[tenant.id, tenant.name]]);
    assert.deepEqual(companies.page, { next_cursor: null, has_more: false });
    const { data } = await request(list + '/' + tenant.id, 200);
    assert.deepEqual([data.id, data.name], [tenant.id, tenant.name]);
    const denial = await request(foreign, 404);
    assert.equal(denial.error.code, 'NOT_FOUND');
    assert.equal(denial.meta.engineCode, 'NOT_FOUND');
    assert.equal(denial.meta.upstreamStatus, 404, 'The denial must come from the upstream, not an unmatched BFF route');
    assert.ok(!Object.hasOwn(denial, 'data'));
    assert.ok(!JSON.stringify(denial).includes(other.name));
  } finally {
    await context.close();
  }
  assert.deepEqual(errors, []);
}

export async function verifyCompanyPair({ tenants, engineOrigin, start }, signal) {
  const upstream = new URL(engineOrigin);
  assert.match(engineOrigin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  assert.equal(upstream.origin, engineOrigin);
  assert.equal(tenants.length, 2);
  assert.notEqual(tenants[0].workspace, tenants[1].workspace);
  assert.notEqual(tenants[0].id, tenants[1].id);
  return runCandidate(signal, async ({ db, origin }) => {
    assert.notEqual(origin, engineOrigin);
    await start(origin);
    signal.throwIfAborted();
    const accounts = [];
    for (const tenant of tenants) accounts.push(await ordinaryMember(db, tenant));
    return async browser => {
      for (const [i, tenant] of tenants.entries()) {
        await pairedReads(browser, origin, accounts[i], tenant, tenants[1 - i]);
      }
      return { browser: browser.version(), passed: ['paired-login', 'paired-list', 'paired-detail', 'paired-isolation'] };
    };
  }, engineOrigin);
}
