import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { CheckStoredResponse } from '../shared/idempotency.interceptor.js';
import { mailboxReadScope } from './mailbox-content.js';
import { hasClassifiedMailboxes, mailboxChanged, mailboxDenied } from './mailbox-ownership.js';
import type { OutreachTenant } from './outreach-consent.service.js';

type Tx = Prisma.TransactionClient;
type Config = Pick<AppConfig, 'OUTREACH_MAILBOX_OWNERSHIP_ENABLED'>;

// Operational visibility does not confer permission to use an assigned mailbox
// or read its messages. Enterprise assets retain their existing management roles.
export async function operationalMailboxScope(tx: Tx, tenant: OutreachTenant, config: Config) {
  const { workspaceId } = tenant;
  const reader = await mailboxReadScope(tx, tenant, config);
  if (!reader && (await hasClassifiedMailboxes(tx, workspaceId))) throw mailboxDenied();
  const mailboxes: Prisma.OutreachMailboxWhereInput = reader
    ? {
        workspaceId,
        OR: [{ kind: { in: ['shared', 'assigned'] } }, { kind: 'personal', id: { in: reader.ids } }],
      }
    : { workspaceId, kind: null };
  const domains: Prisma.OutreachDomainWhereInput = reader
    ? { workspaceId, mailboxes: { some: mailboxes } }
    : { workspaceId, OR: [{ requiresMailbox: false }, { mailboxes: { some: mailboxes } }] };

  // A deleted last connection can leave a classified domain behind. Its
  // address-based history must not become visible when legacy mode resumes.
  const hiddenLegacyDomains = reader
    ? []
    : (
        await tx.outreachDomain.findMany({
          where: { workspaceId, requiresMailbox: true, mailboxes: { none: mailboxes } },
          select: { domain: true },
        })
      ).map((row) => row.domain.toLowerCase());
  return { reader, mailboxes, domains, hiddenLegacyDomains };
}

type OperationalScope = Awaited<ReturnType<typeof operationalMailboxScope>>;

export async function healthVisibility(tx: Tx, access: OperationalScope) {
  const { reader, domains, mailboxes, hiddenLegacyDomains } = access;
  if (!reader) {
    return {
      NOT: hiddenLegacyDomains.flatMap((domain) => [
        { scope: 'domain', scopeRef: { equals: domain, mode: 'insensitive' as const } },
        { scope: 'mailbox', scopeRef: { endsWith: '@' + domain, mode: 'insensitive' as const } },
      ]),
    };
  }
  const assets = await tx.outreachDomain.findMany({
    where: domains,
    select: { domain: true, mailboxes: { where: mailboxes, select: { address: true } } },
  });
  const addresses = assets.flatMap((domain) => domain.mailboxes.map((box) => box.address));
  const names = assets.map((domain) => domain.domain);
  return {
    OR: [
      { scope: { notIn: ['mailbox', 'domain'] } },
      { scope: 'mailbox', scopeRef: { in: addresses, mode: 'insensitive' as const } },
      { scope: 'domain', scopeRef: { in: names, mode: 'insensitive' as const } },
    ],
  };
}

export function missingOperationalDomain(): never {
  throw new NotFoundException({
    error: { code: 'OUTREACH_DOMAIN_NOT_FOUND', message: '发件域不存在' },
  });
}

export function missingBreaker(): never {
  throw new NotFoundException({
    error: { code: 'OUTREACH_BREAKER_NOT_FOUND', message: '熔断器记录不存在' },
  });
}

const seedReceipt = z.object({ data: z.object({ workspaceId: z.uuid(), id: z.uuid(), domainId: z.uuid() }) });
const breakerReceipt = z.object({
  data: z.object({ workspaceId: z.uuid(), scope: z.string(), scopeRef: z.string() }),
});

// Keep the existing request key so a retry cannot repeat the original mutation.
// The interceptor invokes this check on first delivery and on every replay.
export function OperationalReceipt(type: 'seed' | 'breaker') {
  return CheckStoredResponse(async (tx, req, body) => {
    const actor = req.tenant;
    if (!actor || actor.role !== 'admin' || actor.identityOnly) throw mailboxDenied();
    const { workspaceId } = actor;
    const access = await operationalMailboxScope(tx, actor, {
      OUTREACH_MAILBOX_OWNERSHIP_ENABLED: actor.mailboxOwnership === true,
    });
    if (type === 'seed') {
      const parsed = seedReceipt.safeParse(body);
      if (!parsed.success || parsed.data.data.workspaceId !== workspaceId) throw mailboxChanged();
      const { id, domainId } = parsed.data.data;
      const domain = typeof req.body?.domain === 'string' ? req.body.domain.trim().toLowerCase() : '';
      const current = await tx.outreachSeedTest.findFirst({
        where: { workspaceId, id, domainId, domain: { is: { ...access.domains, domain } } },
        select: { id: true },
      });
      if (!current) missingOperationalDomain();
      return;
    }
    const parsed = breakerReceipt.safeParse(body);
    if (!parsed.success || parsed.data.data.workspaceId !== workspaceId) throw mailboxChanged();
    const { scope, scopeRef } = parsed.data.data;
    if (scope !== req.params.scope || scopeRef !== String(req.params.scopeRef).trim().toLowerCase())
      throw mailboxChanged();
    const current = await tx.outreachBreaker.findFirst({
      where: { workspaceId, scope, scopeRef, ...(await healthVisibility(tx, access)) },
      select: { scope: true },
    });
    if (!current) missingBreaker();
  });
}
