import { Body, Controller, Headers, Post, UnauthorizedException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { canonicalDigest } from '../followup/followup-outcome.service.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { PrismaService } from '../shared/prisma.service.js';
import { invalid, sourceInput, uuid } from './purchase-command.js';
import { lockScope, requireActive } from './purchase-scope.js';
import { ingestSource } from './purchase-sources.js';

const registration = z.strictObject({ workspaceId: uuid, sellerCompanyId: uuid, key: z.string().min(32) });
const form = sourceInput.omit({ kind: true }).extend({ externalId: sourceInput.shape.externalId.optional() });
function unauthorized(): never {
  throw new UnauthorizedException({ error: { code: 'PURCHASE_FORM_UNAUTHORIZED', message: '接入验证失败' } });
}

/** Server-to-server only. Tenant and seller come from the connector, never from the visitor. */
@Controller('api/purchase-forms')
export class PurchaseFormController {
  constructor(private readonly db: PrismaService) {}

  @Post()
  @OwnsRequestIdempotency()
  async submit(@Headers('x-form-time') time: string, @Headers('x-form-signature') signature: string,
    @Body() raw: unknown) {
    // No uploads, remote URLs to fetch, HTML or visitor-specified workspace/permissions.
    const result = form.safeParse(raw);
    if (!result.success) invalid();
    if (!/^\d{10}$/.test(time) || Math.abs(Date.now() - Number(time) * 1000) > 300_000 ||
        !/^[0-9a-f]{64}$/.test(signature)) unauthorized();
    let registrations: unknown;
    try { registrations = JSON.parse(process.env.PURCHASE_FORM_ENDPOINTS_JSON ?? '{}'); } catch { unauthorized(); }
    const input = result.data;
    if (!registrations || typeof registrations !== 'object' || !Object.hasOwn(registrations, input.account)) unauthorized();
    const connector = registration.safeParse((registrations as Record<string, unknown>)[input.account]);
    if (!connector.success) unauthorized();
    const { workspaceId, sellerCompanyId, key } = connector.data;
    const mac = createHmac('sha256', key).update('gainos-form/v1\n' + time + '\n' + canonicalDigest(raw)).digest();
    if (!timingSafeEqual(mac, Buffer.from(signature, 'hex'))) unauthorized();
    // No provider ID: the stable origin timestamp is part of the receipt. A retry
    // changes its authentication timestamp only, never the original occurrence.
    const externalId = input.externalId ?? canonicalDigest([input.account, new Date(input.occurredAt).toISOString(), input.summary]);
    const id = await this.db.withWorkspace(workspaceId, async tx => {
      const space = await lockScope(tx, workspaceId);
      requireActive(space.purchaseMode?.mode);
      if (space.onboardingCompanyId !== sellerCompanyId) unauthorized();
      return (await ingestSource(tx, workspaceId, sellerCompanyId, {
        ...input, kind: 'site', origin: 'form', externalId, occurredAt: new Date(input.occurredAt),
      })).id;
    });
    return { data: { receiptId: id } };
  }
}
