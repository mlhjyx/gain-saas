import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
    [null, { state: 'unavailable', lastHeartbeatAt: null, error: 'CHANNEL_WORKER_PROBE_TIMEOUT' }],
  ]) {
    state.heartbeat = rows;
    const { status, body } = await ready();
    assert.equal(status, 200);
    assert.equal(body.status, 'ok');
    assert.deepEqual(body.checks.channel_worker, expected);
  }
  assert.equal(channelQueries.length, 6);
  for (const { sql, params } of channelQueries) {
    assert.match(sql, /FROM channels\.worker_heartbeats/u);
    assert.deepEqual(params, [21_000]);
  }
  state.db = false;
  state.heartbeat = heartbeat(recent, { fresh: true, stopped_at: null });
  const { status, body } = await ready();
  assert.equal(status, 503);
  assert.equal(body.checks.channel_worker.state, 'ready');
});

const adminMain = api.resolve('./dist/admin-main.js');
const adminReadyPath = '/api/admin/v1/health/ready';
const inertAdminEnv = { NODE_ENV: 'test', ADMIN_PORT: '0', ADMIN_ENABLED: 'false' };
const exec = promisify(execFile);

function manifest(t, phase) {
  const results = fileURLToPath(new URL('../../test-results/', import.meta.url));
  mkdirSync(results, { recursive: true });
  const directory = mkdtempSync(join(results, 'health-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'recovery.json');
  writeFileSync(path, phase === 'malformed' ? '{' : JSON.stringify({
    version: 1,
    incidentId: '83809a0c-ec4b-472e-ab8b-4d287475ba6b',
    phase,
    clearedWorkspaceIds: [],
    replayWorkspaceIds: [],
  }), { mode: 0o600 });
  return path;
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

test('restricted admin-main holds management requests and passes through the GET probe', async t => {
  const origin = await startAdmin(t, { GAIN_SAAS_RECOVERY_FILE: manifest(t, 'restricted') });
  const probe = await fetch(origin + adminReadyPath);
  assert.equal(probe.status, 200);
  assert.deepEqual(await probe.json(), { service: 'gain-admin', status: 'ready', business: 'disabled' });
  for (const [method, path] of [
    ['GET', '/api/admin/v1/session'],
    ['POST', '/api/admin/v1/session'],
    ['HEAD', adminReadyPath],
    ['GET', adminReadyPath + '/extra'],
  ]) {
    const response = await fetch(origin + path, { method });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '60');
    if (method !== 'HEAD') {
      assert.deepEqual(await response.json(), { error: { code: 'RECOVERY_HOLD', message: '恢复核对中，请稍后重试' } });
    }
  }
});

test('restricted admin-main preserves a failing probe and holds requests before origin validation', async t => {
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
  const origin = await startAdmin(t, {
    GAIN_SAAS_RECOVERY_FILE: manifest(t, 'restricted'),
    ADMIN_ENABLED: 'true',
    ADMIN_ORIGIN: 'http://127.0.0.1',
    ADMIN_DATABASE_URL: 'postgresql://gain_saas_admin@127.0.0.1/recovery_fixture',
    ADMIN_SIGNING_KEY: Buffer.alloc(32, 1).toString('base64url'),
    ADMIN_FACTOR_KEY: Buffer.alloc(32, 2).toString('base64url'),
  }, ['--eval', script]);
  const probe = await fetch(origin + adminReadyPath);
  assert.equal(probe.status, 503);
  assert.equal(probe.headers.get('retry-after'), null);
  assert.deepEqual(await probe.json(), { code: 'ADMIN_NOT_READY' });

  const blocked = await fetch(origin + '/api/admin/v1/session');
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.equal((await blocked.json()).error.code, 'RECOVERY_HOLD');
});

test('admin-main without a recovery manifest preserves the ordinary management response', async t => {
  const origin = await startAdmin(t, {});
  const response = await fetch(origin + '/api/admin/v1/session');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), null);
  assert.deepEqual(await response.json(), { code: 'ADMIN_NOT_ENABLED' });
});
