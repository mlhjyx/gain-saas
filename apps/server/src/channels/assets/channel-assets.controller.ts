import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
import { AdminGuard } from '../../tenant/admin.guard.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { requireChannelSameOrigin } from '../channel-origin.js';
import { ChannelAssetService } from './channel-asset.service.js';

const uploadPath = /^\/api\/channels\/content\/assets\/[^/]+\/content\/?$/i;

export function isPublishAssetContentRequest(req: Pick<Request, 'method' | 'path'>): boolean {
  return req.method === 'PUT' && uploadPath.test(req.path);
}

@Controller('api/channels/content/assets')
@UseGuards(TenantGuard)
export class ChannelAssetsController {
  constructor(private readonly assets: ChannelAssetService) {}

  @Post()
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async declare(@Req() req: Request, @Body() body?: {
    kind?: unknown; mimeType?: unknown; byteLength?: unknown; sha256Hex?: unknown;
  }) {
    requireChannelSameOrigin(req, '素材操作');
    return { data: await this.assets.declare(req.tenant!.workspaceId, body ?? {}) };
  }

  @Get(':assetId')
  @Header('Cache-Control', 'private, no-store')
  async get(@Req() req: Request, @Param('assetId') id: string) {
    return { data: await this.assets.get(req.tenant!.workspaceId, id) };
  }

  @Put(':assetId/content')
  @UseGuards(AdminGuard)
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async upload(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Param('assetId') id: string) {
    requireChannelSameOrigin(req, '素材操作');
    const caller = new AbortController();
    const abort = () => caller.abort();
    const responseClosed = () => {
      if (!res.writableFinished) abort();
    };
    req.once('aborted', abort);
    res.once('close', responseClosed);
    if (req.destroyed && !req.complete) abort();
    try {
      return { data: await this.assets.upload(req.tenant!.workspaceId, id, req, {
        length: req.get('content-length'),
        mimeType: req.get('content-type'),
        encoding: req.get('content-encoding'),
      }, caller.signal) };
    } finally {
      req.removeListener('aborted', abort);
      res.removeListener('close', responseClosed);
    }
  }

  @Delete(':assetId')
  @UseGuards(AdminGuard)
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async cancel(@Req() req: Request, @Param('assetId') id: string) {
    requireChannelSameOrigin(req, '素材操作');
    const { workspaceId, userId } = req.tenant!;
    return { data: await this.assets.cancel(workspaceId, id, userId) };
  }
}
