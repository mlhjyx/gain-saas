import { OUTREACH_JURISDICTION_VERSION } from '@gain-saas/shared';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma, type CampaignExecutionAuthorization } from '@prisma/client';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { AuditService } from '../shared/audit.service.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import {
  hashJson,
  hashOutreachAudience,
  hashOutreachDraftSet,
  hashOutreachDrafts,
} from '../outreach/outreach-content.js';
import { requireOutreachUser } from '../outreach/outreach-actor.js';
import { lockOutreachBatch } from '../outreach/outreach-dispatch-lock.js';
import { OUTREACH_PII_PURPOSE } from '../outreach/outreach-pii.constants.js';
import { CampaignTokenSigner } from './campaign-token.signer.js';
import { manualReplyFreezeDigest } from '../outreach/manual-reply-digest.js';
import type { State as ManualReplyState } from '../outreach/manual-reply.types.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface OutreachIssuerTenant {
  userId: string;
  workspaceId: string;
  role: 'admin' | 'member';
}

function conflict(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}
function assertAuthorizationCanRenewForSend(authorization: CampaignExecutionAuthorization | null): void {
  if (!authorization) {
    conflict('CAMPAIGN_AUTHORIZATION_INVALID', '批次关联的发信授权已不存在');
  }
  if (authorization.state === 'REVOKED' || authorization.revokedAt) {
    conflict('CAMPAIGN_AUTHORIZATION_REVOKED', '这批邮件的发信授权已被撤销');
  }
  if (authorization.state === 'CONSUMED' || authorization.uses >= authorization.maxUses) {
    conflict('CAMPAIGN_AUTHORIZATION_USES_EXHAUSTED', '这批邮件的发信授权次数已用完');
  }
}

function notFound(): never {
  throw new NotFoundException({
    error: { code: 'OUTREACH_BATCH_NOT_FOUND', message: '触达批次不存在' },
  });
}

/**
 * 触达批次的 ExecutionAuthorization v2 签发与绑定（P4-03 签发侧，关闭 P4-13 的工程前置）。
 *
 * 签发只读已批准批次的事实（批内草稿 + 已批准审批 + 内容哈希），派生 scope：
 * batchId / 收件人集合哈希 / 草稿集哈希 / caps（env 上界）/ schedule / budget / jurisdiction。
 * 哈希函数与消费端（outreach-authorization.consumer）共用 outreach-content.ts 的同一实现。
 * 幂等：批次已绑定「未过期的 ISSUED 授权」时直接返回；REVOKED/过期则签发新授权并改绑。
 * 管理员点批次发送时可按需签发，有效授权复用，撤销和用尽的授权不会在发送时自动重签。
 */
@Injectable()
export class OutreachAuthorizationIssuer {
  /** Non-JWT lab grant. Never call the campaign signer or expose a real send action. */
  static manualReplyGrant(
    actor: OutreachIssuerTenant,
    s: ManualReplyState,
    link: { batchId: string; draftId: string; approvalId: string; authorizationId: string },
  ) {
    const digest = manualReplyFreezeDigest(actor.workspaceId, s);
    if (actor.role !== 'admin' || !s.attempt || s.status !== 'UNCONFIRMED' ||
        (s.attempt.owner !== undefined && s.attempt.owner !== actor.userId) ||
        !s.approvalId || s.approvalId !== link.approvalId || s.digest !== digest ||
        !Number.isSafeInteger(s.expires) || s.expires <= Date.now()) {
      conflict('MANUAL_REPLY_CONFLICT', '请重新核对人工回信授权');
    }
    const { requestId, envelope } = s.attempt;
    return {
      planHash: digest,
      token: 'manual-reply-lab/' + link.authorizationId,
      scope: {
        schemaVersion: 'manual-reply/v1', mode: 'stub', workspaceId: actor.workspaceId,
        actorId: actor.userId, replyId: s.source.replyId, version: s.draft.version, requestId,
        sendId: envelope.sendId, mailboxId: s.source.mailboxId, contentHash: digest,
        headersHash: hashJson([envelope.messageId, envelope.inReplyTo, envelope.references]),
        batchId: link.batchId, draftId: link.draftId, approvalId: link.approvalId,
        authorizationId: link.authorizationId, expires: s.expires,
      },
    };
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly signer: CampaignTokenSigner,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly crypto?: PiiCryptoService,
  ) {}

  async issue(
    tenant: OutreachIssuerTenant,
    batchId: string,
    options: { forSend?: boolean; manualSingle?: boolean } = {},
  ) {
    requireOutreachUser(tenant);
    if (!UUID_RE.test(batchId)) notFound();
    const { batch, existing } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const foundBatch = await tx.outreachBatch.findFirst({
        where: { id: batchId, workspaceId: tenant.workspaceId, purpose: 'ORDINARY' },
        include: {
          drafts: { where: { purpose: 'ORDINARY', status: { notIn: ['REJECTED', 'DRAFT'] } }, orderBy: { createdAt: 'asc' } },
          approvals: {
            where: { purpose: 'ORDINARY', state: 'APPROVED' },
            orderBy: { decidedAt: 'desc' },
          },
        },
      });
      if (!foundBatch) notFound();
      const existingAuth = foundBatch.authorizationId
        ? await tx.campaignExecutionAuthorization.findFirst({
            where: { id: foundBatch.authorizationId, workspaceId: tenant.workspaceId },
          })
        : null;
      return { batch: foundBatch, existing: existingAuth };
    });
    if (batch.status !== 'QUEUED') {
      conflict('OUTREACH_BATCH_NOT_QUEUED', '只有已批准进入待发队列的批次可以签发执行授权');
    }
    const approvals = batch.approvals.filter((approval) => approval.contentHash === batch.contentHash);
    if (!batch.contentHash || !approvals.length) {
      conflict('OUTREACH_APPROVAL_MISSING', '批次缺少与当前内容匹配的批准，不能签发授权');
    }
    const allowExpiredForManualSingle = options.manualSingle === true;
    const approval =
      approvals.find((row) => row.expiresAt.getTime() > Date.now()) ??
      (allowExpiredForManualSingle ? approvals[0] : undefined);
    if (!approval) {
      conflict('OUTREACH_APPROVAL_EXPIRED', '批准已过期，需重新审批后才能签发授权');
    }
    const decryptedDrafts = batch.drafts.map((draft) => ({
      ...draft,
      recipientEmail: this.crypto
        ? this.crypto.decryptField(
            tenant.workspaceId,
            draft.recipientEmail,
            OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL,
          )
        : draft.recipientEmail,
    }));
    if (hashOutreachDrafts(decryptedDrafts) !== batch.contentHash) {
      conflict('OUTREACH_CONTENT_CHANGED', '批次内容与批准时不一致，不能签发授权');
    }
    if (batch.drafts.length === 0) {
      conflict('OUTREACH_BATCH_EMPTY', '批次内没有草稿');
    }

    const now = new Date();
    // 仍处于 ISSUED 且未过期的绑定授权直接交由消费端校验（已批准的单封 NOT_SENT 重试可复用原序号，新草稿仍受 uses < maxUses 约束）。
    if (
      existing &&
      existing.state === 'ISSUED' &&
      !existing.revokedAt &&
      existing.expiresAt.getTime() > now.getTime()
    ) {
      return { authorization: existing, created: false };
    }
    if (options.forSend && batch.authorizationId) assertAuthorizationCanRenewForSend(existing);

    const contactRefs = batch.drafts.map((draft) => draft.contactRef);
    const countries = [
      ...new Set(
        batch.drafts
          .map((draft) => (draft.countryCode ?? '').trim().toUpperCase())
          .filter((country) => country.length > 0),
      ),
    ].sort();
    const notAfter = new Date(
      now.getTime() + this.config.OUTREACH_AUTHZ_SCHEDULE_DAYS * 86_400_000,
    );
    const ttlMs = Math.max(
      60_000,
      Math.min(this.config.OUTREACH_AUTHZ_TTL_MINUTES * 60_000, notAfter.getTime() - now.getTime()),
    );
    const expiresAt = new Date(now.getTime() + ttlMs);
    const scope = {
      schemaVersion: 'campaign-authz/v2',
      campaignId: batch.campaignId,
      actions: [
        {
          type: 'outreach.email.send',
          batchId: batch.id,
          audience: {
            contactRefsHash: hashOutreachAudience(contactRefs),
            count: batch.drafts.length,
            sizeCap: this.config.OUTREACH_BATCH_MAX_RECIPIENTS,
          },
          template: {
            contentHash: batch.contentHash,
            draftSetHash: hashOutreachDraftSet(batch.drafts),
          },
          caps: {
            perMailboxDaily: this.config.OUTREACH_MAILBOX_DAILY_CAP,
            perMailboxWeekly: this.config.OUTREACH_MAILBOX_WEEKLY_CAP,
            perDomainHourly: this.config.OUTREACH_DOMAIN_HOURLY_CAP,
            batchMax: this.config.OUTREACH_BATCH_MAX_RECIPIENTS,
          },
          schedule: {
            notBefore: now.toISOString(),
            notAfter: notAfter.toISOString(),
          },
          jurisdiction: {
            policyVersion: OUTREACH_JURISDICTION_VERSION,
            allowedCountries: countries,
            deniedCountries: [] as string[],
          },
        },
      ],
    };
    const authorizationId = randomUUID();
    const token = await this.signer.sign(
      {
        authorizationId,
        workspaceId: tenant.workspaceId,
        // 无 campaign 的独立批次：claims 里的 campaign/revision 用批次自身承载（消费端按 DB 行校验）。
        campaignId: batch.campaignId ?? batch.id,
        revisionId: batch.id,
        planHash: batch.contentHash,
        scope,
      },
      Math.floor(ttlMs / 1000),
    );

    const authorization = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockOutreachBatch(tx, tenant.workspaceId, batchId);
      const current = await tx.outreachBatch.findFirst({
        where: { workspaceId: tenant.workspaceId, id: batchId },
      });
      if (
        current?.status !== 'QUEUED' ||
        current.authorizationId !== batch.authorizationId ||
        current.contentHash !== batch.contentHash ||
        (!allowExpiredForManualSingle && approval.expiresAt.getTime() <= Date.now())
      ) {
        conflict('OUTREACH_APPROVAL_CHANGED', '批次的状态、批准或授权已变化，请重新读取后签发');
      }
      if (options.forSend && current.authorizationId) {
        await tx.$executeRaw(Prisma.sql`
          SELECT id FROM public.campaign_execution_authorization
          WHERE id = ${current.authorizationId}::uuid AND workspace_id = ${tenant.workspaceId}::uuid
          FOR UPDATE
        `);
        const previous = await tx.campaignExecutionAuthorization.findFirst({
          where: { id: current.authorizationId, workspaceId: tenant.workspaceId },
        });
        assertAuthorizationCanRenewForSend(previous);
      }
      const row = await tx.campaignExecutionAuthorization.create({
        data: {
          id: authorizationId,
          workspaceId: tenant.workspaceId,
          campaignId: batch.campaignId ?? batch.id,
          revisionId: batch.id,
          planHash: batch.contentHash!,
          scope: scope as unknown as Prisma.InputJsonValue,
          token,
          state: 'ISSUED',
          maxUses: batch.drafts.length,
          uses: 0,
          expiresAt,
        },
      });
      await tx.outreachBatch.update({
        where: { id: batch.id },
        data: { authorizationId },
      });
      await tx.outreachBatchEvent.create({
        data: {
          workspaceId: tenant.workspaceId,
          batchId: batch.id,
          type: 'AUTHORIZATION_ISSUED',
          actor: tenant.userId,
          detail: {
            authorizationId,
            maxUses: batch.drafts.length,
            expiresAt: expiresAt.toISOString(),
          } as Prisma.InputJsonValue,
        },
      });
      return row;
    });
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.authorization.issued',
      target: batch.id,
      detail: { authorizationId, maxUses: batch.drafts.length },
    });
    return { authorization, created: true };
  }

  /**
   * 在调用方已开启的工作空间事务内签发并绑定 ExecutionAuthorization v2。
   * 供多选一键确认冻结路径原子使用：任一批次签发失败，整个事务回滚，不留半冻结批次。
   */
  async issueInTx(
    tx: Prisma.TransactionClient,
    tenant: OutreachIssuerTenant,
    batchId: string,
    options: { forSend?: boolean; manualSingle?: boolean } = {},
  ) {
    requireOutreachUser(tenant);
    if (!UUID_RE.test(batchId)) notFound();
    await lockOutreachBatch(tx, tenant.workspaceId, batchId);

    const batch = await tx.outreachBatch.findFirst({
      where: { id: batchId, workspaceId: tenant.workspaceId, purpose: 'ORDINARY' },
      include: {
        drafts: { where: { purpose: 'ORDINARY', status: { notIn: ['REJECTED', 'DRAFT'] } }, orderBy: { createdAt: 'asc' } },
        approvals: {
          where: { purpose: 'ORDINARY', state: 'APPROVED' },
          orderBy: { decidedAt: 'desc' },
        },
      },
    });
    if (!batch) notFound();
    const existing = batch.authorizationId
      ? await tx.campaignExecutionAuthorization.findFirst({
          where: { id: batch.authorizationId, workspaceId: tenant.workspaceId },
        })
      : null;

    if (batch.status !== 'QUEUED') {
      conflict('OUTREACH_BATCH_NOT_QUEUED', '只有已批准进入待发队列的批次可以签发执行授权');
    }
    const approvals = batch.approvals.filter((approval) => approval.contentHash === batch.contentHash);
    if (!batch.contentHash || !approvals.length) {
      conflict('OUTREACH_APPROVAL_MISSING', '批次缺少与当前内容匹配的批准，不能签发授权');
    }
    const allowExpiredForManualSingle = options.manualSingle === true;
    const approval =
      approvals.find((row) => row.expiresAt.getTime() > Date.now()) ??
      (allowExpiredForManualSingle ? approvals[0] : undefined);
    if (!approval) {
      conflict('OUTREACH_APPROVAL_EXPIRED', '批准已过期，需重新审批后才能签发授权');
    }
    const decryptedDrafts = batch.drafts.map((draft) => ({
      ...draft,
      recipientEmail: this.crypto
        ? this.crypto.decryptField(
            tenant.workspaceId,
            draft.recipientEmail,
            OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL,
          )
        : draft.recipientEmail,
    }));
    if (hashOutreachDrafts(decryptedDrafts) !== batch.contentHash) {
      conflict('OUTREACH_CONTENT_CHANGED', '批次内容与批准时不一致，不能签发授权');
    }
    if (batch.drafts.length === 0) {
      conflict('OUTREACH_BATCH_EMPTY', '批次内没有草稿');
    }

    const now = new Date();
    if (
      existing &&
      existing.state === 'ISSUED' &&
      !existing.revokedAt &&
      existing.expiresAt.getTime() > now.getTime()
    ) {
      return { authorization: existing, created: false };
    }
    if (options.forSend && batch.authorizationId) {
      assertAuthorizationCanRenewForSend(existing);
    }

    const contactRefs = batch.drafts.map((draft) => draft.contactRef);
    const countries = [
      ...new Set(
        batch.drafts
          .map((draft) => (draft.countryCode ?? '').trim().toUpperCase())
          .filter((country) => country.length > 0),
      ),
    ].sort();
    const notAfter = new Date(
      now.getTime() + this.config.OUTREACH_AUTHZ_SCHEDULE_DAYS * 86_400_000,
    );
    const ttlMs = Math.max(
      60_000,
      Math.min(this.config.OUTREACH_AUTHZ_TTL_MINUTES * 60_000, notAfter.getTime() - now.getTime()),
    );
    const expiresAt = new Date(now.getTime() + ttlMs);
    const scope = {
      schemaVersion: 'campaign-authz/v2',
      campaignId: batch.campaignId,
      actions: [
        {
          type: 'outreach.email.send',
          batchId: batch.id,
          audience: {
            contactRefsHash: hashOutreachAudience(contactRefs),
            count: batch.drafts.length,
            sizeCap: this.config.OUTREACH_BATCH_MAX_RECIPIENTS,
          },
          template: {
            contentHash: batch.contentHash,
            draftSetHash: hashOutreachDraftSet(batch.drafts),
          },
          caps: {
            perMailboxDaily: this.config.OUTREACH_MAILBOX_DAILY_CAP,
            perMailboxWeekly: this.config.OUTREACH_MAILBOX_WEEKLY_CAP,
            perDomainHourly: this.config.OUTREACH_DOMAIN_HOURLY_CAP,
            batchMax: this.config.OUTREACH_BATCH_MAX_RECIPIENTS,
          },
          schedule: {
            notBefore: now.toISOString(),
            notAfter: notAfter.toISOString(),
          },
          jurisdiction: {
            policyVersion: OUTREACH_JURISDICTION_VERSION,
            allowedCountries: countries,
            deniedCountries: [] as string[],
          },
        },
      ],
    };
    const authorizationId = randomUUID();
    const token = await this.signer.sign(
      {
        authorizationId,
        workspaceId: tenant.workspaceId,
        campaignId: batch.campaignId ?? batch.id,
        revisionId: batch.id,
        planHash: batch.contentHash,
        scope,
      },
      Math.floor(ttlMs / 1000),
    );

    const row = await tx.campaignExecutionAuthorization.create({
      data: {
        id: authorizationId,
        workspaceId: tenant.workspaceId,
        campaignId: batch.campaignId ?? batch.id,
        revisionId: batch.id,
        planHash: batch.contentHash!,
        scope: scope as unknown as Prisma.InputJsonValue,
        token,
        state: 'ISSUED',
        maxUses: batch.drafts.length,
        uses: 0,
        expiresAt,
      },
    });
    await tx.outreachBatch.update({
      where: { id: batch.id },
      data: { authorizationId },
    });
    await tx.outreachBatchEvent.create({
      data: {
        workspaceId: tenant.workspaceId,
        batchId: batch.id,
        type: 'AUTHORIZATION_ISSUED',
        actor: tenant.userId,
        detail: {
          authorizationId,
          maxUses: batch.drafts.length,
          expiresAt: expiresAt.toISOString(),
        } as Prisma.InputJsonValue,
      },
    });
    return { authorization: row, created: true };
  }

  /**
   * 正式单封人工回复的一次性 ExecutionAuthorization v2 签发（绑定冻结摘要、回复/版本/请求/尝试/信箱与父引用）。
   * 仅由人工回复确认入队事务内部调用，绝不暴露给普通批次签发端点。
   */
  async issueManualReplyInTx(
    tx: Prisma.TransactionClient,
    tenant: OutreachIssuerTenant,
    input: {
      batchId: string;
      draftId: string;
      approvalId: string;
      replyId: string;
      version: number;
      requestId: string;
      sendId: string;
      mailboxId: string;
      contactRef: string;
      countryCode: string | null;
      contentHash: string;
      headersHash: string;
      expiresAt: Date;
    },
  ) {
    requireOutreachUser(tenant);
    if (tenant.role !== 'admin') {
      conflict('MANUAL_REPLY_CONFLICT', '仅管理员可签发人工回复执行授权');
    }
    const now = new Date();
    const maxSchedule = new Date(
      now.getTime() + this.config.OUTREACH_AUTHZ_SCHEDULE_DAYS * 86_400_000,
    );
    const maxTtl = new Date(now.getTime() + this.config.OUTREACH_AUTHZ_TTL_MINUTES * 60_000);
    const effectiveExpiryMs = Math.min(input.expiresAt.getTime(), maxSchedule.getTime(), maxTtl.getTime());
    if (effectiveExpiryMs <= now.getTime()) {
      conflict('APPROVAL_EXPIRED', '批准已过期，无法签发人工回复授权');
    }
    const expiresAt = new Date(effectiveExpiryMs);
    const ttlSec = Math.max(1, Math.floor((effectiveExpiryMs - now.getTime()) / 1000));
    const country = (input.countryCode ?? '').trim().toUpperCase();
    const allowedCountries = country ? [country] : [];
    const authorizationId = randomUUID();
    const scope = {
      schemaVersion: 'campaign-authz/v2',
      purpose: 'MANUAL_REPLY',
      campaignId: null,
      actions: [
        {
          type: 'outreach.email.send',
          batchId: input.batchId,
          audience: {
            contactRefsHash: hashOutreachAudience([input.contactRef]),
            count: 1,
            sizeCap: 1,
          },
          template: {
            contentHash: input.contentHash,
            draftSetHash: hashOutreachDraftSet([{ id: input.draftId, contentHash: input.contentHash }]),
          },
          caps: {
            perMailboxDaily: this.config.OUTREACH_MAILBOX_DAILY_CAP,
            perMailboxWeekly: this.config.OUTREACH_MAILBOX_WEEKLY_CAP,
            perDomainHourly: this.config.OUTREACH_DOMAIN_HOURLY_CAP,
            batchMax: 1,
          },
          schedule: {
            notBefore: now.toISOString(),
            notAfter: expiresAt.toISOString(),
          },
          jurisdiction: {
            policyVersion: OUTREACH_JURISDICTION_VERSION,
            allowedCountries,
            deniedCountries: [] as string[],
          },
          manualReply: {
            replyId: input.replyId,
            version: input.version,
            requestId: input.requestId,
            sendId: input.sendId,
            mailboxId: input.mailboxId,
            draftId: input.draftId,
            approvalId: input.approvalId,
            headersHash: input.headersHash,
          },
        },
      ],
    };
    const token = await this.signer.sign(
      {
        authorizationId,
        workspaceId: tenant.workspaceId,
        campaignId: input.batchId,
        revisionId: input.batchId,
        planHash: input.contentHash,
        scope,
      },
      ttlSec,
    );
    const row = await tx.campaignExecutionAuthorization.create({
      data: {
        id: authorizationId,
        workspaceId: tenant.workspaceId,
        purpose: 'MANUAL_REPLY',
        campaignId: input.batchId,
        revisionId: input.batchId,
        planHash: input.contentHash,
        scope: scope as unknown as Prisma.InputJsonValue,
        token,
        state: 'ISSUED',
        maxUses: 1,
        uses: 0,
        expiresAt,
      },
    });
    return { authorization: row, created: true };
  }
}
