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
import { OpsGuard, type OpsRequest } from '../ops/ops.guard.js';
import { CooperationIntentService } from './cooperation.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** 运营台「合作意向」列表、跟进及联系人擦除，独立于租户域。 */
@Controller('api/ops/cooperation-intents')
@UseGuards(OpsGuard)
export class CooperationIntentOpsController {
  constructor(private readonly intents: CooperationIntentService) {}

  @Get()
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

  @Post('erase/preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async previewErasure(@Body('email') email: unknown, @Req() req: OpsRequest) {
    return { data: await this.intents.previewErasure(email, req.opsUser!.id) };
  }

  @Post('erase')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async erase(
    @Body('email') email: unknown,
    @Body('previewToken') previewToken: unknown,
    @Req() req: OpsRequest,
  ) {
    return { data: await this.intents.erase(email, previewToken, req.opsUser!.id) };
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() rawBody: unknown, @Req() req: OpsRequest) {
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
        actorId: req.opsUser!.id,
      }),
    };
  }
}
