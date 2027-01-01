import { requiresVerifiedMarketingConsent, normalizeCountryCode } from '@gain-saas/shared';
import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { EngineHttp } from '../bff/engine-http.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { OutreachTenant } from './outreach-consent.service.js';

export const OUTREACH_ELIGIBILITY_CHECKER = Symbol('OUTREACH_ELIGIBILITY_CHECKER');
export const ELIGIBILITY_DISABLED = {
  code: 'OUTREACH_ELIGIBILITY_DISABLED',
  message: '联系资格查询未开启，无法确认当前联系点及送达风险，暂不发送',
} as const;

/** 引擎四态（discovery/contact-point-verification-state.ts）。 */
export type EngineEligibilityState = 'VALID' | 'INVALID' | 'CATCH_ALL_RISKY' | 'UNKNOWN';

export type EngineRecommendedChannel = 'email' | 'linkedin_first' | 'manual_review';

export interface EngineEligibilityD3Policy {
  emailPolicy: string;
  emailAllowedNow: boolean;
  complianceTag: string;
  requiresArticle14Notice: boolean;
  recommendedSequence: string[];
}

export interface EngineEligibilityCatchAllPolicy {
  mode: 'OFF' | 'SHADOW' | 'LIMITED' | 'ON';
  minScore: number;
  allowed: boolean;
  tier: 'normal' | 'gray' | 'suppressed';
  domainDailyCap?: number;
  mailboxDailyCap?: number;
}

export interface EngineEligibilityResult {
  buyerCompanyId?: string | null;
  countryCode?: string | null;
  diffusionCommerciale?: boolean | null;
  found: boolean;
  contactPointId?: string | null;
  state: EngineEligibilityState;
  score: number | null;
  /** 仅在当前联系点、核验状态、法域及送达风险策略均一致时接受 outreach。 */
  allowedActions: string[];
  /** 引擎根据市场和邮箱核验结果推荐的首选渠道。 */
  recommendedChannel?: EngineRecommendedChannel;
  /** 全市场 catch-all 送达控量策略（非 CATCH_ALL_RISKY 时为 null；旧镜像不返回时为 undefined）。 */
  catchAllPolicy?: EngineEligibilityCatchAllPolicy | null;
  /** Batch 1.4-C：引擎侧 D3 法域多通道合规裁决（旧镜像不返回时为 undefined）。 */
  d3Policy?: EngineEligibilityD3Policy | null;
}

const ENGINE_EMBARGOED_TAG_RE = /^(KP|IR|SY|CU):/iu;

/** 引擎标记为禁运国（KP/IR/SY/CU）时始终拦截。 */
export function isEmbargoedEnginePolicy(result: EngineEligibilityResult | undefined): boolean {
  const d3 = result?.d3Policy;
  return Boolean(d3 && ENGINE_EMBARGOED_TAG_RE.test(d3.complianceTag));
}

/** 禁运国单独返回不可覆盖的错误码，其他限制保留在实际资格判断。 */
export function requiresEngineReview(result: EngineEligibilityResult | undefined): boolean {
  return isEmbargoedEnginePolicy(result);
}

/** 预检、资格查询与发送共用。已绑定的草稿不能借用同邮箱另一联系点的资格。 */
export function allowsEmailOutreach(
  result: EngineEligibilityResult | undefined,
  contactPointId?: string | null,
): boolean {
  if (!result?.found) return false;
  if (contactPointId && result.contactPointId !== contactPointId) return false;
  if (isEmbargoedEnginePolicy(result)) return false;

  if (result.diffusionCommerciale === false || result.d3Policy?.emailAllowedNow === false ||
      !result.allowedActions.includes('outreach')) return false;

  return passesDeliveryRisk(result);
}

/** Only the original, verified inbound thread can use the engine's reply-only action. */
export function allowsVerifiedReply(
  result: EngineEligibilityResult | undefined,
  contactPointId: string | null,
  countryCode: string | null,
): boolean {
  if (!requiresVerifiedMarketingConsent(countryCode)) return allowsEmailOutreach(result, contactPointId);
  return Boolean(result?.found && (!contactPointId || result.contactPointId === contactPointId) &&
    normalizeCountryCode(result.countryCode) === normalizeCountryCode(countryCode) &&
    !isEmbargoedEnginePolicy(result) && result.diffusionCommerciale !== false &&
    result.d3Policy?.emailPolicy === 'CONSENT_REQUIRED' && result.allowedActions.includes('reply') &&
    passesDeliveryRisk(result));
}

function passesDeliveryRisk(result: EngineEligibilityResult): boolean {
  if (result.state === 'VALID') return !result.catchAllPolicy;
  const risk = result.catchAllPolicy;
  return result.state === 'CATCH_ALL_RISKY' && !!risk?.allowed &&
    (risk.mode === 'LIMITED' || risk.mode === 'ON') && risk.tier !== 'suppressed';
}

// 仅允许发送服务在核实当前交付及本空间邮件同意后补查，不能透传客户端输入。
export interface ExactContact {
  contactPointId?: string;
  buyerCompanyId?: string;
  hasPurposeEvidence?: boolean;
  hasExplicitConsent?: boolean;
}

export interface OutreachEligibilityChecker {
  /**
   * 引擎联系人可触达性预检（P1-16）：canonical email → 结果；查无此点必须明确返回
   * found=false（引擎不可达/畸形响应由实现抛错，调用方整批 fail-closed）。
   */
  check(
    tenant: OutreachTenant,
    emails: readonly string[],
    exact?: ExactContact,
  ): Promise<Map<string, EngineEligibilityResult>>;
}

const ELIGIBILITY_MAX_EMAILS = 50; // 引擎 OUTREACH_ELIGIBILITY_BATCH_TOO_LARGE 上限

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 发送前可投递性预检（缺口 3）：调用引擎 `POST /outreach/contact-eligibility`
 * （服务令牌 = OUTREACH_ENGINE_SERVICE_TOKEN，与 DNC suppress 同一枚）。
 * 引擎按规范化密文等值匹配 contact_point，返回四态与 allowedActions；
 * 引擎文档明示接线语义：不可达时调用方 fail closed。
 */
@Injectable()
export class EngineContactEligibilityChecker implements OutreachEligibilityChecker {
  constructor(
    private readonly engine: EngineHttp,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async check(
    tenant: OutreachTenant,
    emails: readonly string[],
    exact?: ExactContact,
  ): Promise<Map<string, EngineEligibilityResult>> {
    if (emails.length === 0) return new Map();
    const canonical = [...new Set(emails.map((email) => email.trim().toLowerCase()))].filter(
      (email) => EMAIL_RE.test(email),
    );
    if (exact && (canonical.length !== 1 || (!exact.buyerCompanyId && !exact.contactPointId))) {
      throw new Error('精确核验需要单一邮箱及对应的公司或联系点');
    }
    const out = new Map<string, EngineEligibilityResult>();
    // 引擎单批 ≤50：分块串行（批内几十封，最多两三块）
    for (let i = 0; i < canonical.length; i += ELIGIBILITY_MAX_EMAILS) {
      const chunk = canonical.slice(i, i + ELIGIBILITY_MAX_EMAILS);
      const result = await this.engine.call(tenant, 'POST', '/outreach/contact-eligibility', {
        // 引擎 DTO 必填 workspaceId(ValidationPipe whitelist → 缺失即 400)
        body: { workspaceId: tenant.workspaceId, emails: chunk, ...exact },
        headers: { 'x-service-token': this.config.OUTREACH_ENGINE_SERVICE_TOKEN ?? '' },
        timeoutMs: 10_000,
      });
      if (result.status >= 400) {
        throw new Error(`可触达性检查失败（HTTP ${result.status}）`);
      }
      const body = result.body as { data?: { results?: unknown } };
      if (!Array.isArray(body?.data?.results)) {
        throw new Error('可触达性响应格式不合法：缺少 data.results');
      }
      const byHash = new Map<string, EngineEligibilityResult>();
      for (const row of body.data.results as Array<Record<string, unknown>>) {
        if (typeof row.emailHash !== 'string' || byHash.has(row.emailHash)) {
          throw new Error('可触达性响应格式不合法：条目缺少或重复 emailHash');
        }
        if (typeof row.found !== 'boolean' || !Array.isArray(row.allowedActions) ||
            !['VALID', 'INVALID', 'UNKNOWN', 'CATCH_ALL_RISKY'].includes(String(row.state)) ||
            (!row.found && (row.state !== 'UNKNOWN' || row.contactPointId != null ||
              row.allowedActions.length > 0 || row.d3Policy != null || row.catchAllPolicy != null))) {
          throw new Error('可触达性响应格式不合法：联系点结果不一致');
        }
        const recChannel =
          row.recommendedChannel === 'email' ||
          row.recommendedChannel === 'linkedin_first' ||
          row.recommendedChannel === 'manual_review'
            ? row.recommendedChannel
            : undefined;
        const caRaw =
          row.catchAllPolicy && typeof row.catchAllPolicy === 'object'
            ? (row.catchAllPolicy as Record<string, unknown>)
            : null;
        const caMode =
          caRaw?.mode === 'OFF' ||
          caRaw?.mode === 'SHADOW' ||
          caRaw?.mode === 'LIMITED' ||
          caRaw?.mode === 'ON'
            ? caRaw.mode
            : undefined;
        const caTier =
          caRaw?.tier === 'normal' || caRaw?.tier === 'gray' || caRaw?.tier === 'suppressed'
            ? caRaw.tier
            : undefined;
        const catchAllPolicy: EngineEligibilityCatchAllPolicy | null | undefined =
          row.catchAllPolicy === null
            ? null
            : caRaw && caMode && caTier && typeof caRaw.minScore === 'number'
              ? {
                  mode: caMode,
                  minScore: caRaw.minScore,
                  allowed: caRaw.allowed === true,
                  tier: caTier,
                  ...(typeof caRaw.domainDailyCap === 'number'
                    ? { domainDailyCap: caRaw.domainDailyCap }
                    : {}),
                  ...(typeof caRaw.mailboxDailyCap === 'number'
                    ? { mailboxDailyCap: caRaw.mailboxDailyCap }
                    : {}),
                }
              : undefined;
        const d3Raw = row.d3Policy && typeof row.d3Policy === 'object' ? (row.d3Policy as Record<string, unknown>) : null;
        const d3Policy: EngineEligibilityD3Policy | null | undefined =
          row.d3Policy === null
            ? null
            : d3Raw && typeof d3Raw.emailPolicy === 'string' && typeof d3Raw.complianceTag === 'string'
              ? {
                  emailPolicy: d3Raw.emailPolicy,
                  emailAllowedNow: d3Raw.emailAllowedNow === true,
                  complianceTag: d3Raw.complianceTag,
                  requiresArticle14Notice: d3Raw.requiresArticle14Notice === true,
                  recommendedSequence: Array.isArray(d3Raw.recommendedSequence)
                    ? d3Raw.recommendedSequence.filter((s): s is string => typeof s === 'string')
                    : [],
                }
              : undefined;
        if ((row.d3Policy != null && !d3Policy) || (row.catchAllPolicy != null && !catchAllPolicy) ||
          [caRaw?.domainDailyCap, caRaw?.mailboxDailyCap].some(
            (cap) => cap !== undefined && (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap < 0),
          )) {
          throw new Error('可触达性响应格式不合法：法域或送达风险策略无效');
        }
        if ((row.diffusionCommerciale != null && typeof row.diffusionCommerciale !== 'boolean') ||
            (row.countryCode != null && typeof row.countryCode !== 'string') ||
            (row.buyerCompanyId != null && typeof row.buyerCompanyId !== 'string')) {
          throw new Error('可触达性响应格式不合法：公司信息无效');
        }
        byHash.set(row.emailHash, {
          buyerCompanyId: row.buyerCompanyId as string | null | undefined,
          countryCode: row.countryCode as string | null | undefined,
          diffusionCommerciale: row.diffusionCommerciale as boolean | null | undefined,
          found: row.found === true,
          contactPointId: typeof row.contactPointId === 'string' ? row.contactPointId : null,
          state: (row.state as EngineEligibilityState) ?? 'UNKNOWN',
          score: typeof row.score === 'number' ? row.score : null,
          allowedActions: Array.isArray(row.allowedActions)
            ? row.allowedActions.filter((a): a is string => typeof a === 'string')
            : [],
          ...(recChannel !== undefined ? { recommendedChannel: recChannel } : {}),
          ...(catchAllPolicy !== undefined ? { catchAllPolicy } : {}),
          ...(d3Policy !== undefined ? { d3Policy } : {}),
        });
      }
      for (const email of chunk) {
        // 明确查无此点与缺失响应不同，后者不能给手工或公司邮箱提供放行依据。
        const hash = createHash('sha256').update(email).digest('hex');
        const row = byHash.get(hash);
        if (!row) throw new Error('可触达性响应缺失联系点结果');
        out.set(email, row);
      }
    }
    return out;
  }
}
