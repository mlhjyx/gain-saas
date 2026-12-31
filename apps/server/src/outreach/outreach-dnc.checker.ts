import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  canonicalizeSuppressionChannel,
  type ChannelSuppressionStatus,
  type WorkspaceSuppressionChannelType,
} from '@gain-saas/shared';
import type { Prisma } from '@prisma/client';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { checkLocalSuppression } from './local-suppression-protection.js';
import { EngineHttp } from '../bff/engine-http.js';
import type { OutreachTenant } from './outreach-consent.service.js';

export interface DncChannelCheckInput {
  type: WorkspaceSuppressionChannelType;
  value: string;
}

export interface DncChannelCheckResult extends ChannelSuppressionStatus {
  type: WorkspaceSuppressionChannelType;
  value: string;
  reasons: string[];
  legacyPhoneKeysChecked?: true;
  exactWorkspaceReasons?: readonly string[];
  hasUnprovenWorkspaceParent?: boolean;
}

export function dncChannelKey(
  type: WorkspaceSuppressionChannelType,
  canonicalValue: string,
): string {
  return `${type}\n${canonicalValue}`;
}

export const DNC_CONTACT_CHANGED = 'tenant:contact_changed';
export const DNC_RECIPIENT_REVIEW = 'tenant:recipient_review';

export const noLocalSuppressionKeys = {
  enabled: false,
  requireKeyring(): never { throw new Error('LOCAL_SUPPRESSION_KEYS_UNAVAILABLE'); },
};

export async function localEmailSuppression(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  crypto: PiiCryptoService | undefined,
  address: string | null,
  target?: { contactRef: string; consentId?: string | null },
  purpose: 'OUTREACH' | 'MANUAL_REPLY' = 'OUTREACH',
) {
  const consentId = target?.consentId === undefined && target
    ? (await tx.outreachConsent.findFirst({
        where: { workspaceId, contactRef: target.contactRef, channel: 'email' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      }))?.id
    : target?.consentId;
  return checkLocalSuppression(tx, crypto ?? noLocalSuppressionKeys, {
    workspaceId, address, purpose, at: new Date(),
    contact: consentId && target ? { kind: 'LOCAL_CONSENT', contactRef: target.contactRef, basisId: consentId } : null,
  });
}

export interface OutreachDncChecker {
  /** Returns canonical email → suppression reasons; absent = not suppressed. */
  check(
    tenant: OutreachTenant,
    emails: readonly string[],
  ): Promise<Map<string, string[]>>;

  /**
   * 批量校验 email / phone / whatsapp 多通道工作空间禁联与平台硬退信（fail-closed）。
   * 返回键为 `dncChannelKey(type, canonicalValue)`。
   */
  checkChannels(
    tenant: OutreachTenant,
    channels: readonly DncChannelCheckInput[],
  ): Promise<Map<string, DncChannelCheckResult>>;
}

/**
 * gain-saas 侧的 DNC 预检：
 * - `check`：调用引擎 `POST /outreach/dnc/check`（发信批次等纯邮箱场景）；
 * - `checkChannels`：调用引擎 `POST /outreach/dnc/workspace/check-channels`（T0/T1 覆盖 email/phone/whatsapp）。
 * 均按 50 条分块并对任一异常 fail-closed。
 */
const DNC_CHECK_CHUNK_SIZE = 50;

type DncEmailRow = { emailHash?: unknown; suppressed?: unknown; reasons?: unknown; bindingVerified?: unknown };

function decisionReasons(row: { suppressed?: unknown; reasons?: unknown } | null | undefined): string[] {
  if (!row || typeof row.suppressed !== 'boolean' || !Array.isArray(row.reasons) ||
      !row.reasons.every(reason => typeof reason === 'string' && reason.trim()) ||
      row.suppressed !== (row.reasons.length > 0)) {
    throw new Error('禁联响应缺少明确且一致的决定');
  }
  return row.reasons;
}

function decisionHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class EngineOutreachDncChecker implements OutreachDncChecker {
  constructor(private readonly engine: EngineHttp) {}

  async check(
    tenant: OutreachTenant,
    emails: readonly string[],
  ): Promise<Map<string, string[]>> {
    if (emails.length === 0) return new Map();
    const rawToCanonical = new Map<string, string>();
    const canonicalSet = new Set<string>();
    for (const rawEmail of emails) {
      const lowered = rawEmail.trim().toLowerCase();
      const canonical = canonicalizeSuppressionChannel('email', rawEmail);
      if (!canonical) {
        throw new Error('DNC 检查失败：邮箱格式无法规范化');
      }
      rawToCanonical.set(lowered, canonical);
      canonicalSet.add(canonical);
    }
    const canonicalAll = [...canonicalSet];
    const byHash = new Map<string, string[]>();
    // 引擎 /outreach/dnc/check 硬上限 50 条/请求：按 50 分块并仍对任一分块异常 fail-closed。
    for (let offset = 0; offset < canonicalAll.length; offset += DNC_CHECK_CHUNK_SIZE) {
      const chunk = canonicalAll.slice(offset, offset + DNC_CHECK_CHUNK_SIZE);
      const result = await this.engine.call(tenant, 'POST', '/outreach/dnc/check', {
        body: { emails: chunk },
        timeoutMs: 10_000,
      });
      // 合规门 fail closed：403/5xx 或畸形响应必须当成“无法确认”，不能当成“没命中”。
      if (result.status !== 200) {
        throw new Error(`DNC 检查失败（HTTP ${result.status}）`);
      }
      const body = result.body as { data?: { results?: DncEmailRow[] } };
      if (!Array.isArray(body?.data?.results)) {
        throw new Error('DNC 响应格式不合法：缺少 data.results');
      }
      const expected = new Set(chunk.map(decisionHash));
      for (const row of body.data.results) {
        if (typeof row?.emailHash !== 'string' || !expected.delete(row.emailHash)) {
          throw new Error('DNC 响应包含未知或重复的邮箱条目');
        }
        byHash.set(row.emailHash, decisionReasons(row));
      }
      if (expected.size) throw new Error('DNC 响应缺少邮箱条目');
    }
    const out = new Map<string, string[]>();
    for (const canonical of canonicalAll) {
      const reasons = byHash.get(decisionHash(canonical));
      if (reasons?.length) out.set(canonical, reasons);
    }
    for (const [lowered, canonical] of rawToCanonical) {
      const reasons = out.get(canonical);
      if (reasons && lowered !== canonical) {
        out.set(lowered, reasons);
      }
    }
    return out;
  }

  async checkBoundRecipient(
    tenant: OutreachTenant,
    email: string,
    binding: { companyId: string; contactId: string; contactPointId: string; title: string; department: string },
  ): Promise<boolean> {
    const canonical = canonicalizeSuppressionChannel('email', email);
    if (!canonical) return false;
    const result = await this.engine.call(tenant, 'POST', '/outreach/dnc/check', {
      body: { emails: [canonical], binding },
      timeoutMs: 5000, redirect: 'error',
    });
    const body = result.body as { data?: { results?: DncEmailRow[] } };
    if (result.status !== 200 || !Array.isArray(body?.data?.results) || body.data.results.length !== 1) return false;
    const [row] = body.data.results;
    return row?.emailHash === decisionHash(canonical) && row.bindingVerified === true && decisionReasons(row).length === 0;
  }

  async checkChannels(
    tenant: OutreachTenant,
    channels: readonly DncChannelCheckInput[],
  ): Promise<Map<string, DncChannelCheckResult>> {
    const deduped: Array<{ type: WorkspaceSuppressionChannelType; value: string; key: string }> = [];
    const seen = new Set<string>();
    for (const item of channels) {
      const canonical = canonicalizeSuppressionChannel(item.type, item.value);
      if (!canonical) {
        throw new Error(`渠道禁联检查失败：${item.type} 值无法规范化`);
      }
      const key = dncChannelKey(item.type, canonical);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push({ type: item.type, value: canonical, key });
    }
    if (deduped.length === 0) return new Map();

    const byTypeHash = new Map<
      string,
      Omit<DncChannelCheckResult, 'type' | 'value'>
    >();

    for (let offset = 0; offset < deduped.length; offset += DNC_CHECK_CHUNK_SIZE) {
      const chunk = deduped.slice(offset, offset + DNC_CHECK_CHUNK_SIZE);
      const result = await this.engine.call(tenant, 'POST', '/outreach/dnc/workspace/check-channels', {
        body: { channels: chunk.map(({ type, value }) => ({ type, value })) },
        timeoutMs: 10_000,
      });
      if (result.status !== 200) {
        throw new Error(`渠道禁联检查失败（HTTP ${result.status}）`);
      }
      const body = result.body as {
        data?: {
          legacyPhoneKeysChecked?: unknown;
          results?: Array<{
            type?: unknown;
            valueHash?: unknown;
            suppressed?: unknown;
            reasons?: unknown;
            reason?: unknown;
            actorId?: unknown;
            suppressedAt?: unknown;
            revocable?: unknown;
            scope?: unknown;
            exactWorkspaceReasons?: unknown;
            hasUnprovenWorkspaceParent?: unknown;
          }>;
        };
      };
      if (!Array.isArray(body?.data?.results)) {
        throw new Error('渠道禁联响应格式不合法：缺少 data.results');
      }
      const expected = new Set(chunk.map(({ type, value }) => dncChannelKey(type, decisionHash(value))));
      for (const row of body.data.results) {
        if (
          (row?.type !== 'email' && row?.type !== 'phone' && row?.type !== 'whatsapp') ||
          typeof row.valueHash !== 'string' ||
          typeof row.suppressed !== 'boolean'
        ) {
          throw new Error('渠道禁联响应条目格式不合法');
        }
        const key = dncChannelKey(row.type, row.valueHash);
        if (!expected.delete(key)) throw new Error('渠道禁联响应包含未知或重复的条目');
        const scope =
          row.scope === 'workspace' || row.scope === 'global' ? row.scope : null;
        const reasons = decisionReasons(row);
        const exact = row.exactWorkspaceReasons;
        if (exact !== undefined && (
          !Array.isArray(exact) || new Set(exact).size !== exact.length ||
          (exact.length > 0 && (!row.suppressed || scope !== 'workspace')) ||
          !Array.from(exact).every(item =>
            typeof item === 'string' && item.trim() === item && /^[a-z][a-z0-9_]{0,63}$/.test(item) &&
            reasons.includes('tenant:' + item))
        )) {
          throw new Error('渠道禁联响应的本址原因格式不合法');
        }
        const hasUnprovenWorkspaceParent = row.hasUnprovenWorkspaceParent;
        if (hasUnprovenWorkspaceParent !== undefined && typeof hasUnprovenWorkspaceParent !== 'boolean') {
          throw new Error('渠道禁联响应的本址父记录标记格式不合法');
        }
        byTypeHash.set(key, {
          suppressed: row.suppressed,
          reasons,
          ...(row.type !== 'email' && body.data.legacyPhoneKeysChecked === true
            ? { legacyPhoneKeysChecked: true as const } : {}),
          ...(exact === undefined ? {} : { exactWorkspaceReasons: exact }),
          ...(hasUnprovenWorkspaceParent === undefined ? {} : { hasUnprovenWorkspaceParent }),
          reason: typeof row.reason === 'string' ? row.reason : null,
          actorId: typeof row.actorId === 'string' ? row.actorId : null,
          suppressedAt: typeof row.suppressedAt === 'string' ? row.suppressedAt : null,
          revocable: row.revocable === true,
          scope,
        });
      }
      if (expected.size) throw new Error('渠道禁联响应缺少条目');
    }

    const out = new Map<string, DncChannelCheckResult>();
    for (const item of deduped) {
      const hash = decisionHash(item.value);
      const matched = byTypeHash.get(`${item.type}\n${hash}`);
      if (!matched) {
        throw new Error(`渠道禁联响应缺少条目（${item.type}:${hash.slice(0, 8)}…）`);
      }
      out.set(item.key, {
        type: item.type,
        value: item.value,
        ...matched,
      });
    }
    return out;
  }
}
