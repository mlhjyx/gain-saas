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
import { CooperationIntentService } from '../cooperation/cooperation.service.js';
import { AdminBridgeAction, AdminBridgeGuard, type AdminBridgeRequest } from './admin-bridge.guard.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Restricted loopback-only internal bridge consumed solely by the independent admin-main process.
 * Reuses CooperationIntentService (including SESSION_SECRET throttle key cleanup and atomic audit_log
 * transactions) without exposing SESSION_SECRET or direct table privileges to gain_saas_admin.
 */
@Controller('api/internal/admin-bridge/cooperation-intents')
@UseGuards(AdminBridgeGuard)
export class AdminBridgeCooperationController {
  constructor(private readonly intents: CooperationIntentService) {}

  @Get()
  @AdminBridgeAction('cooperation.list')
  @Header('Cache-Control', 'no-store')
  async list(@Query() query: Record<string, unknown>) {
    const limit = typeof query.limit === 'string' ? Number(query.limit) : undefined;
    const offset = typeof query.offset === 'string' ? Number(query.offset) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
      throw new BadRequestException({ error: { code: 'VALIDATION_FAILED', message: 'limit 必须是正整数' } });
    }
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
      throw new BadRequestException({ error: { code: 'VALIDATION_FAILED', message: 'offset 必须是非负整数' } });
    }
    return this.intents.list({
      status: typeof query.status === 'string' ? query.status : undefined,
      limit,
      offset,
    });
  }

  @Patch(':id')
  @AdminBridgeAction('cooperation.update')
  @Header('Cache-Control', 'no-store')
  async update(
    @Param('id') id: string,
    @Body() rawBody: unknown,
    @Req() req: AdminBridgeRequest,
  ) {
    if (!UUID_RE.test(id)) {
      throw new BadRequestException({ error: { code: 'VALIDATION_FAILED', message: 'id 必须是 UUID' } });
    }
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new BadRequestException({ error: { code: 'VALIDATION_FAILED', message: '请求体必须是 JSON 对象' } });
    }
    const body = rawBody as Record<string, unknown>;
    return {
      data: await this.intents.update({
        id,
        status: body.status,
        note: body.note,
        actorId: req.adminBridge.actorId,
      }),
    };
  }

  @Post('erase/preview')
  @HttpCode(200)
  @AdminBridgeAction('cooperation.erase.preview')
  @Header('Cache-Control', 'no-store')
  async previewErasure(@Body() rawBody: unknown, @Req() req: AdminBridgeRequest) {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new BadRequestException({ error: { code: 'COOPERATION_ERASE_INVALID_EMAIL' } });
    }
    const email = (rawBody as Record<string, unknown>).email;
    return { data: await this.intents.previewErasure(email, req.adminBridge.actorId) };
  }

  @Post('erase')
  @HttpCode(200)
  @AdminBridgeAction('cooperation.erase.execute')
  @Header('Cache-Control', 'no-store')
  async erase(@Body() rawBody: unknown, @Req() req: AdminBridgeRequest) {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new BadRequestException({ error: { code: 'COOPERATION_ERASE_INVALID_EMAIL' } });
    }
    const body = rawBody as Record<string, unknown>;
    return {
      data: await this.intents.erase(body.email, body.previewToken, req.adminBridge.actorId),
    };
  }
}
