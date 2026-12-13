import { Controller, HttpCode, HttpException, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { UploadPostWebhookService } from './upload-post-webhook.service.js';

@Controller('api/channels/hooks')
export class UploadPostWebhookController {
  constructor(private readonly hooks: UploadPostWebhookService) {}

  /**
   * 位于 `/api/channels/hooks/` 前缀下，由 main.ts 在 JSON 解析前以 Buffer 保留原始字节用于 HMAC-SHA256 验签。
   */
  @Post('upload-post')
  @HttpCode(200)
  async receive(@Req() req: Request) {
    const raw = req.body;
    if (!Buffer.isBuffer(raw)) {
      throw new HttpException({ error: { code: 'WEBHOOK_RAW_BODY_MISSING', message: '缺少原始请求体' } }, 400);
    }
    return { data: await this.hooks.handle(raw, req.headers) };
  }
}
