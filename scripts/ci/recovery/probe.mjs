import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

async function get(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(4000) });
  assert(response.ok);
  return response;
}

const [mode, target, expected] = process.argv.slice(2);
if (mode === 'web') {
  const base = `http://${target}:4020`;
  const ready = await (await get(`${base}/health/ready`)).json();
  assert.equal(ready.status, 'ok');
  assert(ready.checks.db.ok && ready.checks.engine.ok);
  const page = await get(`${base}/auth/login`);
  assert.match(page.headers.get('content-type'), /^text\/html\b/);
  assert.equal(createHash('sha256').update(Buffer.from(await page.arrayBuffer())).digest('hex'), expected);
} else if (mode === 'smtp') {
  const result = await (await get('http://smtp:8025/api/v1/messages?limit=1')).json();
  assert(Number.isSafeInteger(result.total) && result.total >= 0);
  console.log(result.total);
} else {
  throw new Error('unknown recovery probe');
}
