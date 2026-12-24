import {
  BadRequestException, Body, ConflictException, Controller, HttpException, NotFoundException, Param, Post, Req, UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { followupUuid, lockFollowupProjection } from '../followup/delivery-projection.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { IDEMPOTENCY_KEY_PATTERN, IDEMPOTENCY_TTL_MS, IdempotencyService } from '../shared/idempotency.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { checkOpportunityReceipt, QgoService, type OutcomeInput } from './qgo.service.js';

const checkReceipt = checkOpportunityReceipt('outcome');

/** 商机结果登记（append-only）：POST /api/saos/:id/outcomes（M2 步 10）。 */
@Controller('api/saos')
@UseGuards(TenantGuard)
export class SaoController {
  constructor(
    private readonly qgos: QgoService,
    private readonly db: PrismaService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post(':id/outcomes')
  @OwnsRequestIdempotency()
  async addOutcome(@Req() req: Request, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    const tenant = req.tenant!;
    const write = async () => ({ data: await this.qgos.addOutcome(tenant, id, body as unknown as OutcomeInput) });
    const header = req.headers['idempotency-key'];
    const key = Array.isArray(header) ? header[0] : header;
    if (!key) return write();
    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new BadRequestException({ error: { code: 'IDEMPOTENCY_KEY_INVALID', message: '请求编号格式无效' } });
    }
    const { workspaceId } = tenant;
    const saoId = followupUuid(id);
    if (!saoId) throw new NotFoundException({ error: { code: 'NOT_FOUND' } });
    const scope = `POST /api/saos/:id/outcomes/${saoId}`;
    const requestHash = this.idempotency.requestHash(body);
    return this.db.withWorkspace(workspaceId, async tx => {
      // Same lock as addOutcome and legacy cutover. Nested withWorkspace
      // joins this transaction, so the business write cannot outlive its receipt.
      await lockFollowupProjection(tx, workspaceId);
      // Historical records kept the URL spelling. Case-fold the UUID scope,
      // never the opaque request key. Ambiguous history needs reconciliation.
      const [prior, duplicate] = await tx.idempotencyRecord.findMany({
        where: { workspaceId, key, scope: { equals: scope, mode: 'insensitive' } }, take: 2,
      });
      if (duplicate) throw new ConflictException({ error: { code: 'IDEMPOTENCY_HISTORY_CONFLICT' } });
      if (prior) {
        if (prior.requestHash !== requestHash) {
          throw new ConflictException({ error: { code: 'IDEMPOTENCY_KEY_REUSED' } });
        }
        if (prior.responseStatus >= 400) {
          throw new HttpException({ error: { code: 'OUTCOME_NOT_RECORDED' } }, prior.responseStatus);
        }
        await checkReceipt(tx, req, prior.responseBody);
        return prior.responseBody;
      }
      const response = await write();
      await tx.idempotencyRecord.create({ data: {
        workspaceId, scope, key, requestHash, responseStatus: 201, responseBody: response,
        expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
      } });
      return response;
    }, { isolationLevel: 'ReadCommitted' });
  }
}
