import {
  Body, Controller, Delete, Get, Header, Headers, HttpCode, HttpException, Param, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { requireChannelSameOrigin } from '../channel-origin.js';
import { PostAnalyticsService } from './post-analytics.service.js';
import { PostCommentsService } from './post-comments.service.js';
import { isRecord, type XEngagementKind } from './upload-post-engagement.client.js';

const ALLOWED_X_ENGAGEMENT_KINDS = new Set<XEngagementKind>(['liking_users', 'reposted_by', 'quote_posts']);

@Controller('api/channels/content/publish-tasks')
@UseGuards(TenantGuard)
export class PostEngagementController {
  constructor(
    private readonly analytics: PostAnalyticsService,
    private readonly comments: PostCommentsService,
  ) {}

  @Get(':taskId/analytics')
  @Header('Cache-Control', 'private, no-store')
  async getAnalytics(@Req() req: Request, @Param('taskId') taskId: string) {
    const data = await this.analytics.getAnalytics(req.tenant!.workspaceId, taskId);
    return { data };
  }

  @Post(':taskId/analytics/refresh')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async refresh(@Req() req: Request, @Param('taskId') taskId: string) {
    requireChannelSameOrigin(req);
    const data = await this.analytics.refreshNow(req.tenant!, taskId);
    return { data };
  }

  @Post(':taskId/facebook-insights/sync')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async syncFacebookInsights(@Req() req: Request, @Param('taskId') taskId: string) {
    requireChannelSameOrigin(req);
    const data = await this.analytics.syncFacebookInsights(req.tenant!, taskId);
    return { data };
  }

  @Get(':taskId/comments')
  @Header('Cache-Control', 'private, no-store')
  async listComments(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Query('parentCommentId') parentCommentId?: string,
    @Query('includeHidden') includeHidden?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit ? Number(limit) : undefined;
    const page = await this.analytics.getComments(req.tenant!.workspaceId, taskId, {
      parentCommentId: parentCommentId?.trim() || undefined,
      includeHidden: includeHidden === 'false' ? false : true,
      cursor: cursor?.trim() || undefined,
      limit: parsedLimit && Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
    return { data: page.items, page: { next_cursor: page.nextCursor, has_more: page.nextCursor !== null } };
  }

  @Post(':taskId/comments')
  @OwnsRequestIdempotency()
  @HttpCode(201)
  @Header('Cache-Control', 'private, no-store')
  async createComment(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ) {
    requireChannelSameOrigin(req);
    const data = await this.comments.createComment(req.tenant!, taskId, body, key);
    return { data };
  }

  @Post(':taskId/comments/settings')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async updateCommentSettings(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Body() body: unknown,
  ) {
    requireChannelSameOrigin(req);
    const data = await this.comments.updateCommentSettings(req.tenant!, taskId, body);
    return { data };
  }

  @Post(':taskId/comments/:commentId/private-reply')
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async sendPrivateReply(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Param('commentId') commentId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ) {
    requireChannelSameOrigin(req);
    const data = await this.comments.sendPrivateReply(req.tenant!, taskId, commentId, body, key);
    return { data };
  }

  @Post(':taskId/comments/:commentId/action')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async actOnComment(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Param('commentId') commentId: string,
    @Body() body: unknown,
  ) {
    requireChannelSameOrigin(req);
    const data = await this.comments.actOnComment(req.tenant!, taskId, commentId, body);
    return { data };
  }

  @Delete(':taskId/comments/:commentId')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async deleteComment(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Param('commentId') commentId: string,
  ) {
    requireChannelSameOrigin(req);
    const data = await this.comments.deleteComment(req.tenant!, taskId, commentId);
    return { data };
  }

  @Post(':taskId/comments/:commentId/replies/sync')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async syncCommentReplies(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Param('commentId') commentId: string,
  ) {
    requireChannelSameOrigin(req);
    const page = await this.analytics.syncCommentReplies(req.tenant!, taskId, commentId);
    return { data: page.items, page: { next_cursor: page.nextCursor, has_more: page.nextCursor !== null } };
  }

  @Get(':taskId/x-engagements')
  @Header('Cache-Control', 'private, no-store')
  async getXEngagements(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Query('kind') kind?: string,
  ) {
    const validated = assertXEngagementKind(kind);
    const data = await this.analytics.getXEngagements(req.tenant!.workspaceId, taskId, validated);
    return { data };
  }

  @Post(':taskId/x-engagements/sync')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async syncXEngagements(
    @Req() req: Request,
    @Param('taskId') taskId: string,
    @Body() body: unknown,
  ) {
    requireChannelSameOrigin(req);
    const kind = isRecord(body) && typeof body.kind === 'string' ? body.kind : undefined;
    const cursor = isRecord(body) && typeof body.cursor === 'string' && body.cursor.trim()
      ? body.cursor.trim()
      : undefined;
    const validated = assertXEngagementKind(kind);
    const data = await this.analytics.syncXEngagements(req.tenant!, taskId, validated, { cursor });
    return { data };
  }
}

function assertXEngagementKind(kind: string | undefined): XEngagementKind {
  if (!kind || !ALLOWED_X_ENGAGEMENT_KINDS.has(kind as XEngagementKind)) {
    throw new HttpException({
      error: { code: 'X_ENGAGEMENT_KIND_INVALID', message: '仅支持 liking_users、reposted_by 或 quote_posts' },
    }, 400);
  }
  return kind as XEngagementKind;
}
