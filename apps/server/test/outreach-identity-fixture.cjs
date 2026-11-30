const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, generateKeyPairSync, randomBytes } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { PrismaClient } = require('@prisma/client');
const cookieParser = require('cookie-parser');
const { startDisposablePostgres } = require('../dist/ops/attribution-test-pg.js');
const { AppModule } = require('../dist/app.module.js');
const { OpsDatabase } = require('../dist/ops/ops-database.service.js');
const { GlobalHttpExceptionFilter } = require('../dist/shared/http-exception.filter.js');
const { EngineTokenSigner } = require('../dist/service/engine-token.signer.js');
const { OutreachBatchService } = require('../dist/outreach/outreach-batch.service.js');
const { OutreachSenderWorker } = require('../dist/outreach/outreach-sender.worker.js');
const { SmtpOutreachTransport } = require('../dist/outreach/outreach-smtp.transport.js');
const { OutreachUnsubscribeService } = require('../dist/outreach/outreach-unsubscribe.service.js');

const loopback = '127.0.0.1';

function installTcpGuard(t, allowedPorts) {
  const connect = net.Socket.prototype.connect;
  let rejected = 0;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    // Node also passes [options, callback] as one argument through net.createConnection.
    const call = Array.isArray(args[0]) ? args[0] : args;
    const [target, host] = call;
    const options = target && typeof target === 'object' ? { ...target } : { host, port: target };
    const port = ['number', 'string'].includes(typeof options.port) ? Number(options.port) : NaN;
    if (options.host !== loopback || options.path != null || !allowedPorts.has(port)) {
      rejected++;
      const error = new Error('unexpected outbound dial in outreach fixture');
      error.code = 'OUTREACH_FIXTURE_TCP_BLOCKED';
      throw error;
    }
    // Dial the same options the guard checked, including for normalized-array input.
    const callback = call.at(-1);
    return connect.call(this, { ...options, port }, typeof callback === 'function' ? callback : undefined);
  });
  return () => rejected;
}

async function listen(t, server) {
  server.listen(0, loopback);
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  return server.address().port;
}

async function smtpSink(t, certificate) {
  const sink = { connections: 0, envelopes: 0, recipients: [], data: 0, reply: '250 accepted' };
  function accept(socket) {
    sink.connections++;
    socket.write('220 synthetic receiver\r\n');
    let buffer = '';
    let data = false;
    socket.on('data', chunk => {
      buffer += chunk.toString();
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line !== '.') continue;
          data = false;
          sink.data++;
          if (sink.reply === null) return socket.end();
          socket.write(`${sink.reply}\r\n`);
        } else if (line === 'DATA') {
          data = true;
          socket.write('354 send data\r\n');
        } else if (line === 'QUIT') {
          socket.end('221 bye\r\n');
        } else {
          if (line.startsWith('MAIL FROM:')) sink.envelopes++;
          const recipient = /^RCPT TO:<([^>]+)>$/i.exec(line);
          if (recipient) sink.recipients.push(recipient[1]);
          socket.write('250 ok\r\n');
        }
      }
    });
  }
  const server = certificate ? tls.createServer(certificate, accept) : net.createServer(accept);
  sink.port = await listen(t, server);
  return sink;
}

async function engineFixture(t) {
  return listen(t, http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/api/v1/outreach/dnc/check') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { emails } = JSON.parse(Buffer.concat(chunks));
      const results = emails.map(email => ({
        emailHash: createHash('sha256').update(email).digest('hex'), reasons: [],
      }));
      res.end(JSON.stringify({ data: { results } }));
    } else if (req.method === 'POST' && req.url === '/api/v1/outreach/dnc/suppress') {
      res.end('{}');
    } else {
      res.writeHead(404).end('{}');
    }
  }));
}

function loopbackCertificate() {
  const dir = mkdtempSync(join(tmpdir(), 'gain-outreach-tls-'));
  let cert;
  let key;
  try {
    const certPath = join(dir, 'cert.pem');
    const keyPath = join(dir, 'key.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', `/CN=${loopback}`, '-addext', `subjectAltName=IP:${loopback}`,
      '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
    cert = readFileSync(certPath);
    key = readFileSync(keyPath);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
  return { key, cert };
}

async function tlsProxy(t, upstream, allowedPorts) {
  const { key, cert } = loopbackCertificate();
  const port = await listen(t, https.createServer({ key, cert }, (req, res) => {
    const upstreamReq = http.request(`${upstream}${req.url}`, {
      method: req.method, headers: { ...req.headers, 'x-forwarded-proto': 'https' },
    }, upstreamRes => {
      res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      upstreamRes.pipe(res);
    });
    upstreamReq.on('error', () => res.writeHead(502).end());
    req.pipe(upstreamReq);
  }));
  allowedPorts.add(port);
  const origin = `https://${loopback}:${port}`;
  let opens = 0;
  const formPort = await listen(t, https.createServer({ key, cert }, (req, res) => {
    if (req.method !== 'GET' || req.url !== '/synthetic-contact-form' || req.headers.cookie) {
      res.writeHead(400).end();
      return;
    }
    opens++;
    res.end('synthetic contact form');
  }));
  allowedPorts.add(formPort);
  const formUrl = `https://${loopback}:${formPort}/synthetic-contact-form`;

  function requestTls(target, { method = 'GET', cookie, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = https.request(target, {
        method, ca: cert, signal: AbortSignal.timeout(5000),
        headers: { ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          const json = res.headers['content-type']?.startsWith('application/json');
          resolve({ status: res.statusCode, cookies: res.headers['set-cookie'] ?? [],
            body: json ? JSON.parse(text) : text });
        });
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }
  return {
    request(path, options) {
      const target = new URL(path, origin);
      assert.equal(target.origin, origin, 'authenticated requests must stay on the TLS origin');
      return requestTls(target, options);
    },
    formUrl,
    openForm(url) {
      assert.equal(url, formUrl);
      return requestTls(new URL(url));
    },
    opens: () => opens,
  };
}

async function verifyTcpIsolation(t) {
  const smtp = await smtpSink(t, loopbackCertificate());
  let unexpectedConnections = 0;
  const decoyPort = await listen(t, net.createServer(socket => {
    unexpectedConnections++;
    socket.destroy();
  }));
  const rejected = installTcpGuard(t, new Set([smtp.port]));
  const options = { host: loopback, port: decoyPort };
  const blocked = { code: 'OUTREACH_FIXTURE_TCP_BLOCKED' };
  const probes = [
    ['net.connect', () => net.connect(options)],
    ['net.createConnection', () => net.createConnection(decoyPort, loopback)],
    ['Socket.connect', () => new net.Socket().connect(decoyPort, loopback)],
    ['tls.connect', () => tls.connect(options)],
    ['http.request', () => http.request({ ...options, agent: false })],
    ['https.request', () => https.request({ ...options, agent: false })],
  ];
  for (const [channel, dial] of probes) {
    const before = rejected();
    assert.throws(() => {
      const connection = dial();
      connection.on('error', () => {});
      connection.destroy();
    }, blocked, channel);
    assert.equal(rejected(), before + 1, channel);
  }
  const blockedCause = error => error.cause?.code === blocked.code;
  await assert.rejects(fetch(`http://${loopback}:${decoyPort}`, { signal: AbortSignal.timeout(2000) }), blockedCause);
  assert.equal(rejected(), probes.length + 1, 'fetch');

  const transport = port => new SmtpOutreachTransport({
    OUTREACH_SMTP_HOST: loopback, OUTREACH_SMTP_PORT: port, OUTREACH_SMTP_ALLOWED_HOSTS: loopback,
    OUTREACH_SMTP_FROM_ADDRESS: 'sender@example.test', OUTREACH_SMTP_SECURE: true,
    OUTREACH_SMTP_STARTTLS: false, OUTREACH_DKIM_REQUIRED: false, OUTREACH_SMTP_TIMEOUT_MS: 2000,
    // This loopback-only control exercises the TLS dial using a synthetic self-signed certificate.
    OUTREACH_SMTP_TLS_REJECT_UNAUTHORIZED: false,
  });
  const message = { to: 'recipient@example.test', subject: 'Fixture TLS dial', body: 'Synthetic SMTP control' };
  await transport(smtp.port).send(message);
  assert.deepEqual([smtp.connections, smtp.envelopes, smtp.data], [1, 1, 1]);
  assert.deepEqual(smtp.recipients, [message.to]);
  assert.equal(rejected(), probes.length + 1, 'allowed secure SMTP');
  await assert.rejects(transport(decoyPort).send(message), blockedCause);
  assert.equal(rejected(), probes.length + 2, 'rejected secure SMTP');
  assert.equal(unexpectedConnections, 0);
}

async function startFixture(t) {
  // No local .env is loaded. Give Prisma and Nest only this run's product configuration.
  process.env.DOCKER_CONTEXT = 'default';
  const pg = startDisposablePostgres({ useTmpfs: true });
  const cleanup = [];
  t.after(async () => {
    const errors = [];
    try {
      for (const close of cleanup.reverse()) {
        try {
          await close();
        } catch (error) {
          errors.push(error);
        }
      }
    } finally {
      pg.stop();
    }
    if (errors.length) throw new AggregateError(errors, 'outreach fixture cleanup failed');
  });
  const lifetime = { after: close => cleanup.push(close) };
  const db = new PrismaClient({ datasourceUrl: pg.databaseUrl });
  lifetime.after(() => db.$disconnect());
  const smtp = await smtpSink(lifetime);
  const enginePort = await engineFixture(lifetime);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const env = {
    NODE_ENV: 'production', DATABASE_URL: pg.appDatabaseUrl, APP_DATABASE_URL: pg.appDatabaseUrl,
    // The Ops read uses the same fixture workspace catalog. No Engine DB is loaded.
    OPS_APP_DATABASE_URL: pg.appDatabaseUrl,
    SESSION_SECRET: randomBytes(32).toString('hex'), OPS_SESSION_SECRET: randomBytes(32).toString('hex'),
    ENGINE_ORIGIN: `http://${loopback}:${enginePort}`, ENGINE_JWT_KEY_ID: 'synthetic',
    ENGINE_JWT_ISSUER: 'gain-ci-fixture', ENGINE_JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    PLATFORM_AUTHORITY_MODE: 'internal_db', LEGACY_EXECUTION_BUDGET_MODE: 'bypass',
    OUTREACH_ENGINE_SERVICE_TOKEN: randomBytes(24).toString('hex'),
    OUTREACH_SEND_ENABLED: 'true', CAMPAIGN_EXECUTION_SHADOW: 'false',
    OUTREACH_SEND_WINDOW_START: '00:00', OUTREACH_SEND_WINDOW_END: '23:59',
    OUTREACH_SEND_WEEKDAYS: '1,2,3,4,5,6,7', OUTREACH_US_POSTAL_ADDRESS: 'Synthetic postal address',
    OUTREACH_SMTP_HOST: loopback, OUTREACH_SMTP_PORT: String(smtp.port), OUTREACH_SMTP_ALLOWED_HOSTS: loopback,
    OUTREACH_SMTP_STARTTLS: 'false', OUTREACH_DKIM_REQUIRED: 'false',
    OUTREACH_SMTP_FROM_ADDRESS: 'sender@example.test',
  };
  require('../dist/config/configuration.js').loadConfig(env);
  Object.assign(process.env, { NODE_ENV: env.NODE_ENV, DATABASE_URL: env.DATABASE_URL, APP_DATABASE_URL: env.APP_DATABASE_URL });

  const allowedPorts = new Set([Number(new URL(pg.databaseUrl).port), smtp.port, enginePort]);
  const externalDials = installTcpGuard(t, allowedPorts);
  function manageContext(context) {
    lifetime.after(() => context.close());
    // Both OpsModule and R4Module provide an OpsDatabase instance.
    const databases = context.get(OpsDatabase, { each: true });
    lifetime.after(() => Promise.all(databases.map(({ db }) => db.close())));
    return context;
  }
  const app = manageContext(await NestFactory.create(AppModule, { logger: false, abortOnError: false }));
  app.set('trust proxy', 'loopback');
  app.use(cookieParser());
  app.useGlobalFilters(new GlobalHttpExceptionFilter());
  await app.get(EngineTokenSigner).init();
  await app.listen(0, loopback);
  const upstream = await app.getUrl();
  allowedPorts.add(Number(new URL(upstream).port));
  async function freshWorker() {
    const context = manageContext(await NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false }));
    await context.get(EngineTokenSigner).init();
    return context.get(OutreachSenderWorker);
  }
  const proxy = await tlsProxy(lifetime, upstream, allowedPorts);
  return { db, smtp, ...proxy, freshWorker, externalDials,
    worker: app.get(OutreachSenderWorker), batches: app.get(OutreachBatchService), unsubscribe: app.get(OutreachUnsubscribeService) };
}

function beforeDispatch(t, fixture, operation, action) {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const issue = fixture.unsubscribe.issue.bind(fixture.unsubscribe);
  const spy = t.mock.method(fixture.unsubscribe, 'issue', async (...args) => {
    entered.resolve();
    await resume.promise;
    return issue(...args);
  }, { times: 1 });
  return (async () => {
    const pending = operation();
    try {
      await Promise.race([entered.promise, pending.then(() => {
        throw new Error('send finished before the final dispatch barrier');
      })]);
      await action();
    } finally {
      resume.resolve();
      spy.mock.restore();
      await pending;
    }
    return pending;
  })();
}

module.exports = { startFixture, beforeDispatch, verifyTcpIsolation };
