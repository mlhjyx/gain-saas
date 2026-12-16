import type { DraftHandoff, HandoffRecipient, Lead, OutreachDraftInput } from '#/api/gainos';
import { failureText, gainosApi } from '#/api/gainos';
import { $t } from '#/locales';

export function draftStaleLabels(reasons: unknown): string[] {
  const labels = new Set<string>();
  for (const reason of Array.isArray(reasons) ? reasons : []) {
    switch (reason) {
      case 'draft_rules_updated':
      case 'referenced_claim_updated':
      case 'referenced_claim_changed_or_revoked':
      case 'referenced_offering_updated':
      case 'referenced_offering_changed_or_removed':
        labels.add($t(`gainos.leads.draftStaleReasons.${reason}` as Parameters<typeof $t>[0]));
        break;
      default:
        labels.add($t('gainos.leads.draftStaleDesc'));
    }
  }
  return [...labels];
}

export const CONFIRMED_RECOMMENDED_STATUSES = ['QUALIFIED', 'CONTACTED', 'CONVERTED'] as const;
const CONFIRMED_STATUS_SET = new Set<string>(CONFIRMED_RECOMMENDED_STATUSES);

/** S-43：待核线索（非拒绝/禁联/制裁命中）允许进入内部草稿撰写；真实发送仍严格要求已确认交付。 */
export const INTERNAL_DRAFT_ALLOWED_STATUSES = [
  'NEW',
  'NEEDS_REVIEW',
  'QUALIFIED',
  'CONTACTED',
  'CONVERTED',
] as const;
const INTERNAL_DRAFT_STATUS_SET = new Set<string>(INTERNAL_DRAFT_ALLOWED_STATUSES);

/** 仅同时满足 queue === 'recommended' 且人工已确认状态（QUALIFIED/CONTACTED/CONVERTED）的线索才允许直接绑交付发送。 */
export function isConfirmedRecommendedLead(lead: Pick<Lead, 'queue' | 'status'> | null | undefined): boolean {
  if (!lead) return false;
  return lead.queue === 'recommended' && Boolean(lead.status && CONFIRMED_STATUS_SET.has(lead.status));
}

/** S-43：判断线索是否可撰写内部草稿（允许推荐队列及待核线索，排除 REJECTED/SUPPRESSED 与制裁命中）。 */
export function canCreateInternalDraftLead(
  lead: { status?: string | null; queue?: string | null; sanctions?: { status?: string | null } | null } | null | undefined,
): boolean {
  if (!lead?.status || !INTERNAL_DRAFT_STATUS_SET.has(lead.status)) return false;
  const sanctions = lead.sanctions?.status;
  if (sanctions === 'potential_match' || sanctions === 'confirmed_true_hit') return false;
  return !lead.queue || lead.queue === 'recommended' || lead.queue === 'needs_review';
}

/**
 * S-186：优先调用服务端按线索 ID 直查核验接口（GET /api/followup/engagements/by-lead/:leadId/verify-handoff），
 * 由服务端同时执行真实队列核验与公司级禁联判断并返回引擎真实 Lead 行，绝不在前端伪造 queue='recommended' 或 hasNamedContactEmail。
 * 仅在旧服务端无该端点时回退原有分页队列核验（保持 fail-closed）。
 */
export async function verifyConfirmedRecommendedLead(
  leadId: string,
  options: {
    knownStatus?: string;
    cachedLeads?: readonly Lead[];
    maxPagesPerStatus?: number;
  } = {},
): Promise<{ confirmed: boolean; lead: Lead | null }> {
  const id = leadId.trim();
  if (!id) return { confirmed: false, lead: null };
  if (options.knownStatus && !CONFIRMED_STATUS_SET.has(options.knownStatus)) {
    return { confirmed: false, lead: null };
  }

  // S-186：优先走服务端直查（覆盖真实推荐队列核验 + 公司级禁联/退订/拒联判断）。
  try {
    const verified = await gainosApi.verifyLeadHandoff(id);
    if (verified && typeof verified.confirmed === 'boolean') {
      if (!verified.confirmed || verified.suppressed || verified.sanctionsHold) {
        return { confirmed: false, lead: null };
      }
      if (verified.lead && isConfirmedRecommendedLead(verified.lead)) {
        return { confirmed: true, lead: verified.lead };
      }
      return { confirmed: false, lead: null };
    }
  } catch (err) {
    const status = (err as { response?: { status?: number } })?.response?.status;
    // 仅在旧服务端尚未提供该接口（404）时回退客户端分页队列核验；其他错误保持 fail-closed。
    if (status !== 404) {
      return { confirmed: false, lead: null };
    }
  }

  const cached = options.cachedLeads?.find((item) => item.id === id);
  if (cached) {
    return isConfirmedRecommendedLead(cached)
      ? { confirmed: true, lead: cached }
      : { confirmed: false, lead: null };
  }

  const statusesToQuery =
    options.knownStatus && CONFIRMED_STATUS_SET.has(options.knownStatus)
      ? [options.knownStatus]
      : [...CONFIRMED_RECOMMENDED_STATUSES];
  const maxPages = Math.max(1, options.maxPagesPerStatus ?? 15);

  for (const status of statusesToQuery) {
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      try {
        const res = await gainosApi.pagedLeads({
          queue: 'recommended',
          status,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        const rows = Array.isArray(res.data) ? res.data : [];
        const match = rows.find((item) => item.id === id);
        if (match) {
          return isConfirmedRecommendedLead(match)
            ? { confirmed: true, lead: match }
            : { confirmed: false, lead: null };
        }
        const next = res.page?.next_cursor ?? null;
        if (!next || next === cursor) break;
        cursor = next;
      } catch {
        // 核验失败 fail-closed，不臆断为已确认推荐线索。
        return { confirmed: false, lead: null };
      }
    }
  }
  return { confirmed: false, lead: null };
}

export interface PreferredRecipientMatch {
  requireManualSelection?: boolean;
  email?: string;
  contactRef?: string;
  contactPointId?: string | null;
  kind?: 'contact' | 'company_channel';
}

export type DraftChoice = {
  handoff: DraftHandoff;
  recipient: HandoffRecipient;
  confirmedProductDigest?: string;
};

export function sourceDraftFields(choice: DraftChoice) {
  const { handoff, recipient } = choice;
  const { selected, source } = handoff;
  if (handoff.issue || !selected || !source || selected.qualifiedLeadId !== source.qualifiedLeadId ||
      (source.productIcpVersion !== undefined && choice.confirmedProductDigest !== source.productDigest) ||
      source.leadId !== handoff.leadId || !handoff.candidates.some(candidate =>
        candidate.contactRef === recipient.contactRef && candidate.contactPointId === recipient.contactPointId &&
        candidate.email === recipient.email && candidate.kind === recipient.kind)) return null;
  return {
    origin: 'delivery' as const,
    ...(choice.confirmedProductDigest ? { confirmedProductDigest: choice.confirmedProductDigest } : {}),
    source,
    deliveryId: selected.deliveryId,
    engagementId: selected.engagementId,
    contactRef: recipient.contactRef,
    recipientEmail: recipient.email,
    ...(recipient.kind === 'contact' && recipient.contactPointId
      ? { contactId: recipient.contactRef, contactPointId: recipient.contactPointId } : {}),
    ...(handoff.companyName ? { companyName: handoff.companyName } : {}),
    ...(handoff.countryCode ? { countryCode: handoff.countryCode } : {}),
  } satisfies Partial<OutreachDraftInput>;
}

export function sourceDraftFailure(error: unknown) {
  const failure = failureText(error);
  switch (failure.code) {
    case 'FOLLOWUP_DRAFT_RECIPIENT_CHANGED': return $t('followup.changedRecipient');
    case 'FOLLOWUP_SOURCE_REQUIRED': return $t('followup.requiresSource');
    case 'FOLLOWUP_DELIVERY_NOT_VERIFIED': return $t('followup.recheck');
    case 'OUTREACH_DRAFT_DUPLICATE_CONTACT': return $t('followup.duplicate');
    default: return failure.title;
  }
}

export interface OutreachComposeHandoff {
  workspaceId: string;
  leadId: string;
  qualifiedLeadId?: string;
  recipientEmail?: string;
  contactRef?: string;
  contactPointId?: string | null;
  recipientKind?: 'contact' | 'company_channel';
  /** S-43：待核线索发起内部草稿标记（仅保存未关联草稿，发前仍需确认线索与来源）。 */
  internalDraft?: boolean;
  subject: string;
  body: string;
  createdAt: number;
}

const COMPOSE_STORAGE_PREFIX = 'gainos:outreach-compose:';
export const COMPOSE_TTL_MS = 60 * 60_000;

function cleanupExpiredComposeEntries(): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    const now = Date.now();
    const toRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i);
      if (!key || !key.startsWith(COMPOSE_STORAGE_PREFIX)) continue;
      const raw = sessionStorage.getItem(key);
      if (!raw) {
        toRemove.push(key);
        continue;
      }
      try {
        const parsed = JSON.parse(raw) as { createdAt?: unknown };
        if (typeof parsed?.createdAt !== 'number' || now - parsed.createdAt > COMPOSE_TTL_MS) {
          toRemove.push(key);
        }
      } catch {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) sessionStorage.removeItem(key);
  } catch {
    /* sessionStorage 受限时静默降级 */
  }
}

export function saveOutreachComposeHandoff(
  payload: Omit<OutreachComposeHandoff, 'createdAt'>,
): string | undefined {
  if (typeof sessionStorage === 'undefined') return undefined;
  const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : '';
  // M9：严禁写入缺少来源工作空间 ID 的交接载荷；身份未就绪时交由调用方仅执行普通导航。
  if (!workspaceId || !payload.leadId.trim()) return undefined;
  cleanupExpiredComposeEntries();
  const token =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const entry: OutreachComposeHandoff = {
    ...payload,
    workspaceId,
    leadId: payload.leadId.trim(),
    createdAt: Date.now(),
  };
  try {
    sessionStorage.setItem(`${COMPOSE_STORAGE_PREFIX}${token}`, JSON.stringify(entry));
    return token;
  } catch {
    return undefined;
  }
}

export function consumeOutreachComposeHandoff(
  token: string,
  expected: { leadId: string; workspaceId?: string },
): OutreachComposeHandoff | null {
  if (!token || typeof sessionStorage === 'undefined') return null;
  const key = `${COMPOSE_STORAGE_PREFIX}${token}`;
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OutreachComposeHandoff>;
    const storedWs = typeof parsed?.workspaceId === 'string' ? parsed.workspaceId.trim() : '';
    const expectedWs = typeof expected.workspaceId === 'string' ? expected.workspaceId.trim() : '';
    if (
      !parsed ||
      typeof parsed.leadId !== 'string' ||
      parsed.leadId !== expected.leadId ||
      typeof parsed.createdAt !== 'number' ||
      Date.now() - parsed.createdAt > COMPOSE_TTL_MS ||
      // M9：两端都必须具备非空工作空间 ID 且严格相等，缺失或不匹配一律丢弃。
      !storedWs ||
      !expectedWs ||
      storedWs !== expectedWs
    ) {
      return null;
    }
    return {
      workspaceId: storedWs,
      leadId: parsed.leadId,
      qualifiedLeadId: typeof parsed.qualifiedLeadId === 'string' ? parsed.qualifiedLeadId : undefined,
      recipientEmail: typeof parsed.recipientEmail === 'string' ? parsed.recipientEmail : undefined,
      contactRef: typeof parsed.contactRef === 'string' ? parsed.contactRef : undefined,
      contactPointId:
        typeof parsed.contactPointId === 'string'
          ? parsed.contactPointId
          : parsed.contactPointId === null
            ? null
            : undefined,
      recipientKind:
        parsed.recipientKind === 'contact' || parsed.recipientKind === 'company_channel'
          ? parsed.recipientKind
          : undefined,
      // 仅透传布尔 true；该标记只用于提示，接收端仍按 canDraftOutreach 独立重验，不作授权依据。
      ...(parsed.internalDraft === true ? { internalDraft: true } : {}),
      subject: typeof parsed.subject === 'string' ? parsed.subject : '',
      body: typeof parsed.body === 'string' ? parsed.body : '',
      createdAt: parsed.createdAt,
    };
  } catch {
    return null;
  }
}

export function outreachRoute(lead: string, qualifiedLeadId?: string, composeToken?: string) {
  return {
    path: '/outreach',
    query: {
      tab: 'batches',
      lead,
      ...(qualifiedLeadId ? { qualifiedLeadId } : {}),
      ...(composeToken ? { compose: composeToken } : {}),
    },
  };
}

// The bulk dialog can open a full page of leads. Bound concurrent package and DNC reads.
const waiting: (() => void)[] = [];
let slots = 4;
export async function loadDraftHandoff(leadId: string, selected: string | undefined, current: () => boolean) {
  if (slots > 0) slots--;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    if (current()) return await gainosApi.draftHandoff(leadId, selected);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else slots++;
  }
}
