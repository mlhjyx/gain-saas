import type { DraftHandoff, HandoffRecipient, Lead, OutreachDraftInput } from '#/api/gainos';
import { failureText, gainosApi } from '#/api/gainos';
import { $t } from '#/locales';

export const CONFIRMED_RECOMMENDED_STATUSES = ['QUALIFIED', 'CONTACTED', 'CONVERTED'] as const;
const CONFIRMED_STATUS_SET = new Set<string>(CONFIRMED_RECOMMENDED_STATUSES);

/** 仅同时满足 queue === 'recommended' 且人工已确认状态（QUALIFIED/CONTACTED/CONVERTED）的线索才允许建稿或直达。 */
export function isConfirmedRecommendedLead(lead: Pick<Lead, 'queue' | 'status'> | null | undefined): boolean {
  if (!lead) return false;
  return lead.queue === 'recommended' && Boolean(lead.status && CONFIRMED_STATUS_SET.has(lead.status));
}

/**
 * 优先按线索 ID 直查（GET /api/leads/:leadId/package）核验单条线索的真实确认与合规状态，
 * 避免 15 页分页截断导致历史线索找不到；若档案包尚未有 SaaS 交付投影则降级回退分页查询兜底。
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

  const cached = options.cachedLeads?.find((item) => item.id === id);
  if (cached) {
    return isConfirmedRecommendedLead(cached)
      ? { confirmed: true, lead: cached }
      : { confirmed: false, lead: null };
  }

  // S-186：按线索 ID 直查，避免旧记录超过分页深度无法命中。
  try {
    const pkg = await gainosApi.leadPackage(id);
    if (pkg && pkg.lead_id === id) {
      const sanctionsStatus = pkg.sanctions?.status ?? '';
      const sanctionsHold =
        sanctionsStatus === 'potential_match' || sanctionsStatus === 'confirmed_true_hit';
      if (pkg.status === 'SUPPRESSED' || sanctionsHold || !CONFIRMED_STATUS_SET.has(pkg.status)) {
        return { confirmed: false, lead: null };
      }
      if (pkg.qualifiedProjection?.applied === true || pkg.qualifiedDelivery !== undefined) {
        const directLead: Lead = {
          id: pkg.lead_id,
          icpId: pkg.qualifiedProjection?.icpId ?? undefined,
          canonicalCompanyId: pkg.company?.canonical_company_id,
          status: pkg.status,
          queue: 'recommended',
          queueBasis: 'human_accept',
          company: pkg.company
            ? {
                id: pkg.company.canonical_company_id,
                name: pkg.company.name,
                domain: pkg.company.domain,
                country: pkg.company.country,
              }
            : null,
          hasCompanyWrittenChannel: Boolean(
            pkg.company_channels?.some((ch) => ch.channel === 'email' || ch.channel === 'form_url'),
          ),
          hasNamedContactEmail: false,
        };
        return { confirmed: true, lead: directLead };
      }
    }
  } catch {
    // 直查失败或网络异常时继续走分页兜底，仍保持 fail-closed。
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
