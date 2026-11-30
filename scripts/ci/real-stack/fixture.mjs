import { createPublicKey, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

const read = name => readFileSync('/secrets/' + name);
const key = read('issuer.key');
const issuer = 'https://identity:4443';
const machineIssuer = 'https://growthos.example/temporal-runtime';
const machineAudience = 'global-backend:platform-temporal-test';
const kid = 'ci-issuer';
const jwks = { keys: [{ ...createPublicKey(key).export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] };
const profiles = {
  'temporal-customer-client': ['task4c-customer-client', 'default:read', 'default:write'],
  'temporal-customer-worker': ['task4c-customer-worker', 'default:worker'],
  'temporal-platform-worker': ['task4c-backend-worker', 'platform-automation:worker'],
};

function token(type, claims, age) {
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = encode({ alg: 'RS256', kid, typ: type }) + '.' +
    encode({ iat: now, nbf: now, exp: now + age, jti: randomUUID(), ...claims });
  return { jwt: input + '.' + sign('RSA-SHA256', Buffer.from(input), key).toString('base64url'), now };
}

async function jsonRequest(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1024) throw new Error('oversized fixture request');
  }
  return JSON.parse(body);
}

if (process.argv[2] === 'admin') {
  console.log(token('JWT', {
    aud: machineAudience, sub: 'task4c-provision-admin', permissions: ['temporal-system:admin'],
  }, 1200).jwt);
} else if (process.argv[2] === 'grant') {
  console.log(token('site-build-budget-grant+jwt', {
    iss: issuer, aud: 'global-backend:site-builder-budget',
    schema_version: 'site-builder-budget-grant/v1',
    purpose: 'site_builder.build_run', operation: 'intake',
    workspace_id: process.env.FIXTURE_WORKSPACE, request_sha256: 'a'.repeat(64),
    currency: 'USD', unit: 'microusd', cap_microusd: '1',
  }, 180).jwt);
} else {
  createServer({
    key: read('tls.key'), cert: read('tls.crt'), ca: read('ca.crt'),
    requestCert: true, rejectUnauthorized: false,
  }, async (req, res) => {
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    try {
      if (req.method === 'POST' && req.url === '/api/internal/v1/platform-machine-tokens') {
        const { profile, nonce } = await jsonRequest(req);
        const [subject, ...permissions] = Object.hasOwn(profiles, profile) ? profiles[profile] : [];
        if (!subject || !req.socket.authorized || req.socket.getPeerCertificate().subject?.CN !== subject ||
          typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) return json(403, {});
        const { jwt, now } = token('temporal-runtime+jwt', {
          iss: machineIssuer, aud: machineAudience, sub: subject, profile, permissions,
        }, 300);
        return json(200, {
          schemaVersion: 'platform-machine-token/v1', profile, nonce, subject,
          issuedAt: now, expiresAt: now + 300,
          configurationRevision: process.env.FIXTURE_REVISION, token: jwt,
        });
      }
      const authPath = req.method === 'POST' && ['/api/auth/register', '/api/auth/login'].includes(req.url) ||
        req.method === 'GET' && req.url === '/api/auth/session';
      if (authPath) {
        const body = req.method === 'POST' ? JSON.stringify(await jsonRequest(req)) : undefined;
        const reply = await fetch('http://saas-api:4020' + req.url, {
          method: req.method, body, signal: AbortSignal.timeout(4000), redirect: 'error',
          headers: { 'content-type': 'application/json', cookie: req.headers.cookie ?? '' },
        });
        res.setHeader('content-type', 'application/json');
        for (const cookie of reply.headers.getSetCookie()) res.appendHeader('set-cookie', cookie);
        const payload = await reply.text();
        return res.writeHead(reply.status).end(payload);
      }
      if (req.method === 'GET') {
        if (req.url === '/fixture') return res.writeHead(200).end('gain-ci-fixture');
        if (req.url === '/observe/fake-ready') return json(200, { status: 'ready' });
        if (req.url === '/issuer/jwks.json') return json(200, jwks);
        if (req.url === '/v1/models' && req.headers.authorization === 'Bearer ' + process.env.FIXTURE_MODEL_CREDENTIAL) {
          return json(200, { data: [{ id: 'deepseek-v4-pro' }] });
        }
        if (req.url === '/.well-known/jwks.json' || req.url === '/auth/login') {
          const reply = await fetch('http://saas-api:4020' + req.url, { signal: AbortSignal.timeout(2500), redirect: 'error' });
          const contentType = reply.headers.get('content-type') ?? 'application/octet-stream';
          const payload = await reply.text();
          return res.writeHead(reply.status, { 'Content-Type': contentType }).end(payload);
        }
      }
      return json(404, {});
    } catch {
      return json(503, {});
    }
  }).listen(4443, '0.0.0.0');
}
