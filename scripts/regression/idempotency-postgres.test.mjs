import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { api, createEmployeeFixture } from './employee-postgres-fixture.mjs';

api('reflect-metadata');
const { BadRequestException, Body, Controller, Logger, Module, Post, Res, UseGuards } = api('@nestjs/common');
const { APP_INTERCEPTOR, NestFactory, Reflector } = api('@nestjs/core');
const { EMPTY, firstValueFrom, of } = api('rxjs');
const { ContentEvidenceController } = api('./dist/content-evidence/content-evidence.controller.js');
const { EngineHttp } = api('./dist/bff/engine-http.js');
const { standaloneScope } = api('./dist/bff/discovery-execution-authority.js');
const { recordDiscoveryReview } = api('./dist/service/discovery-receipts.js');
const { GlobalHttpExceptionFilter } = api('./dist/shared/http-exception.filter.js');
const { IdempotencyInterceptor } = api('./dist/shared/idempotency.interceptor.js');
const { IdempotencyService, IDEMPOTENCY_TTL_MS } = api('./dist/shared/idempotency.service.js');
const { PrismaService } = api('./dist/shared/prisma.service.js');
const { SESSION_COOKIE, SessionService } = api('./dist/tenant/session.service.js');
const { TenantGuard } = api('./dist/tenant/tenant.guard.js');
const { WorkerModule } = api('./dist/worker.js');

const busy = { status: 409, code: 'IDEMPOTENCY_IN_PROGRESS' };
const reused = { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' };
const probeScope = 'POST /idem-probe';
const evidenceInput = { offeringIds: [], purpose: 'site' };
const companyId = randomUUID();
const evidencePath = '/api/companies/' + companyId + '/content-evidence';
const evidenceScope = 'POST /api/companies/:companyId/content-evidence/' + companyId;

function barrier() {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  // Unblock the handler even if an assertion fails while it is waiting.
  return { entered: entered.promise, resume: resume.resolve, wait: () => {
    entered.resolve();
    return resume.promise;
  } };
}

async function startHarness(appDb, idempotency, sessions, engine, handleProbe) {
  let manualExecutions = 0, passthroughExecutions = 0;
  class ProbeController {
    post(body) { return handleProbe(body); }
    manual(res) { res.status(202).json({ execution: ++manualExecutions }); }
    passthrough(res) {
      res.status(202);
      return { execution: ++passthroughExecutions };
    }
  }
  Controller('idem-probe')(ProbeController);
  UseGuards(TenantGuard)(ProbeController);
  Post()(ProbeController.prototype, 'post', Object.getOwnPropertyDescriptor(ProbeController.prototype, 'post'));
  Body()(ProbeController.prototype, 'post', 0);
  Post('manual')(ProbeController.prototype, 'manual', Object.getOwnPropertyDescriptor(ProbeController.prototype, 'manual'));
  Res()(ProbeController.prototype, 'manual', 0);
  Post('passthrough')(ProbeController.prototype, 'passthrough', Object.getOwnPropertyDescriptor(ProbeController.prototype, 'passthrough'));
  Res({ passthrough: true })(ProbeController.prototype, 'passthrough', 0);

  class RegressionModule {}
  Module({
    controllers: [ProbeController, ContentEvidenceController],
    providers: [
      { provide: PrismaService, useValue: appDb },
      { provide: EngineHttp, useValue: engine },
      { provide: SessionService, useValue: { verify: async token => sessions.get(token), needsRefresh: () => false } },
      { provide: IdempotencyService, useValue: idempotency },
      { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    ],
  })(RegressionModule);
  const server = await NestFactory.create(RegressionModule, { logger: false, abortOnError: false });
  server.use(api('cookie-parser')());
  server.useGlobalFilters(new GlobalHttpExceptionFilter());
  await server.listen(0, '127.0.0.1');
  return server;
}

async function readResponse(response) {
  return { status: response.status, body: await response.json() };
}

function assertError(response, expected) {
  assert.deepEqual({ status: response.status, code: response.body.error?.code }, expected);
}

function startDisconnectingPost(origin, path, headers, body) {
  const payload = JSON.stringify(body);
  const result = Promise.withResolvers();
  const req = httpRequest(new URL(path, origin), {
    method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(payload) },
  });
  req.once('response', res => {
    res.resume();
    result.resolve(res.statusCode);
  });
  req.once('error', result.reject);
  req.end(payload);
  return { request: req, result: result.promise };
}

test('HTTP idempotency and expiry against isolated PostgreSQL with the app principal', { timeout: 60_000 }, async t => {
  const db = createEmployeeFixture({ autoCleanup: false });
  t.after(() => db.close());
  const { app } = await db.prepareDatabase();
  const workspaceId = randomUUID(), otherWorkspaceId = randomUUID(), employeeA = randomUUID(), employeeB = randomUUID();
  await db.scoped(workspaceId, async () => {
    await db.query(`INSERT INTO workspace(id,name,onboarding_company_id,onboarding_completed_at,updated_at)
      VALUES ($1,'Idempotency regression',$2,now(),now()), ($3,'Other workspace',gen_random_uuid(),now(),now())`,
    [workspaceId, companyId, otherWorkspaceId]);
    for (const userId of [employeeA, employeeB]) {
      await db.query(`INSERT INTO users(id,email,status,password_hash,updated_at)
        VALUES ($1,$2,'active','fixture',now())`, [userId, userId + '@example.invalid']);
      await db.query(`INSERT INTO membership(id,user_id,workspace_id,role,status)
        VALUES (gen_random_uuid(),$1,$2,'member','active')`, [userId, workspaceId]);
    }
  });

  const idempotency = new IdempotencyService(app);
  const sessions = new Map([employeeA, employeeB].map(userId => [userId, {
    workspaceId, userId, role: 'member', jti: randomUUID(), exp: Math.floor(Date.now() / 1000) + 600,
  }]));
  const engineCalls = [];
  const factId = randomUUID();
  let engineBarrier, probeExecutions = 0, probeBarrier, probeFailure;
  const engine = { call: async (tenant, method, path, { body }) => {
    assert.equal(method, 'POST');
    assert.equal(path, '/companies/' + companyId + '/content-evidence');
    engineCalls.push(tenant.userId);
    if (engineBarrier && tenant.userId === employeeA) await engineBarrier.wait();
    const draft = tenant.userId === employeeA ? 'Generated draft A' : 'Generated draft B';
    return { status: 200, body: { data: {
      companyId, purpose: body.purpose, offeringIds: body.offeringIds,
      cacheKey: 'fixture-cache', evidenceRevision: 'fixture-revision',
      draft, offerings: [], gaps: [],
      facts: [{ id: factId, version: 1, versionedRef: 'fixture-v1', primaryEvidenceId: null,
        statement: 'Fixture fact', offeringId: null, allowedPurposes: ['site'], verifiedAt: null, validUntil: null,
        evidence: [] }],
      review: { allowed: true, reviewedText: body.text ?? draft, matchedFactIds: [factId], issues: [], attributions: [] },
    } } };
  } };
  const server = await startHarness(app, idempotency, sessions, engine, () => {
    probeExecutions++;
    if (probeFailure === 'empty') return EMPTY;
    if (probeFailure === 'throw') throw new BadRequestException({ error: { code: 'FIXTURE_FAILURE' } });
    const result = { execution: probeExecutions };
    return probeBarrier ? probeBarrier.wait().then(() => result) : result;
  });
  const origin = await server.getUrl();
  // Close HTTP before disconnecting its database connection.
  try {
    const headers = (key, actor = employeeA) => ({
      cookie: SESSION_COOKIE + '=' + actor,
      'content-type': 'application/json',
      ...(key && { 'idempotency-key': key }),
    });
    const post = (path, key, body, actor, language = 'zh') => fetch(origin + path, {
      method: 'POST', headers: { ...headers(key, actor), 'accept-language': language },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    }).then(readResponse);
    const store = (scope, key, expiresAt, responseStatus, ws = workspaceId) => app.withWorkspace(ws, tx =>
      tx.idempotencyRecord.create({ data: { workspaceId: ws, scope, key, expiresAt, responseStatus,
        responseBody: { old: true }, requestHash: idempotency.requestHash({}) } }));

    await t.test('five overlapping requests execute once, replay the result, and reject changed inputs', async () => {
      const key = randomUUID(), body = { value: 'original' };
      const held = barrier();
      const before = probeExecutions;
      probeBarrier = held;
      const first = post('/idem-probe', key, body);
      try {
        await Promise.race([held.entered, first.then(r => assert.fail(JSON.stringify(r)))]);
        const others = await Promise.all(['zh', 'zh', 'zh', 'en'].map(language =>
          post('/idem-probe', key, body, employeeA, language)));
        for (const response of others) assertError(response, busy);
        assert.equal(others[0].body.error.userCopy.title, '该请求正在处理');
        assert.equal(others[3].body.error.userCopy.title, 'This request is in progress');
        assertError(await post('/idem-probe', key, { value: 'changed' }), reused);
        assert.equal(probeExecutions, before + 1);
        assert.equal((await idempotency.lookup(workspaceId, probeScope, key)).responseStatus, 0);
      } finally {
        probeBarrier = undefined;
        held.resume();
      }
      const result = await first;
      assert.deepEqual(result, { status: 201, body: { execution: before + 1 } });
      assert.deepEqual(await post('/idem-probe', key, body), result);
      assertError(await post('/idem-probe', key, { value: 'changed' }), reused);
      assert.equal(probeExecutions, before + 1);
      const completed = await idempotency.lookup(workspaceId, probeScope, key);
      assert.ok(Math.abs(completed.expiresAt.getTime() - Date.now() - IDEMPOTENCY_TTL_MS) < 5000);
    });

    await t.test('manual responses bypass the ledger while passthrough responses replay', async () => {
      const key = randomUUID();
      const manualPath = '/idem-probe/manual', passthroughPath = '/idem-probe/passthrough';
      assert.deepEqual(await post(manualPath, key, {}), { status: 202, body: { execution: 1 } });
      assert.deepEqual(await post(manualPath, key, {}), { status: 202, body: { execution: 2 } });
      assert.equal(await idempotency.lookup(workspaceId, 'POST ' + manualPath, key), null);
      const result = await post(passthroughPath, key, {});
      assert.deepEqual(result, { status: 202, body: { execution: 1 } });
      assert.deepEqual(await post(passthroughPath, key, {}), result);
      assert.deepEqual((await idempotency.lookup(workspaceId, 'POST ' + passthroughPath, key)).responseBody, result.body);
    });

    await t.test('headers sent by a handler prevent completion of its receipt', async () => {
      const key = randomUUID();
      const interceptor = new IdempotencyInterceptor(idempotency, new Reflector(), app);
      const req = { method: 'POST', path: '/idem-probe', route: { path: '/idem-probe' },
        headers: headers(key), tenant: { workspaceId, userId: employeeA }, body: {} };
      const res = { statusCode: 202, headersSent: false };
      const body = { alreadySent: true };
      const stream = interceptor.intercept({
        getClass: () => Object,
        getHandler: () => () => {},
        switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
      }, { handle: () => {
        res.headersSent = true;
        return of(body);
      } });
      assert.deepEqual(await firstValueFrom(stream), body);
      const record = await idempotency.lookup(workspaceId, probeScope, key);
      assert.equal(record.responseStatus, 0);
      assert.equal(record.responseBody, null);
    });

    await t.test('errors and empty completion release their claims for same-key retry', async () => {
      for (const [failure, status] of [['throw', 400], ['empty', 500]]) {
        const key = randomUUID(), body = { value: 'same request' };
        const before = probeExecutions;
        probeFailure = failure;
        try {
          const failed = await post('/idem-probe', key, body);
          assert.equal(failed.status, status);
          if (failure === 'throw') assertError(failed, { status, code: 'FIXTURE_FAILURE' });
          assert.equal(await idempotency.lookup(workspaceId, probeScope, key), null);
        } finally {
          probeFailure = undefined;
        }
        assert.deepEqual(await post('/idem-probe', key, body), { status: 201, body: { execution: before + 2 } });
      }
    });

    await t.test('expired cache is invisible and a stale owner cannot change a replacement claim', async () => {
      const key = randomUUID();
      const old = await store(probeScope, key, new Date(), 201);
      assert.equal(await idempotency.lookup(workspaceId, probeScope, key), null);
      const before = probeExecutions;
      assert.deepEqual(await post('/idem-probe', key, {}), { status: 201, body: { execution: before + 1 } });
      await idempotency.release(workspaceId, old.id);
      assert.equal(await idempotency.complete(workspaceId, old.id, 201, { stale: true }), false);
      assert.deepEqual((await idempotency.lookup(workspaceId, probeScope, key)).responseBody, { execution: before + 1 });

      const abandonedKey = randomUUID();
      const expiredClaim = await store(probeScope, abandonedKey, new Date(), 0);
      const replacement = await idempotency.claim(
        { workspaceId, scope: probeScope, key: abandonedKey }, idempotency.requestHash({}));
      assert.equal(replacement.kind, 'claimed');
      assert.notEqual(replacement.id, expiredClaim.id);
      await idempotency.release(workspaceId, expiredClaim.id);
      assert.equal(await idempotency.complete(workspaceId, expiredClaim.id, 201, { stale: true }), false);
      assert.equal((await idempotency.lookup(workspaceId, probeScope, abandonedKey)).responseStatus, 0);
      await idempotency.release(workspaceId, replacement.id);
    });

    await t.test('a reservation that expires after a real P2002 is reclaimed', async () => {
      const key = randomUUID();
      const old = await store(probeScope, key, new Date(Date.now() + 60_000), 0);
      const contender = new IdempotencyService(app);
      let conflicts = 0;
      contender.lookup = async (...args) => {
        conflicts++;
        await app.withWorkspace(workspaceId, tx => tx.idempotencyRecord.update({
          where: { id: old.id }, data: { expiresAt: new Date() },
        }));
        return idempotency.lookup(...args);
      };
      const claim = await contender.claim({ workspaceId, scope: probeScope, key }, contender.requestHash({}));
      assert.equal(conflicts, 1);
      assert.equal(claim.kind, 'claimed');
      assert.notEqual(claim.id, old.id);
      await contender.release(workspaceId, claim.id);
    });

    await t.test('unsubscribing before the handler starts releases the committed reservation', async () => {
      const key = randomUUID();
      const held = barrier();
      const released = Promise.withResolvers();
      const interceptor = new IdempotencyInterceptor({
        requestHash: body => idempotency.requestHash(body),
        claim: async (...args) => {
          const claim = await idempotency.claim(...args);
          await held.wait();
          return claim;
        },
        release: async (...args) => {
          try { released.resolve(await idempotency.release(...args)); }
          catch (error) { released.reject(error); }
        },
      }, new Reflector(), app);
      const req = { method: 'POST', path: '/idem-probe', route: { path: '/idem-probe' },
        headers: headers(key), tenant: { workspaceId, userId: employeeA } };
      const stream = interceptor.intercept({
        getClass: () => Object,
        getHandler: () => () => {},
        switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
      }, { handle: () => assert.fail('cancelled request executed its handler') });
      const subscription = stream.subscribe({ error: released.reject });
      try {
        await Promise.race([held.entered, released.promise]);
        assert.equal((await idempotency.lookup(workspaceId, probeScope, key)).responseStatus, 0);
      } finally {
        subscription.unsubscribe();
        held.resume();
      }
      await released.promise;
      assert.equal(await idempotency.lookup(workspaceId, probeScope, key), null);
    });

    await t.test('content review deduplicates concurrent requests and a disconnected client within each employee', async () => {
      const key = randomUUID();
      const held = barrier();
      engineBarrier = held;
      const first = startDisconnectingPost(origin, evidencePath, headers(key), evidenceInput);
      const disconnected = assert.rejects(first.result, { code: 'ECONNRESET' });
      let other;
      try {
        await Promise.race([held.entered, first.result.then(status => assert.fail('unexpected status ' + status))]);
        assert.equal((await idempotency.lookup(workspaceId, evidenceScope + '/' + employeeA, key)).responseStatus, 0);
        other = await post(evidencePath, key, evidenceInput, employeeB);
        assert.equal(other.status, 200);
        assert.equal(other.body.data.draft, 'Generated draft B');
        assert.deepEqual(await post(evidencePath, key, evidenceInput, employeeB), other);
        assert.equal((await idempotency.lookup(workspaceId, evidenceScope + '/' + employeeA, key)).responseStatus, 0);
        first.request.destroy();
        await disconnected;
        for (const response of await Promise.all(Array.from({ length: 4 }, () => post(evidencePath, key, evidenceInput)))) {
          assertError(response, busy);
        }
        assert.deepEqual(engineCalls, [employeeA, employeeB]);
      } finally {
        first.request.destroy();
        engineBarrier = undefined;
        held.resume();
        await disconnected;
      }

      const scope = evidenceScope + '/' + employeeA;
      let completed;
      for (let attempt = 0; attempt < 100; attempt++) {
        completed = await idempotency.lookup(workspaceId, scope, key);
        if (completed?.responseStatus === 200) break;
        await delay(10);
      }
      assert.equal(completed?.responseStatus, 200);
      const retry = await post(evidencePath, key, evidenceInput);
      assert.equal(retry.status, 200);
      assert.deepEqual(retry.body, completed.responseBody);
      assert.equal(retry.body.data.draft, 'Generated draft A');
      assert.equal(retry.body.data.review.allowed, true);
      assert.deepEqual(engineCalls, [employeeA, employeeB]);

      const drafts = () => app.withWorkspace(workspaceId, tx => tx.contentEvidenceDraft.findMany({
        where: { workspaceId, companyId }, select: { actorId: true, id: true },
      }));
      assert.notEqual(other.body.data.evidenceDraftId, retry.body.data.evidenceDraftId);
      assert.deepEqual(new Map((await drafts()).map(row => [row.actorId, row.id])), new Map([
        [employeeA, retry.body.data.evidenceDraftId],
        [employeeB, other.body.data.evidenceDraftId],
      ]));

      const legacy = await post(evidencePath, undefined, evidenceInput);
      assert.equal(legacy.status, 200);
      assert.notEqual(legacy.body.data.evidenceDraftId, retry.body.data.evidenceDraftId);
      assert.deepEqual(engineCalls, [employeeA, employeeB, employeeA]);
      assert.equal((await drafts()).length, 3);
    });

    await t.test('submitted text replays its completed review with the draft omitted', async () => {
      const key = randomUUID(), input = { ...evidenceInput, text: 'Review this submitted text' };
      const before = engineCalls.length;
      const result = await post(evidencePath, key, input);
      assert.equal(result.status, 200);
      assert.equal(result.body.data.review.allowed, true);
      assert.equal(Object.hasOwn(result.body.data, 'draft'), false);
      const stored = await idempotency.lookup(workspaceId, evidenceScope + '/' + employeeA, key);
      assert.equal(stored.responseStatus, 200);
      assert.deepEqual(stored.responseBody, result.body);
      assert.deepEqual(await post(evidencePath, key, input), result);
      assert.deepEqual(engineCalls.slice(before), [employeeA]);
    });

    await t.test('worker expiry has a 500-row bound and preserves permanent discovery receipts', async () => {
      const indexes = await db.query(`SELECT pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_index i
        WHERE i.indexrelid = 'public.idempotency_record_workspace_id_expires_at_id_idx'::regclass AND i.indisvalid`);
      assert.equal(indexes.length, 1);
      assert.match(indexes[0].definition, /USING btree \(workspace_id, expires_at, id\)$/);
      const cutoff = new Date(), expired = new Date(cutoff.getTime() - 1000);
      const pendingScope = standaloneScope(randomUUID());
      const permanentDate = new Date('9999-12-31T00:00:00Z');
      const outside = await store(probeScope, 'other-workspace', expired, 200, otherWorkspaceId);
      const boundary = await store(probeScope, 'cutoff-boundary', cutoff, 200);
      const permanent = await store(pendingScope, 'initial', permanentDate, 409);
      const expiredDiscovery = await store(pendingScope, 'legacy-expiry', expired, 200);
      const runId = randomUUID();
      await app.withWorkspace(workspaceId, async tx => {
        await recordDiscoveryReview(tx, { workspaceId, runId, reason: 'RESULT_CONFLICT', blockPublication: true });
        await tx.idempotencyRecord.createMany({ data: Array.from({ length: 501 }, (_, index) => ({
          workspaceId, scope: probeScope, key: 'expiry-fixture-' + index, expiresAt: expired,
          responseStatus: index % 2 ? 200 : 0, responseBody: {}, requestHash: idempotency.requestHash({}),
        })) });
      });
      const list = ws => app.withWorkspace(ws, tx => tx.idempotencyRecord.findMany({
        where: { workspaceId: ws }, orderBy: { id: 'asc' },
      }));
      const before = (await list(workspaceId)).filter(row => row.expiresAt >= cutoff || row.id === expiredDiscovery.id);
      const discovery = before.filter(row => row.expiresAt.getTime() === permanentDate.getTime());
      assert.equal(discovery.length, 3);
      assert.ok(discovery.some(row => row.id === permanent.id && row.responseStatus === 409));
      assert.ok(before.some(row => row.id === boundary.id));

      assert.equal(await idempotency.expireWorkspaceBatch(workspaceId, cutoff), 500);
      assert.equal((await list(workspaceId)).length, before.length + 1);
      assert.equal(await idempotency.expireWorkspaceBatch(workspaceId, cutoff), 1);
      assert.deepEqual(await list(workspaceId), before);
      assert.deepEqual(await list(otherWorkspaceId), [outside]);
    });

    await t.test('expiry reports a failed workspace and still deletes expired receipts in the next workspace', async t => {
      const worker = new WorkerModule();
      const [first, second] = [workspaceId, otherWorkspaceId].sort();
      const key = 'expiry-isolation', expired = new Date(Date.now() - 1000);
      const failedRow = await store(probeScope, key, expired, 200, first);
      const clearedRow = await store(probeScope, key, expired, 200, second);
      const reported = Promise.withResolvers();
      t.mock.method(Logger.prototype, 'log', message => {
        const summary = JSON.parse(message);
        if (summary.job === 'idempotency-expiry' && summary.state === 'returned') reported.resolve(summary);
      });
      const warnings = t.mock.method(Logger.prototype, 'warn', () => {});
      const expire = t.mock.method(idempotency, 'expireWorkspaceBatch', async (id, now) => {
        if (id === first) throw new Error('fixture expiry failure');
        return IdempotencyService.prototype.expireWorkspaceBatch.call(idempotency, id, now);
      });
      try {
        worker.startIdempotencyExpiry(app, idempotency);
        const summary = await Promise.race([reported.promise, delay(5000, null, { ref: false })]);
        assert.ok(summary, 'expiry tick did not report completion');
        assert.deepEqual({ workspaces: summary.workspaces, succeeded: summary.succeeded,
          failing: summary.failing, pending: summary.pending },
        { workspaces: 2, succeeded: 1, failing: 1, pending: 0 });
        assert.deepEqual(expire.mock.calls.map(call => call.arguments[0]), [first, second]);
        assert.match(warnings.mock.calls[0].arguments[0], new RegExp(first));
        const read = (id, ws) => app.withWorkspace(ws, tx => tx.idempotencyRecord.findUnique({ where: { id } }));
        assert.deepEqual(await read(failedRow.id, first), failedRow);
        assert.equal(await read(clearedRow.id, second), null);
      } finally {
        await worker.onModuleDestroy();
      }
      let scansAfterShutdown = 0;
      worker.startIdempotencyExpiry({ $queryRaw: async () => {
        scansAfterShutdown++;
        return [];
      } }, idempotency);
      await worker.onModuleDestroy();
      assert.equal(scansAfterShutdown, 0);
    });
  } finally {
    await server.close();
  }
});
