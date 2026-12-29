import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { ApplicationsService } from './applications.service.js';

const id = z.uuid().transform(s => s.toLowerCase());
const receipt = z.uuidv4().transform(s => s.toLowerCase());
const kind = z.enum(['initial', 'transfer', 'recovery', 'dispute']);
const filters = z.strictObject({
  q: receipt.optional(), kind: kind.optional(), page: z.coerce.number().int().min(1).max(100000).default(1),
  stage: z.enum(['received','reviewing','needs_info','pending_review','approved','rejected','disputed']).optional(),
});
const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^<>\p{Cc}\p{Cf}]+$/u);
const proof = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,99}$/).refine(s => !s.includes('://'));
const evidence = z.strictObject({
  legalName: text(128), region: text(64), registrationNumber: text(100),
  subjectProof: proof, authorityProof: proof, successor: z.email().max(254).toLowerCase(),
  acceptanceProof: proof, initiatorProof: proof.optional(), workspaceId: id.optional(),
}).refine(e => {
  const refs = [e.subjectProof,e.authorityProof,e.acceptanceProof,e.initiatorProof].filter(Boolean);
  return new Set(refs.map(s => s!.toLowerCase())).size === refs.length;
});
const common = { version: z.int().min(1).max(2147483646), requestId: id };
const command = z.discriminatedUnion('action', [
  z.strictObject({ ...common, action: z.literal('take'), kind }),
  z.strictObject({ ...common, action: z.literal('submit'), evidence }),
  z.strictObject({ ...common, action: z.literal('approve_direct'), evidence, reason: text(300) }),
  z.strictObject({ ...common, action: z.enum(['request_info','flag','approve','reject','return','request_resolution','resolve','execute','reopen']), reason: text(300) }),
]);
export type ReviewCommand = z.infer<typeof command>;
export type ReviewEvidence = z.infer<typeof evidence>;
export type ReviewFilters = z.infer<typeof filters>;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException({ code: 'INVALID_APPLICATION_INPUT' });
  return result.data;
}

@Controller('applications')
@UseGuards(AdminGuard)
export class ApplicationsController {
  constructor(private readonly service: ApplicationsService) {}

  @Get()
  list(@Req() req: AdminRequest, @Query() query: unknown) {
    return this.service.list(req.admin, parse(filters, query));
  }

  @Get(':reference')
  detail(@Req() req: AdminRequest, @Param('reference') reference: string) {
    return this.service.process(req.admin, parse(receipt, reference));
  }

  @Post(':reference')
  @HttpCode(200)
  act(@Req() req: AdminRequest, @Param('reference') reference: string, @Body() body: unknown) {
    return this.service.process(req.admin, parse(receipt, reference), parse(command, body));
  }
}
