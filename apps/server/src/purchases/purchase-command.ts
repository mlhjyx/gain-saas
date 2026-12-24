import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { z } from 'zod';

export const uuid = z.uuid().transform(value => value.toLowerCase());
const text = (max = 500) => z.string().trim().min(1).max(max).refine(s => !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(s));
const at = z.iso.datetime({ offset: true }).refine(s => Date.parse(s) <= Date.now() + 60_000);
const command = { commandId: uuid };
const target = { ...command, projectId: uuid, version: z.number().int().positive().max(2147483646) };
const list = z.array(text(100)).max(20);
const info = { title: text(120), products: list.default([]), participants: list.default([]) };
const keys = { sourceId: uuid.optional(), deliveryId: uuid.optional() };
const origin = (a: { sourceId?: string; deliveryId?: string }) => !!a.sourceId !== !!a.deliveryId;
export const sourceInput = z.strictObject({
  kind: z.enum(['site', 'fair', 'whatsapp', 'phone', 'social', 'manual', 'email']),
  account: text(120), externalId: text(120), summary: text(), occurredAt: at,
  revision: z.number().int().positive().max(2147483647).default(1),
});

export const commandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...command, kind: z.literal('mode'), mode: z.enum(['active', 'paused']) }),
  z.strictObject({ ...command, kind: z.literal('intake'), projectId: uuid.optional(), source: sourceInput }),
  z.strictObject({ ...command, kind: z.literal('open'), ...keys, ...info, nextStep: text().optional() }).refine(origin),
  z.strictObject({ ...target, kind: z.literal('claim') }),
  z.strictObject({ ...target, kind: z.literal('assign'), ownerMembershipId: uuid }),
  z.strictObject({ ...target, kind: z.literal('edit'), ...info, nextStep: text() }),
  z.strictObject({ ...target, kind: z.literal('link'), ...keys }).refine(origin),
  z.strictObject({ ...target, kind: z.literal('unlink'), sourceId: uuid, reason: text() }),
  z.strictObject({ ...target, kind: z.literal('confirm'), buyerName: text(120), buyerId: uuid.optional(), evidence: text() }),
  z.strictObject({ ...target, kind: z.literal('revoke'), reason: text() }),
  z.strictObject({ ...target, kind: z.literal('accept'), nextStep: text(), evidence: text() }),
  z.strictObject({
    ...target, kind: z.literal('outcome'), outcome: z.enum(['quote', 'won', 'lost']),
    occurredAt: at, evidence: text(), sourceId: uuid.optional(), currency: text(3).optional(),
    transactionRef: text(120).optional(), amount: text(32).optional(),
  }).refine(v => v.outcome === 'won' ? !!(v.transactionRef && v.currency && v.amount)
    : !(v.transactionRef || v.currency || v.amount)),
  z.strictObject({ ...target, kind: z.literal('correct'), eventId: uuid, reason: text() }),
]);
export type PurchaseCommand = z.infer<typeof commandSchema>;

export const purchaseQuery = z.strictObject({
  leadId: uuid.optional(), conversationId: uuid.optional(), cursor: uuid.optional(), sourceBefore: uuid.optional(), focusId: uuid.optional(), focusSourceId: uuid.optional(),
});

export function invalid(): never {
  throw new BadRequestException({ error: { code: 'PURCHASE_INVALID', message: '请核对采购项目、来源、时间和必填内容' } });
}
export function missing(): never {
  throw new NotFoundException({ error: { code: 'PURCHASE_NOT_FOUND', message: '未找到当前空间内可用的记录' } });
}
export function forbidden(): never {
  throw new ForbiddenException({ error: { code: 'PURCHASE_PERMISSION_REQUIRED', message: '请检查成员资格、负责人或管理员权限' } });
}
export function conflict(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}
