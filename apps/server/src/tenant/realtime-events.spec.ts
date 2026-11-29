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

    expect(hub.getConnectionStats()).toEqual({ total: 0, workspaces: 0, heartbeatActive: false });

    const req = makeReq({ userId: 'u-a', workspaceId: WS_A, role: 'admin' });
    const res = new FakeSseResponse();
    controller.stream(req, res as unknown as Response);

    expect(hub.getConnectionStats()).toEqual({ total: 1, workspaces: 1, heartbeatActive: true });
    expect(hub.getWorkspaceConnectionCount(WS_A)).toBe(1);

    (req as unknown as EventEmitter).emit('close');
    // 幂等重复触发 close 也不产生负数计数
    (res as unknown as EventEmitter).emit('close');

    expect(hub.getConnectionStats()).toEqual({ total: 0, workspaces: 0, heartbeatActive: false });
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
});
