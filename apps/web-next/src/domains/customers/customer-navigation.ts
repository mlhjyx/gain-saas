import { useRouter, type LocationQuery, type LocationQueryRaw } from 'vue-router';
import type { SortingState } from '@tanstack/vue-table';
import { inboxObjectId } from '@/domains/inbox/navigation';
import { useSessionStore } from '@/stores/session';
import { countryFlag } from '@/utils/country';
import { createUuidV4 } from '@/utils/id';
import { ROUTES, routeBuilders } from '@/router/navigation';

// Keep list navigation separate from contact data and opaque one-time compose links.
export const customerTabs = ['all', 'prospect', 'high_match', 'active', 'paused'] as const;
export type CustomerTab = typeof customerTabs[number];
export function parseTab(raw: unknown): CustomerTab {
  if (raw === 'recommended') return 'prospect';
  if (raw === 'verified') return 'active';
  return customerTabs.find(tab => raw === tab) ?? 'all';
}

export const directoryViews = ['list', 'gallery'] as const;
export type DirectoryView = typeof directoryViews[number];
export function directoryView(raw: unknown): DirectoryView {
  return directoryViews.find(view => raw === view) ?? 'list';
}

export const pageSizes = [20, 50, 100] as const;
export function listPageSize(raw: unknown) {
  return pageSizes.find(size => String(size) === raw) ?? 50;
}

export const companyChannels = ['email', 'phone', 'form', 'linkedin'] as const;
export const channelFilters = ['verified', ...companyChannels, 'missing'] as const;
// Preserve legacy bookmarks. A written channel is broader than any single channel.
export type ContactFilter = typeof channelFilters[number] | 'company' | 'named';
export function contactFilters(raw: unknown, admin: boolean): ContactFilter[] {
  const keys = (Array.isArray(raw) ? raw : [raw]).flatMap(v => typeof v === 'string' ? v.split(',') : []);
  // Old links may contain mutually exclusive selections.
  if (keys.includes('missing')) return ['missing'];
  return [...channelFilters, 'company' as const, 'named' as const].filter(k => (admin || (k !== 'named' && k !== 'verified')) && keys.includes(k));
}

export function recentChatsRoute(conversationId?: string | null) {
  const conversation = inboxObjectId(conversationId);
  return { path: ROUTES.CUSTOMERS, query: { view: 'recent', ...(conversation && { conversation }) } };
}

export function listPage(raw: unknown) {
  return typeof raw === 'string' && /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : 1;
}

export function listCountry(raw: unknown) {
  return typeof raw === 'string' && countryFlag(raw) ? raw.trim().toUpperCase() : 'all';
}

export function listSorting(raw: unknown): SortingState {
  const [id, direction] = typeof raw === 'string' ? raw.split('.') : [];
  if (id && ['companyName', 'score', 'updatedAt'].includes(id) && (direction === 'asc' || direction === 'desc')) {
    return [{ id, desc: direction === 'desc' }];
  }
  return [{ id: 'score', desc: true }];
}

export function listQuery(state: {
  tab: CustomerTab;
  search: string;
  country: string;
  sorting: SortingState;
  page: number;
  reach?: ContactFilter[];
  perPage?: typeof pageSizes[number];
  view?: DirectoryView;
}): LocationQueryRaw {
  const sort = state.sorting[0];
  return {
    ...(state.tab !== 'all' && { tab: state.tab }),
    ...(state.reach?.length && { reach: state.reach.join(',') }),
    ...(state.perPage && { perPage: String(state.perPage) }),
    ...(state.view && state.view !== 'list' && { view: state.view }),
    ...(state.search.trim() && { q: state.search.trim() }),
    ...(state.country !== 'all' && { country: state.country }),
    ...(sort && (sort.id !== 'score' || !sort.desc) && { sort: sort.id + (sort.desc ? '.desc' : '.asc') }),
    ...(state.page > 1 && { page: String(state.page) }),
  };
}

export function listReturnQuery(query: LocationQuery): LocationQueryRaw {
  return listQuery({
    tab: parseTab(query.tab),
    reach: contactFilters(query.reach, useSessionStore().isAdmin),
    perPage: query.perPage ? listPageSize(query.perPage) : undefined,
    view: directoryView(query.view),
    search: typeof query.q === 'string' ? query.q : '',
    country: listCountry(query.country),
    sorting: listSorting(query.sort),
    page: listPage(query.page),
  });
}

export function customerProfileRoute(
  leadId: string, adminCompanyId: string | null, query: LocationQueryRaw, contactId?: string | null,
) {
  return {
    path: adminCompanyId ? routeBuilders.customerCompany(adminCompanyId) : routeBuilders.customerLead(leadId),
    query: { ...query, ...(adminCompanyId && leadId && { leadId }) },
    // Only the opaque contact ID goes into the current history entry, never the URL.
    state: { selectedContact: adminCompanyId && contactId ? contactId : null },
  };
}

// Only rebuild known sourcing views. Never hand an arbitrary returnTo value to the router.
export function sourcingReturnTarget(raw: unknown) {
  if (typeof raw !== 'string' || raw.includes('#')) return;
  const [path, encoded] = raw.split('?', 2);
  if (path !== '/sourcing' && path !== '/sourcing/leads' && path !== '/sourcing/tasks') return;
  const params = new URLSearchParams(encoded);
  const query: LocationQueryRaw = {};
  for (const key of ['icpId', 'runId']) {
    const id = params.get(key);
    if (id && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) query[key] = id;
  }
  const queue = params.get('queue');
  const bucket = params.get('bucket');
  const page = params.get('rp');
  if (queue && ['all', 'recommended', 'needs_review', 'rejected', 'suppressed', 'sanctions_hold'].includes(queue)) query.queue = queue;
  if (bucket && ['all', 'match', 'pending', 'duplicate', 'excluded', 'other'].includes(bucket)) query.bucket = bucket;
  if (page && /^[1-9]\d{0,5}$/.test(page)) query.rp = page;
  if (params.get('full') === '1') query.full = '1';
  return { path, query };
}

// The purchases board has its own q, view and project filters. Its history
// entry carries just a reference, scoped to this login and this lead.
export function useCustomerPurchaseReturn() {
  const router = useRouter();
  const session = useSessionStore();
  const generation = session.sessionGeneration;
  const current = () => generation === session.sessionGeneration && session.isAuthenticated &&
    !session.isIdentityOnly && !!session.workspaceId;
  const visits = session.sessionResource('customer-purchase-return', () => new Map<string, {
    leadId: string; companyId: string | null; contactId: string | null; query: LocationQueryRaw;
  }>());

  function profileQuery(raw: LocationQuery): LocationQueryRaw {
    const recent = inboxObjectId(raw.fromRecent);
    const conversationId = inboxObjectId(raw.fromConversationId);
    const projectId = inboxObjectId(raw.fromProjectId);
    const source = sourcingReturnTarget(raw.returnTo);
    const query: LocationQueryRaw = {};
    if (recent) query.fromRecent = recent;
    else if (conversationId) query.fromConversationId = conversationId;
    else if (projectId) query.fromProjectId = projectId;
    else if (raw.fromToday === (session.isAdmin ? 'approvals' : 'lookups')) query.fromToday = raw.fromToday;
    else if (source) query.returnTo = router.resolve(source).fullPath;
    else Object.assign(query, listReturnQuery(raw));
    if (raw.tab === 'people') query.tab = 'people';
    return query;
  }

  function save(leadId: string, companyId: string, contactId: string | undefined, query: LocationQuery) {
    if (!current()) return;
    const ref = createUuidV4();
    visits.set(ref, {
      leadId, query: profileQuery(query),
      companyId: session.isAdmin ? inboxObjectId(companyId) : null,
      contactId: session.isAdmin ? inboxObjectId(contactId) : null,
    });
    return { customerReturnRef: ref };
  }

  function read(leadId: string | null) {
    const ref = router.options.history.state.customerReturnRef;
    if (!current() || !leadId || typeof ref !== 'string') return;
    const visit = visits.get(ref);
    if (visit?.leadId !== leadId) return;
    return { ...visit, state: { customerReturnRef: ref } };
  }

  return { profileQuery, save, read };
}
