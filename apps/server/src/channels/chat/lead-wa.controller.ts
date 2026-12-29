import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { LeadWaProgressService } from './lead-wa-progress.service.js';
import { LeadWaService } from './lead-wa.service.js';

const selection = z.object({
  accountId: z.string().uuid(), generation: z.number().int().positive().safe(),
  targetId: z.string().regex(/^[a-f0-9]{64}$/),
  confirmed: z.literal(true), requestId: z.string().uuid(),
}).strict();
const start = z.union([
  selection.extend({ text: z.string().trim().min(1).max(4000) }),
  selection.extend({ syncOnly: z.literal(true) }),
]);

@Controller('api/channels/chat/leads')
@UseGuards(TenantGuard)
export class LeadWaController {
  constructor(private readonly leads: LeadWaService, private readonly progress: LeadWaProgressService) {}

  @Post('whatsapp-progress')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @OwnsRequestIdempotency()
  async list(@Req() req: Request, @Body() raw: unknown) {
    const input = z.object({ leadIds: z.array(z.string().uuid()).min(1).max(100) }).strict().safeParse(raw);
    if (!input.success) throw new BadRequestException();
    const actor = req.tenant!;
    return { data: await this.progress.history(actor.workspaceId, input.data.leadIds, actor) };
  }

  @Get(':leadId/mail-events')
  @Header('Cache-Control', 'private, no-store')
  async mailEvents(@Req() req: Request, @Param('leadId', ParseUUIDPipe) id: string) {
    const actor = req.tenant!;
    return { data: await this.progress.mailEvents(actor.workspaceId, id.toLowerCase(), actor) };
  }

  @Get(':leadId/whatsapp')
  @Header('Cache-Control', 'private, no-store')
  async options(@Req() req: Request, @Param('leadId', ParseUUIDPipe) id: string) {
    return { data: await this.leads.options(req.tenant!, id.toLowerCase()) };
  }

  @Post(':leadId/whatsapp')
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async open(@Req() req: Request, @Param('leadId', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    const result = start.safeParse(raw);
    if (!result.success) throw new BadRequestException({ error: { code: 'LEAD_WHATSAPP_INVALID', message: '请确认发送账号、联系人与首条消息。' } });
    return { data: await this.leads.start(req.tenant!, id.toLowerCase(), result.data) };
  }
}
