import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { heldReviewDrafts } from './outreach-recipient-review.store.js';
import { RECIPIENT_REVIEW_HOLD } from './outreach-recipient-review.js';
import { localEmailSuppression } from './outreach-dnc.checker.js';
import { lockOutreachContact } from './outreach-dispatch-lock.js';
import {
  BadRequestException,
  Inject,
  Optional,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, OutreachConsentStatus } from '@prisma/client';
import { AuditService } from '../shared/audit.service.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import {
  allowsEmailOutreach, ELIGIBILITY_DISABLED, OUTREACH_ELIGIBILITY_CHECKER, requiresEngineReview,
  type OutreachEligibilityChecker,
} from './outreach-eligibility.checker.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachDncChecker } from './outreach-dnc.checker.js';
import {
  evaluateConsentPolicy,
  normalizeCountry,
  type OutreachJurisdictionPolicy,
} from './outreach-jurisdiction.js';

export interface OutreachTenant {
  /** Set only after validating the worker's claimed jobs and workspace principal. */
  readonly senderActor?: import('../followup/service-principals.service.js').FollowupServiceActor<'outreach_send'>;
  /** Original authenticated session only. Workers have no employee session. */
  readonly jti?: string;
  readonly exp?: number;
  readonly initialExp?: number;
  readonly identityOnly?: boolean;
  userId: string;
  workspaceId: string;
  role: 'admin' | 'member';
}

export const OUTREACH_DNC_CHECKER = Symbol('OUTREACH_DNC_CHECKER');

export type OutreachEligibility =
  | {
      allowed: true;
      jurisdictionPolicy: OutreachJurisdictionPolicy;
      consentStatus: OutreachConsentStatus | 'MISSING';
    }
  | {
      allowed: false;
      code: string;
      message: string;
      jurisdictionPolicy: OutreachJurisdictionPolicy;
      consentStatus: OutreachConsentStatus | 'MISSING';
    };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function invalid(code: string, message: string): never {
  throw new BadRequestException({ error: { code, message } });
}

/**
 * 外联同意/法域/DNC 的发送前合规检查（M2 步 11-1）。
 * 结论是数据而不是异常：调用方（11-3 审批/11-2 发送）必须按 allowed=false fail closed。
 */
@Injectable()
export class OutreachConsentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(OUTREACH_DNC_CHECKER) private readonly dnc: OutreachDncChecker,
    @Inject(OUTREACH_ELIGIBILITY_CHECKER) private readonly checker: OutreachEligibilityChecker,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly crypto?: PiiCryptoService,
  ) {}

  async record(
    tenant: OutreachTenant,
    input: {
      contactRef: string;
      status: OutreachConsentStatus;
      source: string;
      lawfulBasis: string;
      evidence?: unknown;
    },
  ) {
    if (!UUID_RE.test(input.contactRef)) {
      invalid('VALIDATION_ERROR', 'contactRef must be a UUID');
    }
    if (!Object.values(OutreachConsentStatus).includes(input.status)) {
      invalid('VALIDATION_ERROR', 'status must be OPT_IN, OPT_OUT or UNKNOWN');
    }
    const source = input.source?.trim();
    const lawfulBasis = input.lawfulBasis?.trim();
    if (!source || source.length > 64) {
      invalid('VALIDATION_ERROR', 'source must be 1..64 characters');
    }
    if (!lawfulBasis || lawfulBasis.length > 64) {
      invalid('VALIDATION_ERROR', 'lawfulBasis must be 1..64 characters');
    }
    const row = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockOutreachContact(tx, tenant.workspaceId, input.contactRef);
      return tx.outreachConsent.create({
        data: {
          workspaceId: tenant.workspaceId,
          contactRef: input.contactRef,
          channel: 'email',
          status: input.status,
          source,
          lawfulBasis,
          evidence: (input.evidence ?? undefined) as Prisma.InputJsonValue | undefined,
        },
      });
    });
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.consent.recorded',
      target: input.contactRef,
      detail: { status: input.status, source },
    });
    return row;
  }

  async latest(tenant: OutreachTenant, contactRef: string) {
    if (!UUID_RE.test(contactRef)) {
      invalid('VALIDATION_ERROR', 'contactRef must be a UUID');
    }
    return this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachConsent.findFirst({
        where: {
          workspaceId: tenant.workspaceId,
          contactRef,
          channel: 'email',
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    );
  }

  async getLatest(tenant: OutreachTenant, contactRef: string) {
    const row = await this.latest(tenant, contactRef);
    if (!row) {
      throw new NotFoundException({
        error: { code: 'OUTREACH_CONSENT_NOT_FOUND', message: '尚无同意记录' },
      });
    }
    return row;
  }

  async eligibility(
    tenant: OutreachTenant,
    input: { contactRef: string; countryCode: string; email: string; companyName?: string | null },
  ): Promise<OutreachEligibility> {
    const consent = await this.latest(tenant, input.contactRef);
    const consentStatus = consent?.status ?? ('MISSING' as const);
    // 与发送门共用同一条法域同意判定梯（evaluateConsentPolicy），避免两份合规规则漂移。
    const policyDecision = evaluateConsentPolicy({
      countryCode: input.countryCode,
      consentStatus,
      ...(input.companyName !== undefined ? { companyName: input.companyName } : {}),
    });
    const jurisdictionPolicy = policyDecision.policy;
    if (!policyDecision.allowed) {
      return {
        allowed: false,
        code: policyDecision.code ?? 'JURISDICTION_REVIEW_REQUIRED',
        message: policyDecision.message ?? '该法域默认不发送',
        jurisdictionPolicy,
        consentStatus,
      };
    }
    if (!input.email || !input.email.includes('@')) {
      return {
        allowed: false,
        code: 'OUTREACH_DNC_EMAIL_REQUIRED',
        message: '缺少可检查的收件邮箱，无法通过 DNC 门',
        jurisdictionPolicy,
        consentStatus,
      };
    }
    const held = await this.prisma.withWorkspace(tenant.workspaceId, async tx => {
      const local = await localEmailSuppression(tx, tenant.workspaceId, this.crypto, input.email,
        { contactRef: input.contactRef, consentId: consent?.id ?? null });
      return local !== 'NO_LOCAL_MATCH' ||
        (await heldReviewDrafts(tx, tenant.workspaceId,
          [{ id: input.contactRef, recipientEmail: input.email, companyName: input.companyName }], this.crypto)).size > 0;
    }).catch(() => true);
    if (held) {
      return {
        allowed: false, code: RECIPIENT_REVIEW_HOLD,
        message: '该地址有待核或已确认的拒联记录，暂停营销邮件',
        jurisdictionPolicy, consentStatus,
      };
    }
    const suppressed = await this.dnc.check(tenant, [input.email]);
    const reasons = suppressed.get(input.email.trim().toLowerCase()) ?? [];
    if (reasons.length > 0) {
      return {
        allowed: false,
        code: 'OUTREACH_DNC_BLOCKED',
        message: '收件邮箱在禁联名单或全局抑制中',
        jurisdictionPolicy,
        consentStatus,
      };
    }
    if (!this.config.OUTREACH_ENGINE_ELIGIBILITY_ENABLED) {
      // 独立查询没有草稿及交付证据，无法认定是公司职能箱或独立手工收件人。
      return {
        allowed: false, code: ELIGIBILITY_DISABLED.code, jurisdictionPolicy, consentStatus,
        message: '个人联系点资格查询未开启。独立手工收件人和公司邮箱请在草稿批次中核验来源与发信条件',
      };
    }
    const checked = await this.checker.check(tenant, [input.email]).catch(() => null);
    const result = checked?.get(input.email.trim().toLowerCase());
    if (requiresEngineReview(result)) {
      return {
        allowed: false, jurisdictionPolicy: 'REVIEW_REQUIRED', consentStatus,
        code: 'JURISDICTION_EMBARGOED', message: '该收件人位于制裁禁运国家或地区，禁止发信',
      };
    }
    if (result?.diffusionCommerciale === false) {
      return {
        allowed: false, code: 'OUTREACH_COMMERCIAL_REFUSED', jurisdictionPolicy, consentStatus,
        message: '登记来源明确拒绝商业推介，禁止营销发送',
      };
    }
    if (!allowsEmailOutreach(result) || (normalizeCountry(input.countryCode) === 'FR' &&
        (!result?.buyerCompanyId || result.diffusionCommerciale === undefined))) {
      return {
        allowed: false,
        code: checked ? 'OUTREACH_ELIGIBILITY_BLOCKED' : 'OUTREACH_ELIGIBILITY_UNAVAILABLE',
        message: '未能确认当前联系点可发，暂不发送',
        jurisdictionPolicy, consentStatus,
      };
    }
    return { allowed: true, jurisdictionPolicy, consentStatus };
  }
}
