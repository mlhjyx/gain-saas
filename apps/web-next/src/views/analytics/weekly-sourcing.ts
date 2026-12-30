import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import utc from 'dayjs/plugin/utc';
import type { getSourceYieldMetrics, SourceYieldBucket } from '@/api/domains/analytics';

dayjs.extend(utc);
dayjs.extend(isoWeek);

const PAGE_LIMIT = 500;
type SourcePage = Awaited<ReturnType<typeof getSourceYieldMetrics>>;
type MeasuredSourceRow = SourceYieldBucket & { manualAdoptedCount?: number | null };
type CountField = 'discoveredCount' | 'qualifiedCount' | 'manualAdoptedCount';

export function completeSourcingWeeks(todayUtc: string) {
  const thisMonday = dayjs.utc(todayUtc).startOf('isoWeek');
  const weeks = [4, 3, 2, 1].map(offset => {
    const start = thisMonday.subtract(offset, 'week');
    return { from: start.format('YYYY-MM-DD'), to: start.add(6, 'day').format('YYYY-MM-DD') };
  });
  return { weeks, from: weeks[0]!.from, to: weeks[3]!.to };
}

type SourcingPeriod = ReturnType<typeof completeSourcingWeeks>;

function sum(rows: MeasuredSourceRow[], field: CountField) {
  if (!rows.length) return null;
  let result = 0;
  for (const row of rows) {
    const value = row[field];
    // One missing count makes this side of the total unknown, independently of the other side.
    if (value == null || !Number.isSafeInteger(value) || value < 0) return null;
    result += value;
  }
  return Number.isSafeInteger(result) ? result : null;
}

function totals(rows: SourceYieldBucket[]) {
  return {
    found: sum(rows, 'discoveredCount'),
    qualified: sum(rows, 'qualifiedCount'),
    adopted: sum(rows, 'manualAdoptedCount'),
  };
}

function bySource(rows: SourceYieldBucket[]) {
  const sources = new Map<string, SourceYieldBucket[]>();
  for (const row of rows) {
    // Keep provider identities distinct even when their display names match.
    const key = row.providerKey?.trim() || row.sourceKey?.trim() || row.label?.trim() || row.sourceClass?.trim() || '';
    const group = sources.get(key);
    if (group) group.push(row);
    else sources.set(key, [row]);
  }
  return Array.from(sources, ([key, group]) => ({
    key,
    label: group.find(row => row.label?.trim())?.label?.trim(),
    ...totals(group),
  })).sort((a, b) => (b.qualified ?? -1) - (a.qualified ?? -1) || (b.found ?? -1) - (a.found ?? -1));
}

function truncated(page: SourcePage) {
  return page.hasMore || !!page.nextCursor || page.items.length >= PAGE_LIMIT;
}

export async function loadWeeklySourcing(
  period: SourcingPeriod,
  read: typeof getSourceYieldMetrics,
  signal: AbortSignal,
) {
  const query = ({ from, to }: { from: string; to: string }) =>
    read({ from, to, granularity: 'week', limit: PAGE_LIMIT }, signal);
  const page = await query(period);
  signal.throwIfAborted();

  // This endpoint signals a limit without a follow-up cursor. Only split if necessary.
  // A week still at the limit cannot safely contribute to a four-week source total.
  const pages = truncated(page) ? await Promise.all(period.weeks.map(query)) : null;
  const records: SourceYieldBucket[] = [];
  const weeks = period.weeks.map(({ from }, index) => {
    const part = pages?.[index] ?? page;
    const incomplete = truncated(part);
    const rows = incomplete ? [] : part.items.filter(row => row.bucket === from);
    records.push(...rows);
    return { from, incomplete, ...totals(rows) };
  });
  const incomplete = weeks.some(week => week.incomplete);
  return { weeks, incomplete, sources: incomplete ? [] : bySource(records) };
}

export type WeeklySourcingSummary = Awaited<ReturnType<typeof loadWeeklySourcing>>;

export function countCompleteWeeks(weeks: WeeklySourcingSummary['weeks'], field: 'found' | 'qualified' | 'adopted') {
  if (!weeks.length || weeks.some(week => week.incomplete || week[field] === null)) return null;
  const count = weeks.reduce((total, week) => total + (week[field] ?? 0), 0);
  return Number.isSafeInteger(count) ? count : null;
}
