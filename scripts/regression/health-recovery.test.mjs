import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';

const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
api('reflect-metadata');
const { Module } = api('@nestjs/common');
const { NestFactory } = api('@nestjs/core');
const { ChannelDatabase } = api('./dist/channels/persistence/channel-database.js');
const { CHANNEL_CONFIG, loadChannelConfig } = api('./dist/channels/channel-config.js');
const { ChannelRuntimeRepository } = api('./dist/channels/runtime/channel-runtime.repository.js');
const { ChannelReadinessService } = api('./dist/channels/runtime/channel-readiness.service.js');
const { ChannelPublishStorage } = api('./dist/channels/runtime/channel-publish-storage.js');
const { ChannelRepository } = api('./dist/channels/persistence/channel.repository.js');
const { HealthController } = api('./dist/health/health.controller.js');
const { APP_CONFIG } = api('./dist/shared/config.module.js');
const { PrismaService } = api('./dist/shared/prisma.service.js');
const { GlobalHttpExceptionFilter } = api('./dist/shared/http-exception.filter.js');

async function readinessFixture(t, { configured = true } = {}) {
  const state = { db: true, engine: true, heartbeat: [] };
  const engine = createServer((req, res) => {
    res.writeHead(req.url === '/api/v1/health/live' ? (state.engine ? 200 : 503) : 404).end();
  });
  t.after(() => engine.close());
  engine.listen(0, '127.0.0.1');
  await once(engine, 'listening');
  const config = loadChannelConfig({
    CHANNEL_DATABASE_URL: configured ? 'postgresql://fixture@127.0.0.1/channel_fixture' : undefined,
    CHANNEL_WORKER_HEARTBEAT_MS: '7000',
  });
  const channelQueries = [];
  class ProbeModule {}
  Module({
    controllers: [HealthController],
    providers: [
      { provide: APP_CONFIG, useValue: { ENGINE_ORIGIN: `http://127.0.0.1:${engine.address().port}`, EVENT_CONSUMER_ENABLED: true } },
      { provide: PrismaService, useValue: { health: async () => ({ ok: state.db, latencyMs: 1 }) } },
      { provide: CHANNEL_CONFIG, useValue: config },
      {
        provide: ChannelDatabase,
        useValue: {
          configured,
          async query(sql, params) {
            channelQueries.push({ sql, params });
            if (state.heartbeat instanceof Error) throw state.heartbeat;
            if (state.heartbeat === null) return new Promise(() => {});
            return { rows: state.heartbeat };
          },
        },
      },
      { provide: ChannelRepository, useValue: {} },
      { provide: ChannelPublishStorage, useValue: {} },
      ChannelRuntimeRepository,
      ChannelReadinessService,
    ],
  })(ProbeModule);
  const app = await NestFactory.create(ProbeModule, { abortOnError: false, logger: false });
  t.after(() => app.close());
  app.useGlobalFilters(new GlobalHttpExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl();
  return {
    state,
    channelQueries,
    async ready() {
      const response = await fetch(origin + '/health/ready', { signal: AbortSignal.timeout(5_000) });
      return { status: response.status, body: await response.json() };
    },
  };
}

test('main readiness delivers 503 on each core failure and 200 when both recover', async t => {
  const { state, ready, channelQueries } = await readinessFixture(t, { configured: false });
  for (const [db, engine] of [[false, true], [true, false], [true, true]]) {
    Object.assign(state, { db, engine });
    const { status, body } = await ready();
    assert.equal(status, db && engine ? 200 : 503);
    assert.equal(body.status, db && engine ? 'ok' : 'degraded');
    assert.deepEqual(body.checks.db, { ok: db, latencyMs: 1 });
    assert.equal(body.checks.engine.ok, engine);
    if (!engine) assert.equal(body.checks.engine.error, 'HTTP 503');
    assert.deepEqual(body.capabilities, { event_consumer: true });
    assert.equal(body.checks.channel_worker.state, 'not_configured');
  }
  assert.deepEqual(channelQueries, []);
});

test('main readiness observes channel heartbeats and channel faults independently of core status', async t => {
  const { state, ready, channelQueries } = await readinessFixture(t);
  const old = new Date(Date.now() - 60_000);
  const recent = new Date();
  const heartbeat = (date, extra) => [{ last_seen_at: date, ...extra }];
  for (const [rows, expected] of [
    [[], { state: 'missing', lastHeartbeatAt: null }],
    [heartbeat(recent, { fresh: true, stopped_at: null }), { state: 'ready', lastHeartbeatAt: recent.toISOString() }],
    [heartbeat(old, { fresh: false, stopped_at: null }), { state: 'stale', lastHeartbeatAt: old.toISOString() }],
    [heartbeat(old, { fresh: false, stopped_at: recent }), { state: 'stopped', lastHeartbeatAt: old.toISOString() }],
    [new Error('internal database detail'), { state: 'unavailable', lastHeartbeatAt: null, error: 'CHANNEL_WORKER_UNAVAILABLE' }],
  ]) {
    state.heartbeat = rows;
    const { status, body } = await ready();
    assert.equal(status, 200);
    assert.equal(body.status, 'ok');
    assert.deepEqual(body.checks.channel_worker, expected);
  }
  state.db = false;
  state.heartbeat = heartbeat(recent, { fresh: true, stopped_at: null });
  const { status, body } = await ready();
  assert.equal(status, 503);
  assert.equal(body.checks.channel_worker.state, 'ready');

  state.db = true;
  state.heartbeat = null;
  const timedOut = await ready();
  assert.equal(timedOut.status, 200);
  assert.deepEqual(timedOut.body.checks.channel_worker, {
    state: 'unavailable', lastHeartbeatAt: null, error: 'CHANNEL_WORKER_PROBE_TIMEOUT',
  });
  assert.equal(channelQueries.length, 7);
  for (const { sql, params } of channelQueries) {
    assert.match(sql, /FROM channels\.worker_heartbeats/u);
    assert.deepEqual(params, [21_000]);
  }
});

test('concurrent heartbeat observations share a query through timeout and recover after a late rejection', async t => {
  const { promise, reject } = Promise.withResolvers();
  let queries = 0;
  const runtime = {
    async latestHeartbeat() {
      queries++;
      return queries === 1 ? promise : null;
    },
  };
  const service = new ChannelReadinessService(
    { configured: true }, {}, runtime, {}, loadChannelConfig({}),
  );
  const unhandled = [];
  const recordUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', recordUnhandled);
  t.after(() => process.off('unhandledRejection', recordUnhandled));
  const watchdog = setTimeout(() => reject(new Error('Fixture heartbeat deadline exceeded')), 5_000);
  t.after(() => clearTimeout(watchdog));

  const startedAt = performance.now();
  const observations = await Promise.all(Array.from({ length: 8 }, () => service.observeWorkerHeartbeat()));
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed >= 900 && elapsed < 2_500, `Expected a 1s probe deadline, got ${elapsed}ms`);
  const timeout = { state: 'unavailable', lastHeartbeatAt: null, error: 'CHANNEL_WORKER_PROBE_TIMEOUT' };
  assert.deepEqual(observations, Array(8).fill(timeout));
  assert.deepEqual(await service.observeWorkerHeartbeat(), timeout);
  assert.equal(queries, 1);

  reject(new Error('Fixture database rejected after the probe deadline'));
  await setImmediate();
  assert.deepEqual(unhandled, []);
  assert.deepEqual(await service.observeWorkerHeartbeat(), { state: 'missing', lastHeartbeatAt: null });
  assert.equal(queries, 2);
});

const adminMain = api.resolve('./dist/admin-main.js');
const adminReadyPath = '/api/admin/v1/health/ready';
const inertAdminEnv = { NODE_ENV: 'test', ADMIN_PORT: '0', ADMIN_ENABLED: 'false' };
const exec = promisify(execFile);

function manifest(t, phase) {
  const directory = mkdtempSync(join(tmpdir(), 'health-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'recovery.json');
  writeManifest(path, phase);
  return path;
}

function writeManifest(path, phase) {
  writeFileSync(path, phase === 'malformed' ? '{' : JSON.stringify({
    version: 1,
    incidentId: '83809a0c-ec4b-472e-ab8b-4d287475ba6b',
    phase,
    clearedWorkspaceIds: [],
    replayWorkspaceIds: [],
  }), { mode: 0o600 });
}

test('admin-main refuses to listen with locked and malformed recovery manifests', async t => {
  for (const phase of ['locked', 'malformed']) {
    await t.test(phase, async t => {
      const env = { ...inertAdminEnv, GAIN_SAAS_RECOVERY_FILE: manifest(t, phase) };
      await assert.rejects(exec(process.execPath, [adminMain], { env, timeout: 5_000 }), error => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /Management API failed to start/u);
        assert.doesNotMatch(error.stdout, /GainOS Admin listening/u);
        return true;
      });
    });
  }
});

async function startAdmin(t, env, args = [adminMain]) {
  const child = spawn(process.execPath, args, {
    env: { ...inertAdminEnv, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Admin startup timed out: ' + stderr)), 5_000);
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      const listening = stdout.match(/GainOS Admin listening on (http:\/\/127\.0\.0\.1:\d+)\n/u);
      if (listening) {
        clearTimeout(timer);
        resolve(listening[1]);
      }
    });
    closed.then(([code]) => {
      clearTimeout(timer);
      reject(new Error(`Admin exited with code ${code}: ${stderr}`));
    }, reject);
  });
}

async function assertRecoveryHold(response, method = 'GET') {
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '60');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  if (method !== 'HEAD') {
    assert.deepEqual(await response.json(), { error: { code: 'RECOVERY_HOLD', message: '恢复核对中，请稍后重试' } });
  }
}

async function postAdminJson(url, body) {
  // Match the Host and Origin a loopback TLS terminator forwards to the app.
  const req = request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
    },
  });
  const incoming = once(req, 'response');
  req.end(body);
  const [res] = await incoming;
  return new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers });
}

test('restricted admin-main holds management requests and passes through only the exact GET probe path', async t => {
  const origin = await startAdmin(t, { GAIN_SAAS_RECOVERY_FILE: manifest(t, 'restricted') });
  for (const suffix of ['', '?x=1']) {
    const probe = await fetch(origin + adminReadyPath + suffix);
    assert.equal(probe.status, 200);
    assert.deepEqual(await probe.json(), { service: 'gain-admin', status: 'ready', business: 'disabled' });
  }
  for (const [method, path] of [
    ['GET', '/api/admin/v1/session'],
    ['POST', '/api/admin/v1/session'],
    ['HEAD', adminReadyPath],
    ['GET', adminReadyPath + '/'],
    ['GET', '/API/ADMIN/V1/health/ready'],
    ['GET', adminReadyPath + '/extra'],
  ]) {
    await assertRecoveryHold(await fetch(origin + path, { method }), method);
  }
});

test('restricted admin-main preserves a failing probe and holds requests before origin validation and JSON parsing', async t => {
  // Let the real admin app start once before injecting a database verification failure.
  const databaseModule = JSON.stringify(api.resolve('./dist/admin/admin-database.js'));
  const entry = JSON.stringify(adminMain);
  const script = `
    const { AdminDatabase } = require(${databaseModule});
    let started = false;
    AdminDatabase.prototype.verify = async function () {
      if (started) throw new Error('Fixture database unavailable');
      started = true;
    };
    require(${entry});
  `;
  const enabledEnv = {
    ADMIN_ENABLED: 'true',
    ADMIN_ORIGIN: 'http://127.0.0.1',
    ADMIN_DATABASE_URL: 'postgresql://gain_saas_admin@127.0.0.1/recovery_fixture',
    ADMIN_SIGNING_KEY: Buffer.alloc(32, 1).toString('base64url'),
    ADMIN_FACTOR_KEY: Buffer.alloc(32, 2).toString('base64url'),
  };
  const origin = await startAdmin(t, {
    ...enabledEnv, GAIN_SAAS_RECOVERY_FILE: manifest(t, 'restricted'),
  }, ['--eval', script]);
  const probe = await fetch(origin + adminReadyPath);
  assert.equal(probe.status, 503);
  assert.equal(probe.headers.get('retry-after'), null);
  assert.deepEqual(await probe.json(), { code: 'ADMIN_NOT_READY' });

  const sessionPath = '/api/admin/v1/session';
  await assertRecoveryHold(await fetch(origin + sessionPath));
  const ordinaryOrigin = await startAdmin(t, enabledEnv, ['--eval', script]);
  for (const [body, ordinaryStatus] of [
    ['{', 400],
    [JSON.stringify({ oversized: 'x'.repeat(16 * 1024) }), 413],
  ]) {
    const ordinaryResponse = await postAdminJson(ordinaryOrigin + sessionPath, body);
    assert.equal(ordinaryResponse.status, ordinaryStatus);
    await ordinaryResponse.text();
    await assertRecoveryHold(await postAdminJson(origin + sessionPath, body));
  }
});

test('admin-main closes readiness immediately after each runtime manifest change', async t => {
  const path = manifest(t, 'restricted');
  const origin = await startAdmin(t, { GAIN_SAAS_RECOVERY_FILE: path });
  const ready = origin + adminReadyPath;
  for (const change of [
    () => writeManifest(path, 'locked'),
    () => writeManifest(path, 'malformed'),
    () => chmodSync(path, 0o620),
    () => rmSync(path),
  ]) {
    const probe = await fetch(ready);
    assert.equal(probe.status, 200);
    await probe.json();
    change();
    await assertRecoveryHold(await fetch(ready));
    writeManifest(path, 'restricted');
    chmodSync(path, 0o600);
  }
});

test('admin-main without a recovery manifest preserves the ordinary management response', async t => {
  const origin = await startAdmin(t, {});
  const response = await fetch(origin + '/api/admin/v1/session');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), null);
  assert.deepEqual(await response.json(), { code: 'ADMIN_NOT_ENABLED' });
});
