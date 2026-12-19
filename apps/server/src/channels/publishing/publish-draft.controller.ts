import {
  Body, Controller, Delete, Get, Header, Headers, HttpCode, HttpException, Param, Post, Put, Query, Req, Res, UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { requireChannelSameOrigin } from '../channel-origin.js';
import { PublishDraftService } from './publish-draft.service.js';

@Controller('api/channels/content/drafts')
@UseGuards(TenantGuard)
export class PublishDraftController {
  constructor(private readonly drafts: PublishDraftService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(
    @Req() req: Request,
    @Query('mine') mine?: unknown,
    @Query('provider') provider?: unknown,
    @Query('cursor') cursor?: unknown,
    @Query('limit') limit?: unknown,
    @Query('q') q?: unknown,
  ) {
    const { workspaceId, userId } = req.tenant!;
    const page = await this.drafts.list(workspaceId, userId, { mine, provider, cursor, limit, q });
    return { data: page.items, page: { next_cursor: page.nextCursor, total: page.total } };
  }

  @Post()
  @OwnsRequestIdempotency()
  @HttpCode(201)
  @Header('Cache-Control', 'private, no-store')
  async create(
    @Req() req: Request,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    requireChannelSameOrigin(req, '草稿保存');
    const result = await this.drafts.create(req.tenant!, body, idempotencyKey);
    return { data: result.draft };
  }

  @Get(':draftId')
  @Header('Cache-Control', 'private, no-store')
  async get(@Req() req: Request, @Param('draftId') draftId: string) {
    return { data: await this.drafts.get(req.tenant!.workspaceId, draftId) };
  }

  @Put(':draftId')
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async update(
    @Req() req: Request,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
  ) {
    requireChannelSameOrigin(req, '草稿保存');
    return { data: await this.drafts.update(req.tenant!, draftId, body) };
  }

  @Delete(':draftId')
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async remove(
    @Req() req: Request,
    @Param('draftId') draftId: string,
    @Query('expectedResourceVersion') expectedResourceVersion?: string,
  ) {
    requireChannelSameOrigin(req, '草稿删除');
    return { data: await this.drafts.remove(req.tenant!, draftId, expectedResourceVersion) };
  }

  @Get(':draftId/assets/:assetId/content')
  async previewAsset(
    @Req() req: Request,
    @Res() res: Response,
    @Param('draftId') draftId: string,
    @Param('assetId') assetId: string,
    @Headers('range') range?: string,
  ) {
    const caller = new AbortController();
    let streamBody: import('node:stream').Readable | null = null;
    const cleanup = () => {
      req.removeListener('aborted', abort);
      res.removeListener('close', onClose);
      res.removeListener('finish', cleanup);
    };
    const abort = () => {
      caller.abort();
      if (streamBody && !streamBody.destroyed) {
        streamBody.destroy();
      }
      cleanup();
    };
    const onClose = () => {
      if (!res.writableFinished) {
        abort();
      } else {
        cleanup();
      }
    };
    req.once('aborted', abort);
    res.once('close', onClose);
    res.once('finish', cleanup);
    if (req.destroyed && !req.complete) {
      abort();
      return;
    }

    let preview;
    try {
      preview = await this.drafts.openAssetPreview(
        req.tenant!.workspaceId,
        draftId,
        assetId,
        range,
        caller.signal,
      );
    } catch (error) {
      cleanup();
      if (caller.signal.aborted || res.destroyed) return;
      if (error instanceof HttpException && error.getStatus() === 416) {
        const payload = error.getResponse();
        const byteLength = typeof payload === 'object' && payload !== null && 'error' in payload
          ? (payload as { error?: { byteLength?: unknown } }).error?.byteLength
          : undefined;
        if (typeof byteLength === 'number' && Number.isSafeInteger(byteLength) && byteLength >= 0) {
          res.setHeader('Content-Range', `bytes */${byteLength}`);
        }
      }
      throw error;
    }

    streamBody = preview.body;
    if (caller.signal.aborted || res.destroyed || res.writableEnded) {
      streamBody.destroy();
      cleanup();
      return;
    }

    res.setHeader('Content-Type', preview.mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    if (preview.contentLength !== undefined) {
      res.setHeader('Content-Length', String(preview.contentLength));
    }
    if (preview.partial && preview.contentRange) {
      res.setHeader('Content-Range', preview.contentRange);
      res.status(206);
    } else {
      res.status(200);
    }
    streamBody.once('error', () => {
      cleanup();
      if (!res.headersSent) {
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Length');
        res.removeHeader('Content-Range');
        res.removeHeader('Accept-Ranges');
        res.removeHeader('Content-Security-Policy');
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(503).json({ error: { code: 'ASSET_STORAGE_UNAVAILABLE', message: '素材读取中断' } });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    streamBody.pipe(res);
  }
}
