import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { AdminGuard } from './admin.guard.js';
import { ContactAvatarsService } from './contact-avatars.service.js';
import { TenantGuard } from './tenant.guard.js';

@Controller('api/contact-avatars')
@UseGuards(TenantGuard, AdminGuard)
export class ContactAvatarsController {
  constructor(private readonly avatars: ContactAvatarsService) {}

  @Get(':contactId/:version')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async read(
    @Req() req: Request,
    @Res() res: Response,
    @Param('contactId') contactId: string,
    @Param('version') version: string,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    const image = await this.avatars.readAvatarImage(req, contactId, version);
    res.status(200);
    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Content-Length', String(image.bytes.length));
    res.end(image.bytes);
  }

  @Post(':contactId/:version/reject')
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async reject(
    @Req() req: Request,
    @Param('contactId') contactId: string,
    @Param('version') version: string,
    @Body() body: unknown,
  ) {
    return {
      data: await this.avatars.rejectAvatarImage(req, contactId, version, body),
    };
  }
}
