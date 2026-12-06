import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  canonicalizeSuppressionChannel,
  type ChannelSuppressionStatus,
  type WorkspaceSuppressionChannelType,
} from '@gain-saas/shared';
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
}

export function dncChannelKey(
  type: WorkspaceSuppressionChannelType,
  canonicalValue: string,
): string {
  return `${type}\n${canonicalValue}`;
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
      if (result.status >= 400) {
        throw new Error(`DNC 检查失败（HTTP ${result.status}）`);
      }
      const body = result.body as {
        data?: { results?: Array<{ emailHash?: unknown; reasons?: unknown }> };
      };
      if (!Array.isArray(body?.data?.results)) {
        throw new Error('DNC 响应格式不合法：缺少 data.results');
      }
      for (const row of body.data.results) {
        if (typeof row.emailHash !== 'string' || !Array.isArray(row.reasons)) {
          throw new Error('DNC 响应格式不合法：条目缺少 emailHash/reasons');
        }
        byHash.set(
          row.emailHash,
          row.reasons.filter((reason): reason is string => typeof reason === 'string'),
        );
      }
    }
    const out = new Map<string, string[]>();
    for (const canonical of canonicalAll) {
      const hash = createHash('sha256').update(canonical).digest('hex');
      const reasons = byHash.get(hash);
      if (!reasons) {
        throw new Error(`DNC 响应缺少邮箱条目（${hash.slice(0, 8)}…）`);
      }
      if (reasons.length > 0) out.set(canonical, reasons);
    }
    for (const [lowered, canonical] of rawToCanonical) {
      const reasons = out.get(canonical);
      if (reasons && lowered !== canonical) {
        out.set(lowered, reasons);
      }
    }
    return out;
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
      {
        suppressed: boolean;
        reasons: string[];
        reason: string | null;
        actorId: string | null;
        suppressedAt: string | null;
        revocable: boolean;
        scope: 'workspace' | 'global' | null;
      }
    >();

    for (let offset = 0; offset < deduped.length; offset += DNC_CHECK_CHUNK_SIZE) {
      const chunk = deduped.slice(offset, offset + DNC_CHECK_CHUNK_SIZE);
      const result = await this.engine.call(tenant, 'POST', '/outreach/dnc/workspace/check-channels', {
        body: { channels: chunk.map(({ type, value }) => ({ type, value })) },
        timeoutMs: 10_000,
      });
      if (result.status >= 400) {
        throw new Error(`渠道禁联检查失败（HTTP ${result.status}）`);
      }
      const body = result.body as {
        data?: {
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
          }>;
        };
      };
      if (!Array.isArray(body?.data?.results)) {
        throw new Error('渠道禁联响应格式不合法：缺少 data.results');
      }
      for (const row of body.data.results) {
        if (
          (row.type !== 'email' && row.type !== 'phone' && row.type !== 'whatsapp') ||
          typeof row.valueHash !== 'string' ||
          typeof row.suppressed !== 'boolean' ||
          !Array.isArray(row.reasons)
        ) {
          throw new Error('渠道禁联响应条目格式不合法');
        }
        const scope =
          row.scope === 'workspace' || row.scope === 'global' ? row.scope : null;
        byTypeHash.set(`${row.type}\n${row.valueHash}`, {
          suppressed: row.suppressed,
          reasons: row.reasons.filter((r): r is string => typeof r === 'string'),
          reason: typeof row.reason === 'string' ? row.reason : null,
          actorId: typeof row.actorId === 'string' ? row.actorId : null,
          suppressedAt: typeof row.suppressedAt === 'string' ? row.suppressedAt : null,
          revocable: row.revocable === true,
          scope,
        });
      }
    }

    const out = new Map<string, DncChannelCheckResult>();
    for (const item of deduped) {
      const hash = createHash('sha256').update(item.value).digest('hex');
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
