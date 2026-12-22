import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminDocumentLimitsService } from './document-limits.service.js';

const proposal = z.strictObject({
  operationId: z.uuid(), expectedVersion: z.int().min(0).max(2147483646),
  maxPerWorkspace: z.int().positive().max(100000), maxPerCompany: z.int().positive().max(50000),
  reason: z.string().trim().min(1).max(300), snapshot: z.string().regex(/^[0-9a-f]{64}$/),
}).refine(p => p.maxPerCompany <= p.maxPerWorkspace);

@Controller('desk')
@UseGuards(AdminGuard)
export class AdminDeskController {
  constructor(private readonly limits: AdminDocumentLimitsService) {}

  @Get(':workspaceId')
  @Header('Cache-Control', 'no-store')
  async read(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) workspace: string,
    @Query('requestId') requestId?: string) {
    if (requestId !== undefined && !z.uuid().safeParse(requestId).success) throw new BadRequestException();
    return this.limits.inspect(req.admin, workspace.toLowerCase(), requestId?.toLowerCase());
  }

  @Post(':workspaceId/changes')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async propose(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) workspace: string,
    @Body() body: unknown) {
    const parsed = proposal.safeParse(body);
    if (!parsed.success) throw new BadRequestException();
    return this.limits.propose(req.admin, workspace.toLowerCase(), parsed.data);
  }

  @Post(':workspaceId/changes/:id/approve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async approve(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) workspace: string,
    @Param('id', ParseUUIDPipe) id: string) {
    return this.limits.approve(req.admin, workspace.toLowerCase(), id.toLowerCase());
  }
}
