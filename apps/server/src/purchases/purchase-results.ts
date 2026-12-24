import { isDeepStrictEqual } from 'node:util';

// Input is one workspace's complete project histories. Authorization, command
// idempotency and the workspace transaction lock belong to the caller.
type ResultEvent = {
  id: string;
  kind: string;
  version?: number | null;
  occurredAt: Date;
  detail: unknown;
};
export type ResultProject = {
  id: string;
  state?: string;
  createdAt?: Date;
  buyerId: string | null;
  sourceIds: readonly string[];
  events: readonly ResultEvent[];
};
export type ResultSource = {
  origin?: string;
  account?: string;
  externalId?: string;
  id: string;
  kind: string;
  occurredAt: Date;
};

export class PurchaseResultError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function requireResult(ok: unknown, message: string): asserts ok {
  if (!ok) throw new PurchaseResultError('INVALID_PURCHASE_RESULT', message);
}

function requiredText(value: unknown, message: string): string {
  requireResult(typeof value === 'string' && value.trim() && value.length <= 500, message);
  return value.trim();
}

export function normalizeTransactionRef(value: unknown): string {
  const ref = requiredText(value, '请填写交易凭据编号').normalize('NFKC').toUpperCase();
  requireResult(ref.length <= 120 && !/[\p{Cc}\p{Cf}]/u.test(ref), '交易凭据编号无效');
  return ref.replace(/\s+/gu, ' ');
}

const currencies = new Set(Intl.supportedValuesOf('currency'));
function transaction(detail: Record<string, unknown>) {
  const ref = normalizeTransactionRef(detail.transactionRef);
  const currency = requiredText(detail.currency, '请填写币种').toUpperCase();
  requireResult(currencies.has(currency), '请使用有效的三字母币种代码');
  const scale = new Intl.NumberFormat('en', { style: 'currency', currency })
    .resolvedOptions().maximumFractionDigits!;
  const text = requiredText(detail.amount, '请填写成交金额');
  requireResult(/^\d{1,24}(?:\.\d{1,6})?$/.test(text), '请填写有效的十进制金额');
  const [whole, fraction = ''] = text.split('.');
  requireResult(!/[1-9]/.test(fraction.slice(scale)), '金额小数位数超过该币种精度');
  const units = BigInt(whole + fraction.slice(0, scale).padEnd(scale, '0'));
  requireResult(units > 0n, '成交金额必须大于零');
  return { ref, currency, scale, units };
}

type Money = ReturnType<typeof transaction>;
function decimal({ units, scale }: Money, previous = '0') {
  const digits = (BigInt(previous.replace('.', '')) + units).toString().padStart(scale + 1, '0');
  return scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits;
}

function distinct<T extends { id: string }>(records: readonly T[]) {
  const index = new Map<string, T>();
  for (const record of records) {
    const previous = index.get(record.id);
    requireResult(!previous || isDeepStrictEqual(previous, record), '同一编号出现不同记录，请核对原始版本');
    index.set(record.id, record);
  }
  return index;
}

function fields(event: ResultEvent) {
  const detail = event.detail;
  requireResult(detail && typeof detail === 'object' && !Array.isArray(detail), '缺少结果明细');
  return detail as Record<string, unknown>;
}

type Step = {
  event: ResultEvent;
  state: 'accepted' | 'quoted' | 'won' | 'lost';
  sourceId: string | null;
  money: Money | null;
};
type State = Step['state'] | 'pending' | 'review';

export function replayPurchase(project: ResultProject, sources: readonly ResultSource[]) {
  return replay(project, distinct(sources));
}

function replay(project: ResultProject, sources: Map<string, ResultSource>) {
  const events = [...distinct(project.events).values()];
  if (events.every(event => event.version != null)) {
    events.sort((a, b) => a.version! - b.version!);
    requireResult(events.every((event, i) => !i || event.version !== events[i - 1].version),
      '采购项目出现重复版本');
  }
  const steps: Step[] = [];
  let review = false;
  let buyerId: string | null = null;
  let snapshot = new Set<string>();
  // Keep the immutable events, but end the effective handoff. No old quote,
  // transaction reservation or verification may cross this boundary.
  function resetForReview() {
    review = true;
    steps.length = 0;
    snapshot.clear();
  }
  function checkBuyer(detail: Record<string, unknown>) {
    const next = detail.buyerId;
    if (next == null && !buyerId) return; // Legacy events without a buyer snapshot.
    requireResult(typeof next === 'string' && next && (!buyerId || buyerId === next),
      '更换采购主体前请先撤销原确认');
    buyerId = next;
  }
  for (const event of events) {
    const current = steps.at(-1);
    switch (event.kind) {
      case 'revoke':
        buyerId = null;
        resetForReview();
        continue;
      case 'unlink': {
        const detail = fields(event);
        const removed = requiredText(detail.sourceId, '缺少解除的来源');
        const lastAtHandoff = snapshot.delete(removed) && !snapshot.size;
        const lastInquiry = detail.removedInquiry !== false && detail.remainingInquiryCount === 0;
        if (current?.sourceId === removed || lastAtHandoff || lastInquiry) {
          resetForReview();
        }
        continue;
      }
      case 'confirm':
        checkBuyer(fields(event));
        review = false;
        continue;
      case 'correct': {
        const detail = fields(event);
        requiredText(detail.reason, '请说明更正原因');
        requireResult(current && current.state !== 'accepted' && current.event.id === detail.eventId,
          '只能撤回当前报价、成交或丢单');
        steps.pop();
        // A correction can uncover an earlier quote whose source was unlinked.
        const restored = steps.at(-1);
        if (restored?.sourceId && !snapshot.has(restored.sourceId)) resetForReview();
        continue;
      }
      case 'accepted': {
        requireResult(!current && !review, '请先确认采购主体，已接手项目无需再次接手');
        const detail = fields(event);
        requiredText(detail.evidence, '请填写真实询价依据');
        checkBuyer(detail);
        // New handoffs freeze actual inquiries. Older events only have sourceIds.
        const ids = Array.isArray(detail.inquiryIds) ? detail.inquiryIds : detail.sourceIds;
        if (Array.isArray(ids)) {
          snapshot = new Set(ids.filter((id): id is string =>
            typeof id === 'string' && sources.get(id)?.kind !== 'delivery'));
        }
        steps.push({ event, state: 'accepted', sourceId: null, money: null });
        continue;
      }
      case 'quote':
      case 'won':
      case 'lost': {
        requireResult(!review && current && (current.state === 'accepted' || current.state === 'quoted'),
          '请先接手项目，已有终态请先更正');
        requireResult(event.occurredAt >= current.event.occurredAt, '结果发生时间早于当前有效进度');
        const detail = fields(event);
        requiredText(detail.evidence, '请填写结果依据');
        requireResult(detail.outcome == null || detail.outcome === event.kind, '结果类型不一致');
        let sourceId = current.sourceId;
        if (detail.sourceId != null) {
          sourceId = requiredText(detail.sourceId, '请指定有效的询价来源');
          requireResult(snapshot.has(sourceId) && sources.get(sourceId)?.kind !== 'delivery',
            '请选择接手时已有的询价来源，交付不能视为询价');
        }
        steps.push({
          event, state: event.kind === 'quote' ? 'quoted' : event.kind, sourceId,
          money: event.kind === 'won' ? transaction(detail) : null,
        });
        continue;
      }
      default:
        continue;
    }
  }

  // A mismatched current projection must not credit a different buyer.
  if (buyerId && buyerId !== project.buyerId) resetForReview();
  const current = steps.at(-1);
  const state: State = review ? 'review' : current?.state ?? 'pending';
  const candidates = [...new Set(project.sourceIds)]
    .map(id => sources.get(id))
    .filter((s): s is ResultSource => !!s && snapshot.has(s.id) && s.kind !== 'delivery'
      && s.occurredAt <= steps[0]?.event.occurredAt)
    .sort((a, b) => +a.occurredAt - +b.occurredAt);
  // Revisions of a single inquiry cannot provide independent assistance.
  const interactions = new Map<string, ResultSource>();
  for (const source of candidates) {
    const key = source.account && source.externalId
      ? JSON.stringify([source.origin, source.kind, source.account, source.externalId])
      : source.id;
    if (!interactions.has(key) || source.id === current?.sourceId) interactions.set(key, source);
  }
  const touches = [...interactions.values()].sort((a, b) => +a.occurredAt - +b.occurredAt);
  const first = touches[0];
  const primary = touches.find(s => s.id === current?.sourceId);
  return {
    state,
    disputed: review,
    transactionRef: current?.money?.ref ?? null,
    money: current?.money ?? null,
    currentEventId: current && current.state !== 'accepted' ? current.event.id : null,
    // Auth checks use the actual outcome source before reporting filters
    // (date cutoff and deduplication) can remove it from primarySourceId.
    outcomeSourceId: current?.sourceId ?? null,
    firstSourceId: first && first.occurredAt.getTime() !== touches[1]?.occurredAt.getTime() ? first.id : null,
    primarySourceId: review ? null : primary?.id ?? null,
    assistSourceIds: review ? [] : touches.filter(s => s !== primary).map(s => s.id),
    quoted: steps.some(step => step.state === 'quoted'),
  };
}

// Only the server may supply independently reconciled live receipts. Project
// details, source labels and seller-entered evidence can never grant this.
export function purchaseReport(
  projects: readonly ResultProject[],
  sources: readonly ResultSource[],
  verifiedWinEventIds: ReadonlySet<string> = new Set(),
) {
  const index = distinct(sources);
  const buyers = new Set<string>();
  const receipts = new Set<string>();
  const rows = [];
  const amounts: Record<string, string> = {};
  const reportedAmounts: Record<string, string> = {};
  let accepted = 0, quoted = 0, won = 0, lost = 0, unattributed = 0, verifiedWon = 0, review = 0;
  for (const project of distinct(projects).values()) {
    const result = replay(project, index);
    const held = project.state === 'review' || result.state === 'review' ||
      (!project.buyerId && result.state !== 'pending');
    const state = held ? 'review' : result.state;
    if (held) review++;
    if (!held && project.buyerId) buyers.add(project.buyerId);
    if (!held && state !== 'pending') accepted++;
    if (!held && result.quoted) quoted++;
    if (state === 'lost') lost++;
    const verified = state === 'won' && !result.disputed && !!result.currentEventId &&
      verifiedWinEventIds.has(result.currentEventId);
    if (state === 'won' && result.money) {
      if (receipts.has(result.money.ref)) {
        throw new PurchaseResultError('DUPLICATE_TRANSACTION', '该交易凭据已用于其他采购项目');
      }
      receipts.add(result.money.ref);
      won++;
      if (!result.primarySourceId) unattributed++;
      const { currency } = result.money;
      reportedAmounts[currency] = decimal(result.money, reportedAmounts[currency]);
      if (verified) {
        verifiedWon++;
        amounts[currency] = decimal(result.money, amounts[currency]);
      }
    }
    rows.push({
      projectId: project.id, buyerId: project.buyerId, state, verified,
      startedAt: project.createdAt ?? project.events.find(e => e.kind === 'open')?.occurredAt ?? null,
      currentEventId: result.currentEventId, disputed: held || result.disputed,
      currency: result.money?.currency ?? null, amount: result.money ? decimal(result.money) : null,
      firstSourceId: held ? null : result.firstSourceId,
      primarySourceId: held ? null : result.primarySourceId,
      assistSourceIds: held ? [] : result.assistSourceIds,
    });
  }
  return {
    projects: rows.length, buyers: buyers.size, accepted, quoted, won, lost, review,
    unattributed, verifiedWon, amounts, reportedAmounts, eligible: false, rows,
  };
}
