import { BadRequestException, Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminSupportService } from './support.service.js';

const uuid = z.uuid().transform(x => x.toLowerCase());
const text = z.string().trim().min(1).max(180).regex(/^[^@\p{Cc}\p{Cf}]+$/u).refine(v => !/https?:|www\./i.test(v));
const query = z.string().trim().max(254).regex(/^[^\p{Cc}\p{Cf}]*$/u).default('');
const bytes = z.string().regex(/^(0|[1-9]\d{0,18})$/).refine(v => v.length < 19 || v <= '9223372036854775807');
const simulation = z.strictObject({
  userId: uuid, bytes: bytes.refine(v => v !== '0'), draftLimitBytes: bytes.optional(),
  categoryRemainingBytes: bytes.optional(), snapshotId: uuid.optional(),
});
const followup = { nextStep: text, reviewAt: z.iso.datetime({ offset: true }).transform(v => new Date(v)) };
const create = z.strictObject({
  taskRunId: uuid.optional(), requestId: uuid.optional(), ownerId: uuid, ...followup,
  reason: z.enum(['customer', 'supplier', 'handoff', 'dispute', 'unknown']),
}).refine(v => Boolean(v.taskRunId) !== Boolean(v.requestId));
const version = z.int().positive().max(2147483646);
const change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('close'), version }),
  z.strictObject({ action: z.literal('review'), version, ...followup }),
  z.strictObject({ action: z.enum(['transfer', 'reopen']), version, ownerId: uuid, ...followup }),
]);
export type NewFollowup = z.infer<typeof create>;
export type FollowupChange = z.infer<typeof change>;

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException({ code: 'INVALID_SUPPORT_INPUT' });
  return result.data;
}

@UseGuards(AdminGuard)
@Controller('support/:workspaceId')
export class AdminSupportController {
  constructor(private readonly support: AdminSupportService) {}

  @Get('people')
  people(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) id: string, @Query('q') q?: string) {
    return this.support.people(req.admin, id.toLowerCase(), parse(query, q));
  }

  @Post('simulate')
  @HttpCode(200)
  simulate(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.support.simulate(req.admin, id.toLowerCase(), parse(simulation, body));
  }

  @Get('cases')
  cases(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) id: string, @Query('q') q?: string) {
    return this.support.cases(req.admin, id.toLowerCase(), parse(query, q));
  }

  @Post('cases')
  @HttpCode(200)
  create(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.support.create(req.admin, id.toLowerCase(), parse(create, body));
  }

  @Post('cases/:id')
  @HttpCode(200)
  change(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) workspace: string,
    @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.support.change(req.admin, workspace.toLowerCase(), id.toLowerCase(), parse(change, body));
  }
}
