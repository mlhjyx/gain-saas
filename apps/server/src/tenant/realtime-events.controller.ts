import { Controller, Get, HttpStatus, Req, Res, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { formatSseFrame, RealtimeEventsService } from './realtime-events.service.js';
import { TenantGuard } from './tenant.guard.js';

/**
 * 租户工作空间强隔离 SSE 实时事件流端点（Wave 3 I4）：
 * - 受 TenantGuard 保护：未登录/过期/失效会话一律 fail-closed 401，停用空间 403；
 * - workspaceId 严格取自已验签会话 req.tenant.workspaceId，彻底忽略任何查询参数；
 * - 强制单工作空间连接上限（超限 429），并在 req/res close 时立即清理监听防 FD/内存泄漏。
 */
@Controller('api/v1/events')
@UseGuards(TenantGuard)
export class RealtimeEventsController {
  constructor(private readonly realtime: RealtimeEventsService) {}

  @Get('stream')
  stream(@Req() req: Request, @Res() res: Response): void {
    const tenant = req.tenant;
    if (!tenant?.workspaceId || !tenant?.userId) {
      res.status(HttpStatus.UNAUTHORIZED).json({
        error: { code: 'AUTH_REQUIRED', message: '请先登录' },
      });
      return;
    }

    const subscribed = this.realtime.subscribe({
      workspaceId: tenant.workspaceId,
      userId: tenant.userId,
      res,
    });

    if (!subscribed.ok) {
      res.status(HttpStatus.TOO_MANY_REQUESTS).json({
        error: {
          code: 'SSE_CONNECTION_LIMIT',
          message:
            subscribed.reason === 'WORKSPACE_LIMIT'
              ? `当前工作空间实时连接数已达上限（${subscribed.limit}），请关闭多余标签页后重试`
              : '实时推送通道繁忙，请稍后重试',
        },
      });
      return;
    }

    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const connectedFrame = formatSseFrame({
      id: randomUUID(),
      type: 'heartbeat',
      workspaceId: tenant.workspaceId,
      occurredAt: new Date().toISOString(),
      data: { connected: true, serverTime: new Date().toISOString() },
    });
    res.write(': connected\n\n');
    res.write(connectedFrame);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      req.off?.('close', cleanup);
      res.off?.('close', cleanup);
      res.off?.('error', cleanup);
      subscribed.handle.unsubscribe();
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }
}
