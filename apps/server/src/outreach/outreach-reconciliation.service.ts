import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { recordServiceAudit, requireServiceActor, type FollowupServiceActor } from '../followup/service-principals.service.js';
import { AuditService } from '../shared/audit.service.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { operationalMailboxScope } from './mailbox-operational-scope.js';
import type { OutreachTenant } from './outreach-consent.service.js';

export type ReconciliationCode =
  | 'HANDOFF_UNCONFIRMED'
  | 'SENT_WITHOUT_MESSAGE_ID'
  | 'SEND_WITHOUT_AUTHORIZATION_USE'
  | 'DRAFT_MISSING'
  | 'LEDGER_SENT_DRAFT_NOT_SENT'
  | 'DRAFT_SENT_WITHOUT_LEDGER'
  | 'DUPLICATE_SENT_ATTEMPTS'
  | 'SKIPPED_WITHOUT_REASON';

export interface ReconciliationDiscrepancy {
  code: ReconciliationCode;
  batchId: string;
  draftId: string;
  sendId?: string;
  messageId?: string;
}

export interface ReconciliationResult {
  day: string;
  counts: { sends: number; draftsInScope: number };
  discrepancies: ReconciliationDiscrepancy[];
  ok: boolean;
  limitations: string[];
}

function utcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

/**
 * 发送台账日对账（P4-14，E5-12 的「自己的账」半边）：
 * 核对 outreach_send 与草稿状态、授权消费、消息 id 的勾稽关系，任何缺口即 ok=false 并逐条列出。
 * 外部半边（SMTP/信箱已发送数、供应商回执）需要真实收发凭据，属发车后的对账验收。
 * 无 schema 变更；纯只读查询。
 */
@Injectable()
export class OutreachReconciliationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async reconcile(tenant: OutreachTenant, dayInput?: Date): Promise<ReconciliationResult> {
    const result = await this.inspect(tenant.workspaceId, dayInput, tenant);
    await this.audit.record({
      realm: 'tenant', actorId: tenant.userId, workspaceId: tenant.workspaceId,
      action: 'outreach.reconciliation.checked', target: result.day,
      detail: { ok: result.ok, discrepancies: result.discrepancies.length },
    });
    return result;
  }

  async reconcileForWorker(actor: FollowupServiceActor<'outreach_reconciliation'>, day: Date) {
    return this.prisma.withWorkspace(actor.workspaceId, async tx => {
      await requireServiceActor(tx, actor, 'outreach_reconciliation');
      const result = await this.inspect(actor.workspaceId, day, null);
      await recordServiceAudit(tx, actor, 'outreach.reconciliation.checked', result.day, 'scheduled_reconciliation', {
        ok: result.ok, discrepancies: result.discrepancies.length,
      });
      return result;
    });
  }

  private async inspect(
    workspaceId: string,
    dayInput: Date | undefined,
    viewer: OutreachTenant | null,
  ): Promise<ReconciliationResult> {
    const day = utcDay(dayInput ?? new Date(Date.now() - 86_400_000));
    const dayEnd = new Date(day.getTime() + 86_400_000);
    const { sends, drafts, batchDrafts, allSentForDrafts } = await this.prisma.withWorkspace(
      workspaceId,
      async (tx) => {
        // The scheduled principal has already been verified in reconcileForWorker.
        // The interactive report retains every anomaly, even for a hidden sender.
        const access = viewer ? await operationalMailboxScope(tx, viewer, this.config) : null;
        const sendRows = await tx.outreachSend.findMany({
          where: {
            workspaceId: workspaceId,
            createdAt: { gte: day, lt: dayEnd },
          },
          select: {
            id: true,
            batchId: true,
            draftId: true,
            status: true,
            deliveryState: true,
            messageId: true,
            ...(access?.reader || access?.hiddenLegacyDomains.length ? { mailboxAddress: true } : {}),
            ...(access?.reader ? { batch: { select: { mailboxId: true, workspaceId: true } } } : {}),
            authorizationId: true,
            authorizationUse: true,
            error: true,
          },
        });
        const batchIdList = [...new Set(sendRows.map((send) => send.batchId))];
        const draftIdList = [...new Set(sendRows.map((send) => send.draftId))];
        const draftRows =
          draftIdList.length > 0
            ? await tx.outreachDraft.findMany({
                where: { id: { in: draftIdList } },
                select: { id: true, status: true },
              })
            : [];
        const batchDraftRows =
          batchIdList.length > 0
            ? await tx.outreachDraft.findMany({
                where: { batchId: { in: batchIdList }, status: 'SENT' },
                select: { id: true, batchId: true },
              })
            : [];
        const allSentRows =
          batchDraftRows.length > 0
            ? await tx.outreachSend.findMany({
                where: {
                  workspaceId: workspaceId,
                  draftId: { in: batchDraftRows.map((draft) => draft.id) },
                  status: 'SENT',
                },
                select: { draftId: true },
              })
            : [];
        return {
          sends: sendRows.map((row) => {
            const address = row.mailboxAddress?.trim().toLowerCase();
            const messageId = row.messageId?.toLowerCase();
            const canReadSender = access?.reader
              ? row.batch?.workspaceId === workspaceId &&
                !!row.batch.mailboxId &&
                !!address &&
                access.reader.addressesById.get(row.batch.mailboxId) === address &&
                messageId?.endsWith('@' + address.split('@')[1])
              : !access?.hiddenLegacyDomains.some(
                  (domain) => !address || address.endsWith('@' + domain) || messageId?.endsWith('@' + domain),
                );
            return { ...row, canReadSender };
          }),
          drafts: draftRows,
          batchDrafts: batchDraftRows,
          allSentForDrafts: allSentRows,
        };
      },
    );
    const draftStatus = new Map(drafts.map((draft) => [draft.id, draft.status]));
    const everSent = new Set(allSentForDrafts.map((row) => row.draftId));

    const discrepancies: ReconciliationDiscrepancy[] = [];
    const sentPerDraft = new Map<string, number>();
    for (const send of sends) {
      if (send.deliveryState === 'UNCONFIRMED' || (send.status === 'FAILED' && !send.deliveryState)) {
        discrepancies.push({
          code: 'HANDOFF_UNCONFIRMED',
          batchId: send.batchId,
          draftId: send.draftId,
          sendId: send.id,
          ...(send.messageId && send.canReadSender ? { messageId: send.messageId } : {}),
        });
      }
      if (send.status === 'SENT') {
        if (!send.messageId) {
          discrepancies.push({
            code: 'SENT_WITHOUT_MESSAGE_ID',
            batchId: send.batchId,
            draftId: send.draftId,
            sendId: send.id,
          });
        }
        if (!send.authorizationId || send.authorizationUse === null) {
          discrepancies.push({
            code: 'SEND_WITHOUT_AUTHORIZATION_USE',
            batchId: send.batchId,
            draftId: send.draftId,
            sendId: send.id,
          });
        }
        sentPerDraft.set(send.draftId, (sentPerDraft.get(send.draftId) ?? 0) + 1);
      }
      if (send.status === 'SKIPPED' && !send.error) {
        discrepancies.push({
          code: 'SKIPPED_WITHOUT_REASON',
          batchId: send.batchId,
          draftId: send.draftId,
          sendId: send.id,
        });
      }
      const status = draftStatus.get(send.draftId);
      if (status === undefined) {
        discrepancies.push({
          code: 'DRAFT_MISSING',
          batchId: send.batchId,
          draftId: send.draftId,
          sendId: send.id,
        });
      } else if (send.status === 'SENT' && status !== 'SENT') {
        discrepancies.push({
          code: 'LEDGER_SENT_DRAFT_NOT_SENT',
          batchId: send.batchId,
          draftId: send.draftId,
          sendId: send.id,
        });
      }
    }
    for (const draft of batchDrafts) {
      if (!everSent.has(draft.id)) {
        discrepancies.push({
          code: 'DRAFT_SENT_WITHOUT_LEDGER',
          batchId: draft.batchId,
          draftId: draft.id,
        });
      }
    }
    for (const [draftId, count] of sentPerDraft) {
      if (count > 1) {
        const sample = sends.find((send) => send.draftId === draftId)!;
        discrepancies.push({
          code: 'DUPLICATE_SENT_ATTEMPTS',
          batchId: sample.batchId,
          draftId,
        });
      }
    }

    const result: ReconciliationResult = {
      day: day.toISOString().slice(0, 10),
      counts: { sends: sends.length, draftsInScope: batchDrafts.length },
      discrepancies,
      ok: discrepancies.length === 0,
      limitations: [
        '只核对本系统台账内部勾稽；信箱服务商/供应商侧已发送数需要真实收发凭据后接入（E5-12 外部半边）',
        'SKIPPED 草稿不计入 DRAFT_SENT_WITHOUT_LEDGER（跳过不是发送）',
      ],
    };
    return result;
  }

  parseDay(value: unknown): Date | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      invalid('date 必须是 YYYY-MM-DD');
    }
    const parsed = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime())) invalid('date 不是合法日期');
    return parsed;
  }
}
