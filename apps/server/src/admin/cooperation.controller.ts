import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AdminGuard, type AdminRequest } from './access.guard.js';
import type { HighRiskConfirmation } from './access.service.js';
import { AdminCooperationService } from './cooperation.service.js';

@Controller('cooperation-intents')
@UseGuards(AdminGuard)
export class AdminCooperationController {
  constructor(private readonly cooperation: AdminCooperationService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() req: AdminRequest, @Query() query: Record<string, unknown>) {
    const limit = typeof query.limit === 'string' && query.limit !== '' ? Number(query.limit) : undefined;
    const offset = typeof query.offset === 'string' && query.offset !== '' ? Number(query.offset) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'limit 必须是 1–200 的整数' });
    }
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'offset 必须是非负整数' });
    }
    return this.cooperation.list(req.admin, {
      status: typeof query.status === 'string' && query.status !== '' ? query.status : undefined,
      limit,
      offset,
    });
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  update(@Req() req: AdminRequest, @Param('id') id: string, @Body() rawBody: unknown) {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: '请求体必须是 JSON 对象' });
    }
    const body = rawBody as Record<string, unknown>;
    return this.cooperation.update(req.admin, id, {
      status: body.status,
      note: body.note,
    });
  }

  @Post('erase/preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  previewErasure(@Req() req: AdminRequest, @Body() rawBody: unknown) {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new BadRequestException({ code: 'COOPERATION_ERASE_INVALID_EMAIL' });
    }
    const email = (rawBody as Record<string, unknown>).email;
    return this.cooperation.previewErasure(req.admin, email);
  }

  @Post('erase')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  erase(@Req() req: AdminRequest, @Body() rawBody: unknown) {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new BadRequestException({ code: 'COOPERATION_ERASE_INVALID_EMAIL' });
    }
    const body = rawBody as Record<string, unknown>;
    return this.cooperation.erase(req.admin, {
      email: body.email,
      previewToken: body.previewToken,
      confirmation: body.confirmation as HighRiskConfirmation | null | undefined,
    });
  }
}
