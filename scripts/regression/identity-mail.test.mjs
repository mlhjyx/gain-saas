import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { api, createEmployeeFixture } from './employee-postgres-fixture.mjs';

const server = new URL('../../apps/server/dist/main.js', import.meta.url);
const preload = new URL('./candidate-server-fixture.mjs', import.meta.url);
const from = 'identity@example.invalid';
const echoMarker = randomBytes(24).toString('hex');

function verificationCode(body) {
  const code = /^验证码：(\d{8})$/m.exec(body)?.[1];
  assert.ok(code, 'The captured message must contain an eight-digit code');
  return code;
}

async function captureSmtp(t) {
  const messages = [];
  const sockets = new Set();
  let rejectNext = false, connections = 0;
  const smtp = createServer(socket => {
    connections++;
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    socket.write('220 synthetic.example.invalid SMTP\r\n');
    let buffer = '', data = null, envelopeFrom, to;
    socket.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data && line === '.') {
          const mime = data.join('\r\n');
          const split = mime.indexOf('\r\n\r\n');
          const headers = mime.slice(0, split);
          const body = Buffer.from(mime.slice(split + 4), 'base64').toString('utf8');
          const rejected = rejectNext;
          messages.push({ envelopeFrom, to, headers, body, rejected });
          data = null;
          rejectNext = false;
          socket.write(rejected
            ? `550 rejected ${verificationCode(body)} ${echoMarker}\r\n`
            : '250 message accepted\r\n');
        } else if (data) {
          data.push(line);
        } else if (line.startsWith('EHLO ')) {
          socket.write('250-synthetic.example.invalid\r\n250 8BITMIME\r\n');
        } else if (line.startsWith('MAIL FROM:<')) {
          envelopeFrom = line.slice('MAIL FROM:<'.length, -1);
          socket.write('250 sender accepted\r\n');
        } else if (line.startsWith('RCPT TO:<')) {
          to = line.slice('RCPT TO:<'.length, -1);
          socket.write('250 recipient accepted\r\n');
        } else if (line === 'DATA') {
          data = [];
          socket.write('354 start mail input\r\n');
        } else if (line === 'QUIT') {
          socket.end('221 bye\r\n');
        } else {
          socket.end('500 unsupported command\r\n');
        }
      }
    });
  });
  smtp.listen(0, '127.0.0.1');
  await once(smtp, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    smtp.close();
    await once(smtp, 'close');
  });
  return {
    port: String(smtp.address().port), messages,
    rejectOnce: () => { rejectNext = true; },
    get connections() { return connections; },
  };
}

async function eventually(read, signal) {
  const deadline = Date.now() + 5_000;
  do {
    const result = await read();
    if (result) return result;
    await delay(20, undefined, { signal });
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for SMTP delivery or its database receipt');
}

async function withApp(appUrl, smtpPort, enabled, signal, visit) {
  const cwd = await mkdtemp(join(tmpdir(), 'identity-mail-'));
  try {
    await writeFile(join(cwd, '.env'), '', { flag: 'wx' });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const child = fork(fileURLToPath(server), [], {
      cwd, silent: true, execArgv: ['--import', preload.href],
      env: {
        HOME: cwd, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
        DATABASE_URL: appUrl, APP_DATABASE_URL: appUrl,
        SESSION_SECRET: randomBytes(32).toString('hex'),
        PII_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
        ENGINE_JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        ENGINE_JWT_KEY_ID: randomUUID(), ENGINE_JWT_ISSUER: 'identity-mail-test',
        ENGINE_JWT_AUDIENCE: 'global-backend', ENGINE_ORIGIN: 'http://127.0.0.1:0',
        TEMPORAL_ADDRESS: '127.0.0.1:0',
        IDENTITY_MAIL_ENABLED: String(enabled),
        IDENTITY_MAIL_SMTP_HOST: 'localhost', IDENTITY_MAIL_ALLOWED_HOSTS: 'localhost',
        IDENTITY_MAIL_SMTP_PORT: smtpPort, IDENTITY_MAIL_SMTP_STARTTLS: 'false',
        IDENTITY_MAIL_FROM_ADDRESS: from, CANDIDATE_IDENTITY_SMTP_PORT: smtpPort,
      },
    });
    const closed = once(child, 'close');
    let logs = '';
    const capture = chunk => { logs += chunk.toString(); };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    const forceStop = () => child.kill('SIGKILL');
    process.once('exit', forceStop);
    const replies = [];
    try {
      const address = await Promise.race([
        once(child, 'message', { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
          .then(([value]) => value),
        closed.then(() => { throw new Error('Identity mail test server exited before listening'); }),
      ]);
      assert.equal(address.address, '127.0.0.1');
      assert.ok(address.port > 0);
      await visit(async (path, body, cookie) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
          signal, redirect: 'error',
          ...(body && { method: 'POST', body: JSON.stringify(body) }),
          headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
        });
        const raw = await response.text();
        replies.push(raw);
        return { status: response.status, body: JSON.parse(raw), cookie: response.headers.get('set-cookie') };
      });
    } finally {
      const requested = child.kill('SIGTERM');
      const timeout = setTimeout(forceStop, 8_000);
      try {
        const [code, exitSignal] = await closed;
        if (requested) assert.ok(exitSignal === 'SIGTERM' || code === 0, 'Test server did not shut down');
      } finally {
        clearTimeout(timeout);
        process.off('exit', forceStop);
      }
    }
    return { logs, replies };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function successful(reply, status) {
  assert.equal(reply.status, status, 'Unexpected HTTP status ' + (reply.body.error?.code ?? ''));
  return reply.body.data;
}

function failure(reply, status, code) {
  assert.equal(reply.status, status);
  assert.equal(reply.body.error?.code, code);
}

test('identity SMTP availability requires its own allowlist and safe transport', () => {
  const { IdentityMailService } = api('./dist/tenant/identity-mail.service.js');
  const config = {
    NODE_ENV: 'test',
    IDENTITY_MAIL_ENABLED: true,
    IDENTITY_MAIL_SMTP_HOST: '127.0.0.1',
    IDENTITY_MAIL_SMTP_PORT: 24_684,
    IDENTITY_MAIL_SMTP_SECURE: false,
    IDENTITY_MAIL_SMTP_STARTTLS: false,
    IDENTITY_MAIL_SMTP_USER: '',
    IDENTITY_MAIL_SMTP_PASSWORD: '',
    IDENTITY_MAIL_FROM_ADDRESS: from,
    IDENTITY_MAIL_FROM_NAME: 'GainOS identity',
    IDENTITY_MAIL_ALLOWED_HOSTS: '127.0.0.1',
    OUTREACH_SMTP_HOST: '127.0.0.1',
    OUTREACH_SMTP_PORT: 24_684,
    OUTREACH_SMTP_FROM_ADDRESS: 'outreach@example.invalid',
    OUTREACH_SMTP_USER: 'synthetic-outreach-account',
    OUTREACH_SMTP_PASSWORD: echoMarker,
  };
  const available = patch => new IdentityMailService({ ...config, ...patch }).isAvailable();
  assert.equal(available({}), true);
  for (const patch of [
    { IDENTITY_MAIL_ENABLED: false },
    { IDENTITY_MAIL_SMTP_HOST: '' },
    { IDENTITY_MAIL_SMTP_PORT: undefined },
    { IDENTITY_MAIL_FROM_ADDRESS: '' },
    { IDENTITY_MAIL_FROM_ADDRESS: 'bad\r\nBcc: injected@example.invalid' },
    { IDENTITY_MAIL_ALLOWED_HOSTS: '' },
    { NODE_ENV: 'production' },
    { IDENTITY_MAIL_SMTP_USER: 'synthetic-account' },
    { IDENTITY_MAIL_SMTP_USER: 'synthetic-account', IDENTITY_MAIL_SMTP_PASSWORD: echoMarker },
    { IDENTITY_MAIL_SMTP_HOST: '10.0.0.1', IDENTITY_MAIL_ALLOWED_HOSTS: '10.0.0.1',
      IDENTITY_MAIL_SMTP_PORT: 587, IDENTITY_MAIL_SMTP_STARTTLS: true,
      IDENTITY_MAIL_SMTP_USER: 'synthetic-account', IDENTITY_MAIL_SMTP_PASSWORD: echoMarker },
  ]) assert.equal(available(patch), false);

  const publicHost = {
    IDENTITY_MAIL_SMTP_HOST: 'smtp.example.invalid', IDENTITY_MAIL_ALLOWED_HOSTS: 'smtp.example.invalid',
    IDENTITY_MAIL_SMTP_PORT: 587, IDENTITY_MAIL_SMTP_STARTTLS: true,
    IDENTITY_MAIL_SMTP_USER: 'synthetic-account', IDENTITY_MAIL_SMTP_PASSWORD: echoMarker,
  };
  assert.equal(available(publicHost), true);
  assert.equal(available({ ...publicHost, IDENTITY_MAIL_SMTP_PASSWORD: '' }), false);
  assert.equal(available({ ...publicHost, IDENTITY_MAIL_SMTP_STARTTLS: false }), false);
});

test('owner, employee and registration journeys use the isolated identity SMTP and fail closed when disabled', {
  timeout: 90_000,
}, async t => {
  const smtp = await captureSmtp(t);
  const fixture = createEmployeeFixture();
  const { appUrl } = await fixture.prepareDatabase();
  const { ws, chen } = await fixture.company({ pendingOwner: true });
  const ownerEmail = chen.userId + '@example.invalid';
  const employeeEmail = 'new-employee@example.invalid';
  const registrationEmail = 'applicant@example.invalid';
  const consumedCodes = new Set();
  const password = () => 'Aa1!' + randomBytes(12).toString('hex');
  const ownerPassword = password();
  const loginCookie = (reply) => {
    assert.equal(successful(reply, 200).workspace.id, ws);
    assert.ok(reply.cookie?.startsWith('saas_session='), 'Expected an authenticated session');
    return reply.cookie.split(';')[0];
  };

  const expectMessage = async (index, to) => {
    const mail = await eventually(() => smtp.messages[index], t.signal);
    assert.equal(mail.envelopeFrom, from);
    assert.equal(mail.to, to);
    assert.match(mail.headers, /^Content-Type: text\/plain; charset=utf-8$/m);
    return mail;
  };
  const codeFrom = mail => {
    const code = verificationCode(mail.body);
    consumedCodes.add(code);
    return code;
  };

  const { logs, replies } = await withApp(appUrl, smtp.port, true, t.signal, async call => {
    for (const route of ['owner-activation/policy', 'employee-activation/policy', 'registration-policy']) {
      assert.equal(successful(await call('auth/' + route), 200).verificationAvailable, true);
    }

    const ownerState = async () => fixture.scoped(ws, async () => {
      const [row] = await fixture.query(
        'SELECT attempt IS NULL AS cleared, code_hash IS NOT NULL AS ready FROM enterprise_owner_activation WHERE workspace_id=$1', [ws],
      );
      return row;
    });
    smtp.rejectOnce();
    assert.deepEqual(successful(await call('auth/owner-activation/code', { email: ownerEmail }), 202),
      { code: 'VERIFICATION_REQUESTED' });
    const rejected = await expectMessage(0, ownerEmail);
    assert.equal(rejected.rejected, true);
    const refusedCode = codeFrom(rejected);
    await eventually(async () => (await ownerState()).cleared, t.signal);
    failure(await call('auth/owner-activation/verify', { email: ownerEmail, code: refusedCode }), 403, 'VERIFICATION_FAILED');

    const activate = async (kind, email, index, waitForDigest, expected) => {
      const path = 'auth/' + kind + '-activation/';
      assert.deepEqual(successful(await call(path + 'code', { email }), 202), { code: 'VERIFICATION_REQUESTED' });
      const code = codeFrom(await expectMessage(index, email));
      await eventually(waitForDigest, t.signal);
      const proof = successful(await call(path + 'verify', { email, code }), 200);
      const ticket = proof.ticket;
      assert.ok(typeof ticket === 'string' && /^[A-Za-z0-9_-]{43}$/.test(ticket), 'Expected an activation ticket');
      const credential = { email, password: kind === 'owner' ? ownerPassword : password() };
      assert.deepEqual(successful(await call(path + 'complete', { ...credential, ticket }), 200), { code: expected });
      failure(await call(path + 'complete', { ...credential, ticket }), 403, 'VERIFICATION_FAILED');
      return loginCookie(await call('auth/login', credential));
    };
    const cookie = await activate('owner', ownerEmail, 1, async () => (await ownerState()).ready, 'OWNER_ACTIVATED');

    const hire = successful(await call('employees', {
      requestId: randomUUID(), email: employeeEmail, name: 'Synthetic Employee',
    }, cookie), 200);
    assert.equal(hire.notification, 'sent');
    const reminder = await expectMessage(2, employeeEmail);
    assert.match(reminder.body, /使用收到本邮件的邮箱申请验证码/);
    assert.ok(!/\d{8}/.test(reminder.body), 'The employee reminder must not include an activation code');
    const sentReceipt = await fixture.scoped(ws, () => fixture.query(
      'SELECT notification FROM employee_operation WHERE membership_id=$1 AND action=\'create\'', [hire.id],
    ));
    assert.deepEqual(sentReceipt, [{ notification: 'sent' }]);
    await activate('employee', employeeEmail, 3, async () => fixture.scoped(ws, async () => {
      const [row] = await fixture.query(
        'SELECT code_hash IS NOT NULL AS ready FROM employee_activation WHERE membership_id=$1', [hire.id],
      );
      return row?.ready;
    }), 'EMPLOYEE_ACTIVATED');

    const { reference } = successful(await call('auth/register', {
      requestId: randomUUID(), email: registrationEmail, companyName: 'Synthetic Company',
    }), 202);
    for (const [index, purpose] of [[4, 'progress'], [5, 'supplement']]) {
      const form = { reference, email: registrationEmail };
      assert.deepEqual(successful(await call('auth/registration/code', { ...form, purpose }), 202),
        { code: 'VERIFICATION_REQUESTED' });
      const registration = await expectMessage(index, registrationEmail);
      assert.ok(registration.body.includes(reference));
      const code = codeFrom(registration);
      const supplement = { requestId: randomUUID(), text: 'Synthetic supplemental information' };
      const result = successful(await call('auth/registration/' + purpose, {
        ...form, code, ...(purpose === 'supplement' && supplement),
      }), 200);
      assert.equal(result.reference, reference);
      assert.equal(result.supplementCount, purpose === 'supplement' ? 1 : 0);
    }
  });
  assert.equal(smtp.messages.length, 6);
  assert.match(logs, /Identity mail failed \(owner-activation\)/);
  assert.match(logs, /Identity mail accepted \(employee-reminder\)/);
  for (const value of [...consumedCodes, echoMarker, ownerEmail, employeeEmail, registrationEmail]) {
    assert.ok(!logs.includes(value), 'Identity mail logs must omit reply text, recipient addresses and credentials');
  }
  for (const value of [...consumedCodes, echoMarker]) {
    assert.ok(replies.every(reply => !reply.includes(value)), 'API responses must omit verification codes and SMTP reply text');
  }

  const enabledConnections = smtp.connections;
  await withApp(appUrl, smtp.port, false, t.signal, async call => {
    for (const kind of ['owner-activation', 'employee-activation']) {
      assert.equal(successful(await call('auth/' + kind + '/policy'), 200).verificationAvailable, false);
      for (const action of ['code', 'verify', 'complete']) {
        failure(await call('auth/' + kind + '/' + action, { email: ownerEmail }), 503, 'VERIFICATION_UNAVAILABLE');
      }
    }
    assert.equal(successful(await call('auth/registration-policy'), 200).verificationAvailable, false);
    for (const action of ['code', 'progress', 'supplement']) {
      failure(await call('auth/registration/' + action, {}), 503, 'VERIFICATION_UNAVAILABLE');
    }
    const cookie = loginCookie(await call('auth/login', { email: ownerEmail, password: ownerPassword }));
    const employee = successful(await call('employees', {
      requestId: randomUUID(), email: 'offline-employee@example.invalid', name: 'Offline Employee',
    }, cookie), 200);
    assert.equal(employee.notification, 'unavailable');
    failure(await call('employees/' + employee.id + '/resend', { requestId: randomUUID() }, cookie),
      503, 'VERIFICATION_UNAVAILABLE');
  });
  assert.equal(smtp.connections, enabledConnections, 'Disabled identity mail must not connect to SMTP');
});
