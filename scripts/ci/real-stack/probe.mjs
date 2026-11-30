import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { pathToFileURL } from 'node:url';

const requiredComponents = [
  'database', 'migration', 'temporal_control_plane', 'worker', 'platform_worker',
  'outbox_relay', 'api_runtime', 'storage', 'generic_artifact_storage', 'redis',
  'model_gateway', 'renderer', 'browser', 'budget_grant_verification', 'auth_jwks',
  'admission',
];

export function engineReady(http, data) {
  return http === 200 && data?.status === 'ready' &&
    requiredComponents.every(name => data.components?.[name]?.status === 'ok') &&
    Object.values(data.components).every(component => component?.status === 'ok');
}

export function pollerPresent(pollers, subject, now = Date.now()) {
  return Array.isArray(pollers) && pollers.some(({ identity, lastAccessTime }) => {
    const seconds = typeof lastAccessTime === 'object' && lastAccessTime !== null
      ? Number(lastAccessTime.seconds) * 1000 + Number(lastAccessTime.nanos ?? 0) / 1e6
      : Date.parse(lastAccessTime);
    return typeof identity === 'string' && identity.startsWith(subject + ':') &&
      Number.isFinite(seconds) && seconds >= now - 120_000 && seconds <= now + 5_000;
  });
}

function tcp(host, port, smtp = false) {
  return new Promise(resolve => {
    const socket = connect(port, host);
    const finish = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(1500);
    if (smtp) socket.once('data', data => finish(/^220[ -]/.test(data.toString())));
    else socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function fetchLocal(url) {
  return fetch(url, { redirect: 'error', signal: AbortSignal.timeout(4000) });
}

async function main([mode, target, extra]) {
  switch (mode) {
    case 'network': {
      const route = readFileSync('/proc/net/route', 'utf8');
      const v6 = readFileSync('/proc/net/ipv6_route', 'utf8');
      const defaultRoute = /^\S+\s+00000000\s/m.test(route) ||
        /^0{32}\s+00\s+.*\s(?!lo$)\S+$/m.test(v6);
      const outside = await tcp(target, 8080);
      const smtp = await tcp('smtp', 1025, true);
      const fixed = await fetchLocal('https://identity:4443/fixture')
        .then(async response => response.ok && await response.text() === 'gain-ci-fixture', () => false);
      console.log(JSON.stringify({ defaultRoute, outside, smtp, fixed }));
      assert(!defaultRoute && !outside && smtp && fixed);
      break;
    }
    case 'http': {
      const response = await fetchLocal(target);
      assert(response.ok);
      if (extra) assert.equal(await response.text(), extra);
      break;
    }
    case 'expired':
      await assert.rejects(() => fetchLocal(target), error => error.cause?.code === 'CERT_HAS_EXPIRED');
      break;
    case 'web': {
      const response = await fetchLocal(target);
      assert(response.ok && /^text\/html\b/.test(response.headers.get('content-type')));
      assert.match(await response.text(), /<script\b[^>]*src=/u);
      break;
    }
    case 'saas': {
      const response = await fetchLocal(target);
      assert(response.ok);
      assert.equal((await response.json()).status, 'ok');
      break;
    }
    case 'session': {
      const base = 'https://identity:4443/api/auth';
      const credential = { email: 'ci-user@example.invalid', password: process.env.FIXTURE_PASSWORD };
      const post = (route, body) => fetch(base + route, {
        method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const register = await post('/register', { ...credential, companyName: 'CI Synthetic Workspace' });
      assert.equal(register.status, 200);
      const workspace = (await register.json()).data.workspace.id;
      assert.match(workspace, /^[a-f0-9-]{36}$/);
      assert.equal((await fetchLocal(base + '/session')).status, 401);
      const login = await post('/login', credential);
      assert.equal(login.status, 200);
      const cookie = login.headers.getSetCookie().find(value => /;\s*Secure(?:;|$)/i.test(value));
      assert(cookie && /;\s*HttpOnly(?:;|$)/i.test(cookie));
      const session = await fetch(base + '/session', {
        headers: { cookie: cookie.split(';')[0] }, signal: AbortSignal.timeout(4000), redirect: 'error',
      });
      assert.equal(session.status, 200);
      const data = (await session.json()).data;
      assert.equal(data.workspace.id, workspace);
      assert.equal(data.workspace.role, 'admin');
      console.log(workspace);
      break;
    }
    case 'engine': {
      const response = await fetchLocal(target);
      const data = await response.json();
      const http = response.status;
      const ready = engineReady(http, data);
      console.log(JSON.stringify({
        http, ready,
        components: Object.fromEntries(requiredComponents.map(name => {
          const value = data.components?.[name];
          return [name, {
            status: ['ok', 'failed', 'not_proven', 'optional'].includes(value?.status) ? value.status : 'unknown',
            code: typeof value?.code === 'string' && /^[A-Z][A-Z0-9_]{3,74}$/.test(value.code) ? value.code : undefined,
          }];
        })),
      }));
      assert(ready);
      break;
    }
    default:
      throw new Error('unknown probe');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch(() => { process.exitCode = 1; });
}
