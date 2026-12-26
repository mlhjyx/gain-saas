/**
 * 全站强类型 TanStack Vue Query Key 工厂。
 *
 * 约定：
 * - 顶层作用域统一按业务域隔离，便于按域精准 invalidateQueries；
 * - 凡依赖 `companyId` 的查询，调用方必须声明 `enabled: computed(() => Boolean(companyId))`，
 *   杜绝 `onboarding.complete=false`（companyId=null）时拼出 `/api/companies/null/...`。
 */

export type ActivationKind = 'owner' | 'employee';

export const queryKeys = {
  auth: {
    all: ['auth'] as const,
    session: () => ['auth', 'session'] as const,
    registrationPolicy: () => ['auth', 'registration-policy'] as const,
    activationPolicy: (kind: ActivationKind) => ['auth', 'activation-policy', kind] as const,
  },

  workspace: {
    all: ['workspace'] as const,
    context: () => ['workspace', 'context'] as const,
    usageSummary: (windowDays: 28 | 30 = 30) => ['workspace', 'usage-summary', windowDays] as const,
    actionSummary: () => ['workspace', 'action-summary'] as const,
  },

  today: {
    all: ['today'] as const,
    admin: () => ['today', 'admin'] as const,
    member: () => ['today', 'member'] as const,
    health: () => ['today', 'health'] as const,
    tasksSummary: (icpId?: string) => ['today', 'tasks-summary', icpId ?? 'all'] as const,
    lookupRequests: (params?: { status?: string; leadId?: string }) =>
      ['today', 'lookup-requests', params ?? {}] as const,
    handovers: (cursor?: string) => ['today', 'handovers', cursor ?? 'first'] as const,
    reminders: (params?: { conversationId?: string; status?: string }) =>
      ['today', 'reminders', params ?? {}] as const,
  },

  notifications: {
    all: ['notifications'] as const,
    list: () => ['notifications', 'list'] as const,
  },

  handovers: {
    all: ['handovers'] as const,
    list: (cursor?: string) => ['handovers', 'list', cursor ?? 'first'] as const,
  },

  restricted: {
    all: ['restricted'] as const,
    projects: (params?: { projectId?: string; cursor?: string; limit?: number }) =>
      ['restricted', 'projects', params ?? {}] as const,
    employees: () => ['restricted', 'employees'] as const,
  },

  customers: {
    all: ['customers'] as const,
    canonicalList: (params?: { cursor?: string; limit?: number; status?: string }) =>
      ['customers', 'canonical-list', params ?? {}] as const,
    canonicalDetail: (companyId: string) => ['customers', 'canonical-detail', companyId] as const,
    enrichmentResults: (companyId: string, params?: { cursor?: string; runId?: string }) =>
      ['customers', 'enrichment-results', companyId, params ?? {}] as const,
    leads: (params?: {
      buyerRoleStatus?: 'unknown' | 'other';
      icpId?: string;
      queue?: string;
      status?: string;
      limit?: number;
      cursor?: string;
    }) => ['customers', 'leads', params ?? {}] as const,
    leadPackage: (leadId: string) => ['customers', 'lead-package', leadId] as const,
    memberContacts: (leadId: string) => ['customers', 'member-contacts', leadId] as const,
    lookupRequests: (params?: { leadId?: string; status?: string }) =>
      ['customers', 'lookup-requests', params ?? {}] as const,
    t0Touches: (leadId: string) => ['customers', 't0-touches', leadId] as const,
  },

  sourcing: {
    all: ['sourcing'] as const,
    icps: () => ['sourcing', 'icps'] as const,
    icpDetail: (icpId: string) => ['sourcing', 'icp', icpId] as const,
    icpFeedback: (icpId: string) => ['sourcing', 'icp-feedback', icpId] as const,
    queryPlans: (icpId: string) => ['sourcing', 'query-plans', icpId] as const,
    confirmationPreview: (planId: string) => ['sourcing', 'confirmation-preview', planId] as const,
    leadQueues: (icpId: string) => ['sourcing', 'lead-queues', icpId] as const,
    leads: (params?: {
      icpId?: string;
      queue?: string;
      status?: string;
      buyerRoleStatus?: 'unknown' | 'other';
      cursor?: string;
      limit?: number;
    }) => ['sourcing', 'leads', params ?? {}] as const,
    leadPackage: (leadId: string) => ['sourcing', 'lead-package', leadId] as const,
    tasks: (icpId?: string) => ['sourcing', 'tasks', icpId ?? 'all'] as const,
    taskDetail: (taskId: string, planId?: string) => ['sourcing', 'task', taskId, planId ?? 'none'] as const,
    taskRun: (taskId: string, taskRunId: string) => ['sourcing', 'task-run', taskId, taskRunId] as const,
    tasksSummary: (icpId?: string) => ['sourcing', 'tasks-summary', icpId ?? 'all'] as const,
    runLinks: (params?: { icpId?: string; planId?: string }) => ['sourcing', 'run-links', params ?? {}] as const,
    discoveryRun: (runId: string) => ['sourcing', 'discovery-run', runId] as const,
    discoveryRunEvents: (runId: string, after?: number) => ['sourcing', 'discovery-run-events', runId, after ?? 0] as const,
    discoveryRunJobs: (runId: string, cursor?: string) => ['sourcing', 'discovery-run-jobs', runId, cursor ?? 'first'] as const,
    discoveryProgress: (runId: string) => ['sourcing', 'discovery-progress', runId] as const,
    discoveryResultView: (runId: string) => ['sourcing', 'discovery-result-view', runId] as const,
    marketRecommendations: (companyId: string) => ['sourcing', 'market-recommendations', companyId] as const,
    latestMarketCandidates: (companyId: string) => ['sourcing', 'market-candidates-latest', companyId] as const,
  },

  inbox: {
    all: ['inbox'] as const,
    conversations: (params?: Record<string, unknown>) => ['inbox', 'conversations', params ?? {}] as const,
    messages: (conversationId: string) => ['inbox', 'messages', conversationId] as const,
    context: (conversationId: string) => ['inbox', 'context', conversationId] as const,
    replies: (params?: Record<string, unknown>) => ['inbox', 'replies', params ?? {}] as const,
    inboundThreads: (params?: Record<string, unknown>) => ['inbox', 'inbound-threads', params ?? {}] as const,
    reminders: (params?: { conversationId?: string; status?: string }) =>
      ['inbox', 'reminders', params ?? {}] as const,
  },

  purchases: {
    all: ['purchases'] as const,
    list: (params?: Record<string, unknown>) => ['purchases', 'list', params ?? {}] as const,
    quotes: (projectId: string) => ['purchases', 'quotes', projectId] as const,
    capabilities: () => ['purchases', 'capabilities'] as const,
    qgos: (params?: Record<string, unknown>) => ['purchases', 'qgos', params ?? {}] as const,
    saos: (params?: Record<string, unknown>) => ['purchases', 'saos', params ?? {}] as const,
  },

  catalog: {
    all: ['catalog'] as const,
    onboardingStatus: () => ['catalog', 'onboarding-status'] as const,
    onboardingPreview: () => ['catalog', 'onboarding-preview'] as const,
    companies: () => ['catalog', 'companies'] as const,
    company: (companyId: string) => ['catalog', 'company', companyId] as const,
    companyCompleteness: (companyId: string) => ['catalog', 'company-completeness', companyId] as const,
    companyUnderstandingPreview: (companyId: string) => ['catalog', 'company-understanding-preview', companyId] as const,
    offerings: (companyId: string) => ['catalog', 'offerings', companyId] as const,
    claims: (companyId: string, status?: string) => ['catalog', 'claims', companyId, status ?? 'all'] as const,
    sellerDocuments: (companyId: string) => ['catalog', 'seller-documents', companyId] as const,
    sellerDocumentsSearch: (companyId: string, q: string) => ['catalog', 'seller-documents-search', companyId, q] as const,
    sellerDocumentDetail: (documentId: string) => ['catalog', 'seller-document', documentId] as const,
    storageQuota: () => ['catalog', 'storage-quota'] as const,
    claimsGroups: (companyId: string) => ['catalog', 'claims-groups', companyId] as const,
    conflicts: (companyId: string) => ['catalog', 'conflicts', companyId] as const,
    onboardingSuggestions: (params?: { companyId?: string; status?: string }) =>
      ['catalog', 'onboarding-suggestions', params ?? {}] as const,
    profileSuggestions: (companyId: string) => ['catalog', 'profile-suggestions', companyId] as const,
  },

  social: {
    all: ['social'] as const,
    capabilities: () => ['social', 'capabilities'] as const,
    drafts: () => ['social', 'drafts'] as const,
    accounts: () => ['social', 'accounts'] as const,
    batch: (batchId: string) => ['social', 'batch', batchId] as const,
  },

  analytics: {
    all: ['analytics'] as const,
    costReport: (windowDays = 30) => ['analytics', 'cost-report', windowDays] as const,
    usageSummary: (windowDays: 28 | 30 = 30) => ['analytics', 'usage-summary', windowDays] as const,
    metrics: (metric: 'vric' | 'catalog' | 'observations' | 'rollups' | 'source-yield') =>
      ['analytics', 'metrics', metric] as const,
  },

  settings: {
    all: ['settings'] as const,
    employees: () => ['settings', 'employees'] as const,
    mailboxes: () => ['settings', 'mailboxes'] as const,
    health: () => ['settings', 'health'] as const,
    dnc: () => ['settings', 'dnc'] as const,
    templates: () => ['settings', 'templates'] as const,
    t1Readiness: () => ['settings', 't1-readiness'] as const,
    experiments: () => ['settings', 'experiments'] as const,
    audit: (cursor?: string) => ['settings', 'audit', cursor ?? 'first'] as const,
  },
} as const;
