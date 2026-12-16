#!/usr/bin/env node
/**
 * 引擎侧对接验签(engine-integration.md §4 的自动化部分)。
 * 以 xin 身份运行:node /global/gain-saas/deploy/verify-engine-integration.mjs
 *
 * 覆盖:JWKS(经 https 回环端点)不含私钥 → SaaS 铸造三种角色的 token → 引擎接受
 * (JWKS 验签 + iss/aud + workspace claim + role→scope 映射)。
 * 不覆盖:浏览器 cookie 会话与完整 UI 链路(§4 仍需人工点一次)。
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const require = createRequire('/global/gain-saas/apps/server/package.json');
const { SignJWT, importPKCS8 } = await import(pathToFileURL(require.resolve('jose')).href);

const URL_BASE = process.env.GAIN_SAAS_URL ?? 'http://127.0.0.1:4020';
const ENGINE = process.env.ENGINE_ORIGIN ?? 'http://127.0.0.1:3000';
const CA_PATH = process.env.GAIN_SAAS_JWKS_CA ?? '/global/gain-saas/deploy/tls/ca.pem';

require('dotenv').config({ path: '/global/gain-saas/.env', quiet: true });
const privateKey = await importPKCS8(process.env.ENGINE_JWT_PRIVATE_KEY, 'RS256');
const issuer = process.env.ENGINE_JWT_ISSUER ?? 'https://127.0.0.1:18446';
const audience = process.env.ENGINE_JWT_AUDIENCE ?? 'global-backend';
const kid = process.env.ENGINE_JWT_KEY_ID ?? '';
const jwksUrl = new URL('/.well-known/jwks.json', issuer).href;

const results = [];
function report(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function getJson(url, caPath) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'https:' ? https : http;
    const options = { timeout: 10_000 };
    if (parsed.protocol === 'https:' && caPath && fs.existsSync(caPath)) {
      options.ca = fs.readFileSync(caPath);
    }
    const request = client.get(url, options, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) });
        } catch {
          reject(new Error(`HTTP ${response.statusCode} 非 JSON`));
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', reject);
  });
}

async function mint(role, workspaceId) {
  const now = Math.floor(Date.now() / 1000);
  // saas-outreach-reader 是后台发送作业的服务身份：引擎要求 service_kind=outreach_send、sub 为 UUID（与 engine-token.signer.ts 的 mintDncReader 一致）。
  const isDncReader = role === 'saas-outreach-reader';
  const claims = isDncReader
    ? { workspace: workspaceId, roles: [role], service_kind: 'outreach_send' }
    : { workspace: workspaceId, roles: [role] };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(isDncReader ? crypto.randomUUID() : role)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(privateKey);
}

async function call(role, path, workspaceId, init = {}) {
  const token = await mint(role, workspaceId);
  const headers = { authorization: `Bearer ${token}` };
  let body;
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  const response = await fetch(`${ENGINE}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text.slice(0, 200); }
  return { status: response.status, body: parsed };
}

// EngineTokenSigner.publicJwks publishes these fields. During rotation the
// active signing key can be anywhere, and each advertised key must be public.
const PUBLIC_JWK_MEMBERS = new Set(['kty', 'n', 'e', 'kid', 'alg', 'use']);

function matchesSigningContract(response) {
  const keys = response.body?.keys;
  if (response.status !== 200 || !Array.isArray(keys) || !keys.length) return false;
  const ids = new Set();
  for (const key of keys) {
    if (!key || typeof key !== 'object' || Array.isArray(key) ||
        Object.keys(key).some(field => !PUBLIC_JWK_MEMBERS.has(field)) ||
        key.kty !== 'RSA' || key.alg !== 'RS256' || key.use !== 'sig' ||
        ![key.kid, key.n, key.e].every(value => typeof value === 'string' && value.trim()) ||
        ids.has(key.kid)) return false;
    ids.add(key.kid);
  }
  return ids.has(kid);
}

for (const [name, url, ca] of [
  ['SaaS 本地 JWKS', `${URL_BASE}/.well-known/jwks.json`],
  ['引擎视角 JWKS', jwksUrl, CA_PATH],
]) {
  try {
    const response = await getJson(url, ca);
    report(name, matchesSigningContract(response), `HTTP ${response.status}，检查全部公钥字段与当前签发标识`);
  } catch {
    report(name, false, '无法读取公钥清单');
  }
}

// 2. 取一个已登记、启用的 workspace(事件消费凭据按 workspace 签发)
let workspaceId = process.env.WORKSPACE_ID;
if (!workspaceId) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const row = await client.query('SELECT workspace_id::text FROM workspace_registry WHERE enabled ORDER BY updated_at DESC LIMIT 1');
    workspaceId = row.rows[0]?.workspace_id;
  } finally {
    await client.end();
  }
}
report('找到已登记的 workspace', Boolean(workspaceId), workspaceId ?? '先跑 pnpm bootstrap:backfill');

if (workspaceId) {
  // 3. 三种角色的引擎调用(200 即同时证明 JWKS/iss/aud/workspace claim/scope 映射全通)
  const consumer = await call('saas-event-consumer', '/api/v1/events?limit=1', workspaceId);
  report('saas-event-consumer 拉取事件', consumer.status === 200,
    `HTTP ${consumer.status}${consumer.body?.error ? ` ${consumer.body.error.code}` : ''}`);

  const admin = await call('saas-admin', '/api/v1/leads?limit=1', workspaceId);
  report('saas-admin 读取线索列表', admin.status === 200,
    `HTTP ${admin.status}${admin.body?.error ? ` ${admin.body.error.code}` : ''}`);

  const member = await call('saas-member', '/api/v1/companies?limit=1', workspaceId);
  report('saas-member 读取公司列表', member.status === 200,
    `HTTP ${member.status}${member.body?.error ? ` ${member.body.error.code}` : ''}`);

  const memberAck = await call('saas-member', '/api/v1/events?limit=1', workspaceId);
  report('saas-member 无 personal-data:read(应被拒)', memberAck.status === 403,
    `HTTP ${memberAck.status} ${memberAck.body?.error?.code ?? ''}`);

  const memberDnc = await call('saas-member', '/api/v1/outreach/dnc/check', workspaceId, {
    method: 'POST',
    body: { emails: ['verify-probe@example.invalid'] },
  });
  report('saas-member 以 outreach:dnc:read 只读查询禁联', memberDnc.status === 200,
    `HTTP ${memberDnc.status}${memberDnc.body?.error ? ` ${memberDnc.body.error.code}` : ''}`);

  const readerDnc = await call('saas-outreach-reader', '/api/v1/outreach/dnc/check', workspaceId, {
    method: 'POST',
    body: { emails: ['verify-probe@example.invalid'] },
  });
  report('saas-outreach-reader 以 outreach:dnc:read 只读查询禁联', readerDnc.status === 200,
    `HTTP ${readerDnc.status}${readerDnc.body?.error ? ` ${readerDnc.body.error.code}` : ''}`);

  const readerWrite = await call('saas-outreach-reader', '/api/v1/outreach/dnc/workspace/suppress', workspaceId, {
    method: 'POST',
    body: { type: 'email', value: 'verify-probe@example.invalid' },
  });
  report('saas-outreach-reader 写入禁联应被拒', readerWrite.status === 403,
    `HTTP ${readerWrite.status} ${readerWrite.body?.error?.code ?? ''}`);

  // M4: saas-admin 的窄 scope contact-discovery:read 必须能读 canonical 公司详情；
  // 该断言在引擎发布 scope 并应用 role map 后才应转绿。
  const adminCompanies = await call('saas-admin', '/api/v1/canonical-companies?limit=1', workspaceId);
  const companyId = adminCompanies.body?.data?.[0]?.id;
  if (companyId) {
    const detail = await call('saas-admin', `/api/v1/canonical-companies/${companyId}`, workspaceId);
    report('saas-admin 以 contact-discovery:read 读取公司详情', detail.status === 200,
      `HTTP ${detail.status}${detail.body?.error ? ` ${detail.body.error.code}` : ''}`);
  } else {
    report('saas-admin 联系人详情（跳过：workspace 无 canonical 公司）', adminCompanies.status === 200,
      `HTTP ${adminCompanies.status}`);
  }
}

// 4. 引擎 readiness 和身份 JWKS
try {
  const ready = await fetch(`${ENGINE}/api/v1/health/ready`, { signal: AbortSignal.timeout(10_000) });
  const body = await ready.json().catch(() => ({}));
  const components = body.components ?? {};
  report('引擎 readiness', ready.ok && body.status === 'ready' && components.auth_jwks?.status === 'ok',
    `auth_jwks=${components.auth_jwks?.status}`);
} catch (error) {
  report('引擎 readiness', false, error.message);
}

// 5. SaaS 侧健康与事件消费开关
const health = await fetch(`${URL_BASE}/health/ready`, { signal: AbortSignal.timeout(10_000) });
const healthBody = await health.json().catch(() => ({}));
report('SaaS /health/ready', health.ok && healthBody?.status === 'ok', `engine=${healthBody?.checks?.engine?.ok}`);
console.log(`${healthBody?.capabilities?.event_consumer ? 'ℹ' : 'ℹ'} EVENT_CONSUMER_ENABLED=${
  healthBody?.capabilities?.event_consumer === true ? 'true(worker 正在消费)' : 'false(引擎配置生效后再开,见文档 §3)'
}`);

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length === 0 ? 0 : 1);
