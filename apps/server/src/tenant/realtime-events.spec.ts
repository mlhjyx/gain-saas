import { EventEmitter } from 'node:events';
import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/configuration.js';
import { RealtimeEventsController } from './realtime-events.controller.js';
import { RealtimeEventsService } from './realtime-events.service.js';
import { TenantGuard } from './tenant.guard.js';

const WS_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WS_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

class FakeSseResponse extends EventEmitter {
  statusCode = 200;
  headers = new Map<string, string>();
  chunks: string[] = [];
  jsonBody: unknown = null;
  writableEnded = false;
  destroyed = false;
  flushed = false;

  status(code: number) {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: string) {
    this.headers.set(name.toLowerCase(), value);
  }

  flushHeaders() {
    this.flushed = true;
  }

  write(chunk: string) {
    if (this.writableEnded || this.destroyed) {
      throw new Error('write after end');
    }
    this.chunks.push(chunk);
    return true;
  }

  json(payload: unknown) {
    this.jsonBody = payload;
    this.writableEnded = true;
    return this;
  }

  end() {
    this.writableEnded = true;
    this.emit('close');
  }
}

function makeReq(tenant?: { userId: string; workspaceId: string; role: 'admin' | 'member' }, query: Record<string, string> = {}) {
  const req = new EventEmitter() as EventEmitter & {
    tenant?: { userId: string; workspaceId: string; role: 'admin' | 'member' };
    query: Record<string, string>;
    cookies: Record<string, string>;
  };
  req.tenant = tenant;
  req.query = query;
  req.cookies = {};
  return req as unknown as Request;
}

describe('RealtimeEventsController & RealtimeEventsService（Wave 3 I4：工作空间隔离 SSE）', () => {
  it('未登录会话被 TenantGuard 严格 fail-closed 401 拒绝，controller 缺 tenant 时也 401', async () => {
    const guard = new TenantGuard(
      { verify: vi.fn(async () => null) } as never,
      {} as never,
    );
    const req = makeReq(undefined);
    const res = new FakeSseResponse();
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
      }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);

    const hub = new RealtimeEventsService({ SSE_COALESCE_WINDOW_MS: 0 } as AppConfig);
    const controller = new RealtimeEventsController(hub);
    controller.stream(req, res as unknown as Response);
    expect(res.statusCode).toBe(401);
    expect(res.jsonBody).toEqual({
      error: { code: 'AUTH_REQUIRED', message: '请先登录' },
    });
    expect(hub.getConnectionStats().total).toBe(0);
    hub.onModuleDestroy();
  });

  it('严格工作空间隔离：WS_A 绝不收到 WS_B 事件，即使查询参数伪造 workspaceId=WS_B', () => {
    const hub = new RealtimeEventsService({
      SSE_COALESCE_WINDOW_MS: 0,
      SSE_HEARTBEAT_INTERVAL_MS: 60_000,
    } as AppConfig);
    const controller = new RealtimeEventsController(hub);

    const reqA = makeReq({ userId: 'u-a', workspaceId: WS_A, role: 'member' }, { workspaceId: WS_B });
    const resA = new FakeSseResponse();
    const reqB = makeReq({ userId: 'u-b', workspaceId: WS_B, role: 'admin' });
    const resB = new FakeSseResponse();

    controller.stream(reqA, resA as unknown as Response);
    controller.stream(reqB, resB as unknown as Response);

    expect(resA.statusCode).toBe(200);
    expect(resA.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(resA.headers.get('x-accel-buffering')).toBe('no');
    expect(resA.flushed).toBe(true);

    hub.publish(WS_B, 'notification.created', { refId: 'secret-b' });
    hub.publish(WS_A, 'discovery.progress', { runId: 'run-a', status: 'RUNNING' });
    hub.publish(WS_A, 'document.status', { documentId: 'doc-a', status: 'ready' });
    hub.publish(WS_A, 'enrichment.ready', { leadId: 'lead-a' });
    hub.sendHeartbeat();

    const textA = resA.chunks.join('');
    const textB = resB.chunks.join('');

    expect(textA).not.toContain('secret-b');
    expect(textA).toContain('event: discovery.progress');
    expect(textA).toContain('event: document.status');
    expect(textA).toContain('event: enrichment.ready');
    expect(textA).toContain('event: heartbeat');

    expect(textB).toContain('event: notification.created');
    expect(textB).toContain('secret-b');
    expect(textB).not.toContain('run-a');
    expect(textB).not.toContain('doc-a');

    hub.onModuleDestroy();
  });

  it('req.on("close") 立即清理连接槽位、空工作空间桶与心跳定时器，防 FD/内存泄漏', () => {
    const hub = new RealtimeEventsService({
      SSE_COALESCE_WINDOW_MS: 0,
      SSE_HEARTBEAT_INTERVAL_MS: 60_000,
    } as AppConfig);
    const controller = new RealtimeEventsController(hub);

    expect(hub.getConnectionStats()).toEqual({
      total: 0,
      workspaces: 0,
      heartbeatActive: false,
      crossProcessSyncActive: false,
    });

    const req = makeReq({ userId: 'u-a', workspaceId: WS_A, role: 'admin' });
    const res = new FakeSseResponse();
    controller.stream(req, res as unknown as Response);

    expect(hub.getConnectionStats()).toEqual({
      total: 1,
      workspaces: 1,
      heartbeatActive: true,
      crossProcessSyncActive: false,
    });
    expect(hub.getWorkspaceConnectionCount(WS_A)).toBe(1);

    (req as unknown as EventEmitter).emit('close');
    // 幂等重复触发 close 也不产生负数计数
    (res as unknown as EventEmitter).emit('close');

    expect(hub.getConnectionStats()).toEqual({
      total: 0,
      workspaces: 0,
      heartbeatActive: false,
      crossProcessSyncActive: false,
    });
    expect(hub.getWorkspaceConnectionCount(WS_A)).toBe(0);
    hub.onModuleDestroy();
  });

  it('单工作空间连接上限（per-workspace cap）：超限返回 429，释放旧连接后可重新建立', () => {
    const hub = new RealtimeEventsService({
      SSE_MAX_CONNECTIONS_PER_WORKSPACE: 2,
      SSE_COALESCE_WINDOW_MS: 0,
    } as AppConfig);
    const controller = new RealtimeEventsController(hub);

    const req1 = makeReq({ userId: 'u1', workspaceId: WS_A, role: 'admin' });
    const res1 = new FakeSseResponse();
    const req2 = makeReq({ userId: 'u2', workspaceId: WS_A, role: 'member' });
    const res2 = new FakeSseResponse();
    const req3 = makeReq({ userId: 'u3', workspaceId: WS_A, role: 'member' });
    const res3 = new FakeSseResponse();

    controller.stream(req1, res1 as unknown as Response);
    controller.stream(req2, res2 as unknown as Response);
    controller.stream(req3, res3 as unknown as Response);

    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);
    expect(res3.statusCode).toBe(429);
    expect((res3.jsonBody as { error?: { code?: string } })?.error?.code).toBe('SSE_CONNECTION_LIMIT');
    expect(hub.getWorkspaceConnectionCount(WS_A)).toBe(2);

    // 其他工作空间不受 WS_A 满额影响
    const reqB = makeReq({ userId: 'ub', workspaceId: WS_B, role: 'admin' });
    const resB = new FakeSseResponse();
    controller.stream(reqB, resB as unknown as Response);
    expect(resB.statusCode).toBe(200);

    // 释放 1 条 WS_A 连接后，新连接可立即建立
    (req1 as unknown as EventEmitter).emit('close');
    const req4 = makeReq({ userId: 'u4', workspaceId: WS_A, role: 'admin' });
    const res4 = new FakeSseResponse();
    controller.stream(req4, res4 as unknown as Response);
    expect(res4.statusCode).toBe(200);
    expect(hub.getWorkspaceConnectionCount(WS_A)).toBe(2);

    hub.onModuleDestroy();
  });

  it('轻量服务端事件聚合（coalesce）：同键突发事件合并为单帧推送', async () => {
    const hub = new RealtimeEventsService({
      SSE_COALESCE_WINDOW_MS: 30,
      SSE_HEARTBEAT_INTERVAL_MS: 60_000,
    } as AppConfig);
    const controller = new RealtimeEventsController(hub);

    const req = makeReq({ userId: 'u-a', workspaceId: WS_A, role: 'admin' });
    const res = new FakeSseResponse();
    controller.stream(req, res as unknown as Response);
    res.chunks = [];

    for (let i = 1; i <= 5; i += 1) {
      hub.publish(WS_A, 'discovery.progress', { seq: i }, { coalesceKey: 'run-1' });
    }
    expect(res.chunks).toHaveLength(0);

    await new Promise((r) => setTimeout(r, 60));
    expect(res.chunks).toHaveLength(1);
    expect(res.chunks[0]).toContain('"seq":5');

    hub.onModuleDestroy();
  });

  it('双进程跨进程 DB 增量桥接：仅按 withWorkspace RLS 扫描已连接空间、严格隔离 WS_A/WS_B 且幂等去重', async () => {
    const WS_IDLE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const queriedWorkspaces: string[] = [];
    const nowPlus1s = new Date(Date.now() + 1_000);

    const eventsByWs: Record<string, Array<{
      id: string;
      eventId: string;
      type: string;
      aggregateId: string | null;
      payload: unknown;
      createdAt: Date;
    }>> = {
      [WS_A]: [
        {
          id: 'ev-row-a1',
          eventId: 'ev-a1',
          type: 'DiscoveryRunCompleted',
          aggregateId: 'run-a-1',
          payload: { run_id: 'run-a-1', status: 'COMPLETED' },
          createdAt: nowPlus1s,
        },
        {
          id: 'ev-row-a2',
          eventId: 'ev-a2',
          type: 'LeadQualified',
          aggregateId: 'lead-a-1',
          payload: {},
          createdAt: nowPlus1s,
        },
        {
          id: 'ev-row-a3',
          eventId: 'ev-a3',
          type: 'SellerDocumentReady',
          aggregateId: 'doc-a-1',
          payload: {},
          createdAt: nowPlus1s,
        },
      ],
      [WS_B]: [
        {
          id: 'ev-row-b1',
          eventId: 'ev-b1',
          type: 'SanctionsListStale',
          aggregateId: 'sanctions-b',
          payload: {},
          createdAt: nowPlus1s,
        },
      ],
      [WS_IDLE]: [
        {
          id: 'ev-row-idle',
          eventId: 'ev-idle',
          type: 'DiscoveryRunCompleted',
          aggregateId: 'run-idle',
          payload: {},
          createdAt: nowPlus1s,
        },
      ],
    };

    const notificationsByWs: Record<string, Array<{
      id: string;
      type: string;
      refId: string | null;
      createdAt: Date;
    }>> = {
      [WS_A]: [
        {
          id: 'notif-a1',
          type: 'OUTREACH_REPLY_RECEIVED',
          refId: 'reply-a-9',
          createdAt: nowPlus1s,
        },
      ],
      [WS_B]: [
        {
          id: 'notif-b1',
          type: 'CAMPAIGN_PLAN_FAILED',
          refId: 'secret-b-notif',
          createdAt: nowPlus1s,
        },
      ],
    };

    const mockPrisma = {
      withWorkspace: vi.fn(async (workspaceId: string, fn: (tx: unknown) => Promise<unknown>) => {
        queriedWorkspaces.push(workspaceId);
        const tx = {
          eventInbox: {
            findMany: vi.fn(async () => eventsByWs[workspaceId] ?? []),
          },
          notification: {
            findMany: vi.fn(async () => notificationsByWs[workspaceId] ?? []),
          },
        };
        return fn(tx);
      }),
    };

    const hub = new RealtimeEventsService(
      {
        SSE_COALESCE_WINDOW_MS: 0,
        SSE_HEARTBEAT_INTERVAL_MS: 60_000,
        SSE_CROSS_PROCESS_SYNC_MS: 5_000,
      } as AppConfig,
      mockPrisma as never,
    );
    const controller = new RealtimeEventsController(hub);

    // 启动零空转：无连接时心跳与跨进程同步定时器均未启动
    expect(hub.getConnectionStats()).toEqual({
      total: 0,
      workspaces: 0,
      heartbeatActive: false,
      crossProcessSyncActive: false,
    });

    const reqA = makeReq({ userId: 'u-a', workspaceId: WS_A, role: 'admin' });
    const resA = new FakeSseResponse();
    const reqB = makeReq({ userId: 'u-b', workspaceId: WS_B, role: 'admin' });
    const resB = new FakeSseResponse();

    controller.stream(reqA, resA as unknown as Response);
    controller.stream(reqB, resB as unknown as Response);
    resA.chunks = [];
    resB.chunks = [];

    expect(hub.getConnectionStats()).toEqual({
      total: 2,
      workspaces: 2,
      heartbeatActive: true,
      crossProcessSyncActive: true,
    });

    const emittedFirst = await hub.syncConnectedWorkspaces();
    expect(emittedFirst).toBeGreaterThan(0);
    // 仅查询已连接的 WS_A 与 WS_B，绝不扫描未连接的 WS_IDLE
    expect(queriedWorkspaces).toEqual([WS_A, WS_B]);

    const textA = resA.chunks.join('');
    const textB = resB.chunks.join('');
    expect(textA).toContain('event: discovery.progress');
    expect(textA).toContain('run-a-1');
    expect(textA).toContain('event: enrichment.ready');
    expect(textA).toContain('lead-a-1');
    expect(textA).toContain('event: document.status');
    expect(textA).toContain('doc-a-1');
    expect(textA).toContain('event: notification.created');
    expect(textA).toContain('reply-a-9');
    expect(textA).not.toContain('sanctions-b');
    expect(textA).not.toContain('secret-b-notif');

    expect(textB).toContain('event: notification.created');
    expect(textB).toContain('sanctions-b');
    expect(textB).toContain('secret-b-notif');
    expect(textB).not.toContain('run-a-1');
    expect(textB).not.toContain('reply-a-9');

    // 第二轮同水位重复返回相同行时幂等去重，不再重复推送
    resA.chunks = [];
    resB.chunks = [];
    const emittedSecond = await hub.syncConnectedWorkspaces();
    expect(emittedSecond).toBe(0);
    expect(resA.chunks).toHaveLength(0);
    expect(resB.chunks).toHaveLength(0);

    // 全部连接关闭后立即停掉两个定时器并清空游标
    (reqA as unknown as EventEmitter).emit('close');
    expect(hub.getConnectionStats().crossProcessSyncActive).toBe(true);
    (reqB as unknown as EventEmitter).emit('close');
    expect(hub.getConnectionStats()).toEqual({
      total: 0,
      workspaces: 0,
      heartbeatActive: false,
      crossProcessSyncActive: false,
    });

    hub.onModuleDestroy();
  });

  it('SSE_CROSS_PROCESS_SYNC_MS=0 时显式禁用跨进程 DB 同步定时器', () => {
    const mockPrisma = { withWorkspace: vi.fn() };
    const hub = new RealtimeEventsService(
      {
        SSE_COALESCE_WINDOW_MS: 0,
        SSE_HEARTBEAT_INTERVAL_MS: 60_000,
        SSE_CROSS_PROCESS_SYNC_MS: 0,
      } as AppConfig,
      mockPrisma as never,
    );
    const controller = new RealtimeEventsController(hub);
    const req = makeReq({ userId: 'u-a', workspaceId: WS_A, role: 'admin' });
    const res = new FakeSseResponse();
    controller.stream(req, res as unknown as Response);

    expect(hub.getConnectionStats()).toEqual({
      total: 1,
      workspaces: 1,
      heartbeatActive: true,
      crossProcessSyncActive: false,
    });
    hub.onModuleDestroy();
  });

  it('握手期同步 write 抛错时立即触发 cleanup 释放连接槽位、解绑监听并停止定时器', () => {
    const mockPrisma = { withWorkspace: vi.fn() };
    const hub = new RealtimeEventsService(
      {
        SSE_COALESCE_WINDOW_MS: 0,
        SSE_HEARTBEAT_INTERVAL_MS: 60_000,
        SSE_CROSS_PROCESS_SYNC_MS: 5_000,
      } as AppConfig,
      mockPrisma as never,
    );
    const controller = new RealtimeEventsController(hub);

    const req = makeReq({ userId: 'u-fail', workspaceId: WS_A, role: 'admin' });
    const res = new FakeSseResponse();
    res.write = () => {
      throw new Error('EPIPE during SSE handshake');
    };

    expect(() => controller.stream(req, res as unknown as Response)).not.toThrow();
    expect(hub.getConnectionStats()).toEqual({
      total: 0,
      workspaces: 0,
      heartbeatActive: false,
      crossProcessSyncActive: false,
    });
    expect(hub.getWorkspaceConnectionCount(WS_A)).toBe(0);
    expect((req as unknown as EventEmitter).listenerCount('close')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
    expect(res.listenerCount('error')).toBe(0);

    hub.onModuleDestroy();
  });
});
