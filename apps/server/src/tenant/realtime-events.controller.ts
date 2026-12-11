import { Controller, Get, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { RealtimeEventsService } from './realtime-events.service.js';
import { openTenantRealtimeStream } from './realtime-stream.js';
import { TenantGuard } from './tenant.guard.js';

/**
 * 租户工作空间强隔离 SSE 实时事件流端点（Wave 3 I4）：
 * - 受 TenantGuard 保护：未登录/过期/失效会话一律 fail-closed 401，停用空间 403；
 * - workspaceId 严格取自已验签会话 req.tenant.workspaceId，彻底忽略任何查询参数；
 * - 强制单工作空间连接上限（超限 429），在握手写出前绑定清理监听，写入异常或断开时立即释放槽位防泄漏。
 */
@Controller('api/v1/events')
@UseGuards(TenantGuard)
export class RealtimeEventsController {
  constructor(private readonly realtime: RealtimeEventsService) {}

  @Get('stream')
  async stream(@Req() req: Request, @Res() res: Response): Promise<void> {
    await openTenantRealtimeStream(this.realtime, req, res);
  }
}
