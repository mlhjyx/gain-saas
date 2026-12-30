#!/usr/bin/env node
/**
 * G4 实时连接压测与验收脚本（BroadcastChannel + navigator.locks 单轨 SSE 总线）。
 *
 * 校验 5 项硬门槛：
 *   1) 5 个同源 Tab 并发（含 2 个沟通页订阅 channels）：实时并发 SSE 连接恒 <= 2（workbench <= 1, channels <= 1）；
 *   2) 连续强杀 3 次 Leader Tab：新 Leader 接管并重建 SSE 耗时均 <= 1000ms，峰值并发仍 <= 2；
 *   3) 全部 Tab 关闭后 <= 3000ms 内服务端活跃 SSE 连接数归零；
 *   4) 公开壳（/login）与 identityOnly 受限壳（/restricted/projects）恒 0 SSE 连接；
 *   5) 服务端返回 429 SSE_CONNECTION_LIMIT 时立即停止暴力重连并切入 degraded-polling（30s 可见性轮询）。
 *
 * 使用方式：
 *   # 默认连接已启动的 web-next 预览服务（通过内置观测代理统计真实 SSE 连接数）
 *   BASE_URL=http://127.0.0.1:4173 node apps/web-next/scripts/verify-sse-g4.mjs
 *
 *   # 可选环境变量：
 *   #   WORKSPACE_ID=ws-g4-verify        模拟/测试空间 ID
 *   #   HEADLESS=true                    是否无头运行 Playwright（默认 true）
 *   #   TAKEOVER_LIMIT_MS=1000           Leader 强杀接管上限（ms）
 *   #   ZERO_LIMIT_MS=3000               全关归零上限（ms）
 */

import http from 'node:http';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const UPSTREAM_ORIGIN = (process.env.BASE_URL ?? 'http://127.0.0.1:4173').replace(/\/$/, '');
const WORKSPACE_ID = process.env.WORKSPACE_ID ?? '00000000-0000-4000-8000-000000000001';
const HEADLESS = process.env.HEADLESS !== 'false';
const TAKEOVER_LIMIT_MS = Number(process.env.TAKEOVER_LIMIT_MS ?? 1_000);
const ZERO_LIMIT_MS = Number(process.env.ZERO_LIMIT_MS ?? 3_000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs, intervalMs = 25) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() <= deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(intervalMs);
  }
  return null;
}

/**
 * 本地透明观测代理：
 * - 将页面静态资源与前端路由透传给 UPSTREAM_ORIGIN（老周启好的 web-next 预览服）；
 * - 精准拦截 /api/v1/events/stream 与 /api/channels/events，维护真实活跃 TCP/HTTP SSE 集合与峰值统计；
 * - 支持在测试阶段切换 session 模式（normal / identityOnly / public）与注入 429 SSE_CONNECTION_LIMIT。
 */
function createSseProbeProxy() {
  const activeStreams = new Map(); // id -> { kind, res, openedAt }
  let seq = 0;
  let peakTotal = 0;
  let peakWorkbench = 0;
  let peakChannels = 0;
  let totalOpenedCount = 0;
  let mode = 'normal'; // 'normal' | 'identityOnly' | 'public'
  let force429 = false;
  let force429Hits = 0;

  const stats = () => {
    let workbench = 0;
    let channels = 0;
    for (const item of activeStreams.values()) {
      if (item.kind === 'workbench') workbench += 1;
      else channels += 1;
    }
    return {
      activeTotal: activeStreams.size,
      activeWorkbench: workbench,
      activeChannels: channels,
      peakTotal,
      peakWorkbench,
      peakChannels,
      totalOpenedCount,
      force429Hits,
    };
  };

  const resetCounters = () => {
    peakTotal = activeStreams.size;
    peakWorkbench = [...activeStreams.values()].filter((s) => s.kind === 'workbench').length;
    peakChannels = [...activeStreams.values()].filter((s) => s.kind === 'channels').length;
    totalOpenedCount = 0;
    force429Hits = 0;
  };

  const handleSse = (kind, req, res) => {
    totalOpenedCount += 1;
    if (force429) {
      force429Hits += 1;
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: { code: 'SSE_CONNECTION_LIMIT', message: '当前工作空间实时连接数已达上限' },
        }),
      );
      return;
    }

    const id = ++seq;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    res.write(
      `id: hb-${id}\nevent: heartbeat\ndata: ${JSON.stringify({
        id: `hb-${id}`,
        type: 'heartbeat',
        workspaceId: WORKSPACE_ID,
        occurredAt: new Date().toISOString(),
        data: { connected: true },
      })}\n\n`,
    );

    activeStreams.set(id, { kind, res, openedAt: performance.now() });
    const current = stats();
    peakTotal = Math.max(peakTotal, current.activeTotal);
    peakWorkbench = Math.max(peakWorkbench, current.activeWorkbench);
    peakChannels = Math.max(peakChannels, current.activeChannels);

    const cleanup = () => {
      activeStreams.delete(id);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  };

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];

    if (urlPath === '/api/v1/events/stream') {
      handleSse('workbench', req, res);
      return;
    }
    if (urlPath === '/api/channels/events') {
      handleSse('channels', req, res);
      return;
    }
    if (urlPath === '/api/auth/session') {
      if (mode === 'public') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'AUTH_REQUIRED', message: '未登录' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          data: {
            user: { id: '00000000-0000-4000-8000-0000000000aa', email: 'g4@gainos.test' },
            workspace:
              mode === 'identityOnly'
                ? {
                    id: WORKSPACE_ID,
                    role: 'member',
                    identityOnly: true,
                    position: 'sales',
                    canManageEmployees: false,
                  }
                : { id: WORKSPACE_ID, role: 'admin' },
            workspaces: [{ id: WORKSPACE_ID, name: 'G4 Test Workspace', role: mode === 'identityOnly' ? 'member' : 'admin' }],
          },
        }),
      );
      return;
    }
    if (urlPath === '/api/workspace/context') {
      if (mode === 'identityOnly') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'COMPANY_ACCESS_PENDING', message: '受限壳禁止访问' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            user: { id: '00000000-0000-4000-8000-0000000000aa', email: 'g4@gainos.test' },
            workspace: { id: WORKSPACE_ID, name: 'G4 Test Workspace', role: 'admin' },
            onboarding: { complete: true, companyId: '00000000-0000-4000-8000-0000000000bb' },
            allowedActions: ['acquisition.run'],
          },
        }),
      );
      return;
    }
    if (urlPath.startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }

    // 透传预览站 HTML / JS / CSS
    try {
      const upstream = await fetch(`${UPSTREAM_ORIGIN}${req.url ?? '/'}`, {
        method: req.method,
        headers: { Accept: req.headers.accept ?? '*/*' },
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      const headers = {};
      upstream.headers.forEach((v, k) => {
        if (!['content-encoding', 'transfer-encoding', 'content-length'].includes(k.toLowerCase())) {
          headers[k] = v;
        }
      });
      res.writeHead(upstream.status, headers);
      res.end(buf);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Upstream preview server unreachable at ${UPSTREAM_ORIGIN}: ${err.message}`);
    }
  });

  return {
    server,
    stats,
    resetCounters,
    setMode(next) {
      mode = next;
    },
    setForce429(enabled) {
      force429 = enabled;
    },
    closeAllStreams() {
      for (const item of activeStreams.values()) {
        try {
          item.res.end();
        } catch {
          // ignore
        }
      }
      activeStreams.clear();
    },
  };
}

async function getBusSnapshot(page) {
  return page.evaluate(() => window.__GAINOS_SSE_BUS__?.getSnapshot?.() ?? null);
}

async function ensureBusStarted(page, opts) {
  await page.evaluate((payload) => {
    window.__GAINOS_SSE_BUS__?.start?.(payload);
  }, opts);
}

async function run() {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    try {
      const require = createRequire(import.meta.url);
      playwright = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
    } catch {
      console.error('[G4] 未找到 playwright 依赖，请待依赖安装完成后运行（或设置 NODE_PATH/PLAYWRIGHT_MODULE）。');
      process.exit(2);
    }
  }

  // 预检预览服务是否已启动
  try {
    const ping = await fetch(UPSTREAM_ORIGIN);
    if (!ping.ok && ping.status >= 500) throw new Error(`HTTP ${ping.status}`);
  } catch (err) {
    console.error(`[G4] 预览服务不可达 (${UPSTREAM_ORIGIN})：${err.message}`);
    process.exit(2);
  }

  const proxy = createSseProbeProxy();
  await new Promise((resolve) => proxy.server.listen(0, '127.0.0.1', resolve));
  const { port } = proxy.server.address();
  const proxyOrigin = `http://127.0.0.1:${port}`;

  const browser = await playwright.chromium.launch({
    headless: HEADLESS,
    ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}),
  });
  const report = {
    upstream: UPSTREAM_ORIGIN,
    proxyOrigin,
    checks: {},
    passed: false,
  };

  try {
    // ── Check 1: 5 Tab 同源并发（含 2 个 Tab 订阅 channels）恒 <= 2 ──
    proxy.setMode('normal');
    proxy.setForce429(false);
    proxy.resetCounters();

    const ctx = await browser.newContext();
    const pages = [];
    for (let i = 0; i < 5; i += 1) {
      const page = await ctx.newPage();
      await page.goto(`${proxyOrigin}${i < 2 ? '/inbox' : '/today'}`, { waitUntil: 'domcontentloaded' });
      await ensureBusStarted(page, { authenticated: true, identityOnly: false, workspaceId: WORKSPACE_ID });
      if (i < 2) {
        await page.evaluate(() => {
          window.__g4ReleaseChannels = window.__GAINOS_SSE_BUS__?.acquireChannelsStream?.();
        });
      }
      pages.push(page);
    }

    const stabilized = await waitFor(async () => {
      const s = proxy.stats();
      return s.activeWorkbench === 1 && s.activeChannels === 1;
    }, 5_000);

    await sleep(600);
    const c1 = proxy.stats();
    report.checks.fiveTabsConcurrent = {
      pass: Boolean(stabilized) && c1.peakTotal <= 2 && c1.activeWorkbench === 1 && c1.activeChannels === 1,
      ...c1,
    };

    // ── Check 2: 强杀 3 次 Leader，新 Leader 接管 <= 1000ms，峰值恒 <= 2 ──
    const takeoverResults = [];
    for (let round = 1; round <= 3; round += 1) {
      let leaderIdx = -1;
      for (let i = 0; i < pages.length; i += 1) {
        const snap = await getBusSnapshot(pages[i]);
        if (snap?.role === 'leader') {
          leaderIdx = i;
          break;
        }
      }
      if (leaderIdx === -1) {
        takeoverResults.push({ round, pass: false, reason: 'no_leader_found' });
        break;
      }

      const leaderPage = pages.splice(leaderIdx, 1)[0];
      const t0 = performance.now();
      await leaderPage.close();

      const newLeader = await waitFor(async () => {
        for (const p of pages) {
          const snap = await getBusSnapshot(p);
          if (snap?.role === 'leader' && snap.state === 'connected') return snap;
        }
        return null;
      }, TAKEOVER_LIMIT_MS + 1_500);

      const elapsedMs = Math.round(performance.now() - t0);
      const s = proxy.stats();
      takeoverResults.push({
        round,
        elapsedMs,
        newLeaderTabId: newLeader?.tabId ?? null,
        peakTotal: s.peakTotal,
        activeTotal: s.activeTotal,
        pass: Boolean(newLeader) && elapsedMs <= TAKEOVER_LIMIT_MS && s.peakTotal <= 2,
      });
    }
    report.checks.leaderKillTakeover = {
      pass: takeoverResults.length === 3 && takeoverResults.every((r) => r.pass),
      limitMs: TAKEOVER_LIMIT_MS,
      rounds: takeoverResults,
    };

    // ── Check 3: 全关 Tab 后 <= 3000ms 连接归零 ──
    const closeStart = performance.now();
    await Promise.all(pages.map((p) => p.close()));
    const zeroed = await waitFor(() => proxy.stats().activeTotal === 0, ZERO_LIMIT_MS + 1_000);
    const zeroElapsedMs = Math.round(performance.now() - closeStart);
    await ctx.close();

    report.checks.zeroAfterAllClosed = {
      pass: Boolean(zeroed) && zeroElapsedMs <= ZERO_LIMIT_MS,
      elapsedMs: zeroElapsedMs,
      limitMs: ZERO_LIMIT_MS,
      remaining: proxy.stats().activeTotal,
    };

    // ── Check 4: 公开壳（/login）与 identityOnly 受限壳（/restricted/projects）强制 0 连接 ──
    proxy.setMode('public');
    proxy.resetCounters();
    const pubCtx = await browser.newContext();
    const pubPage = await pubCtx.newPage();
    await pubPage.goto(`${proxyOrigin}/login`, { waitUntil: 'domcontentloaded' });
    await ensureBusStarted(pubPage, { authenticated: false, identityOnly: false, workspaceId: null });
    await sleep(500);
    const pubStats = proxy.stats();
    await pubCtx.close();

    proxy.setMode('identityOnly');
    proxy.resetCounters();
    const resCtx = await browser.newContext();
    const resPage = await resCtx.newPage();
    await resPage.goto(`${proxyOrigin}/restricted/projects`, { waitUntil: 'domcontentloaded' });
    await ensureBusStarted(resPage, { authenticated: true, identityOnly: true, workspaceId: WORKSPACE_ID });
    await sleep(500);
    const restrictedStats = proxy.stats();
    await resCtx.close();

    report.checks.zeroInPublicAndRestrictedShells = {
      pass:
        pubStats.totalOpenedCount === 0 &&
        pubStats.activeTotal === 0 &&
        restrictedStats.totalOpenedCount === 0 &&
        restrictedStats.activeTotal === 0,
      publicOpened: pubStats.totalOpenedCount,
      restrictedOpened: restrictedStats.totalOpenedCount,
    };

    // ── Check 5: 429 SSE_CONNECTION_LIMIT 立即停连退化 30s 可见性轮询 ──
    proxy.setMode('normal');
    proxy.setForce429(true);
    proxy.resetCounters();
    const degCtx = await browser.newContext();
    const degPage = await degCtx.newPage();
    await degPage.goto(`${proxyOrigin}/today`, { waitUntil: 'domcontentloaded' });
    await ensureBusStarted(degPage, { authenticated: true, identityOnly: false, workspaceId: WORKSPACE_ID });
    const degradedSnap = await waitFor(async () => {
      const snap = await getBusSnapshot(degPage);
      return snap?.degradedPolling ? snap : null;
    }, 3_000);
    await sleep(1_500);
    const degStats = proxy.stats();
    await degCtx.close();

    report.checks.degradeOn429 = {
      pass: Boolean(degradedSnap?.degradedPolling) && degStats.force429Hits <= 2 && degStats.activeTotal === 0,
      state: degradedSnap?.state ?? null,
      force429Hits: degStats.force429Hits,
    };

    report.passed = Object.values(report.checks).every((c) => c.pass);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.passed ? 0 : 1;
  } finally {
    proxy.closeAllStreams();
    await browser.close();
    await new Promise((resolve) => proxy.server.close(resolve));
  }
}

run().catch((err) => {
  console.error('[G4] 运行异常:', err);
  process.exit(1);
});
