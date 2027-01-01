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
    portalCustomers: (generation: number, cursor?: string) => ['restricted', generation, 'customers', cursor] as const,
    portalLead: (generation: number, lead: string) => ['restricted', generation, 'lead', lead] as const,
    portalDelivery: (generation: number, lead: string, delivery: string) =>
      ['restricted', generation, 'delivery', lead, delivery] as const,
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
    verticalPacks: () => ['sourcing', 'vertical-packs'] as const,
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
    capabilities: () => ['inbox', 'capabilities'] as const,
    leadWhatsAppScope: (workspaceId: string, userId: string) =>
      ['inbox', 'lead-whatsapp', workspaceId, userId] as const,
    leadWhatsAppCapability: (workspaceId: string, userId: string) =>
      ['inbox', 'lead-whatsapp', workspaceId, userId, 'capability'] as const,
    leadWhatsAppProgress: (workspaceId: string, userId: string, leadIds: readonly string[]) =>
      ['inbox', 'lead-whatsapp', workspaceId, userId, 'progress', [...new Set(leadIds)].sort()] as const,
    leadWhatsAppOptions: (workspaceId: string, userId: string, leadId: string) =>
      ['inbox', 'lead-whatsapp', workspaceId, userId, 'options', leadId] as const,
    leadMailEvents: (workspaceId: string, userId: string, leadId: string) =>
      ['inbox', 'lead-whatsapp', workspaceId, userId, 'mail-events', leadId] as const,
    conversations: (params?: Record<string, unknown>) => ['inbox', 'conversations', params ?? {}] as const,
    conversation: (conversationId: string) => ['inbox', 'conversation', conversationId] as const,
    messages: (conversationId: string) => ['inbox', 'messages', conversationId] as const,
    command: (commandId: string) => ['inbox', 'command', commandId] as const,
    context: (conversationId: string) => ['inbox', 'context', conversationId] as const,
    buyerLeads: (conversationId: string, q = '') => ['inbox', 'buyer-leads', conversationId, q] as const,
    verifiedInbound: (params?: { leadId?: string; phone?: string }) =>
      ['inbox', 'verified-inbound', params ?? {}] as const,
    replies: (params?: Record<string, unknown>) => ['inbox', 'replies', params ?? {}] as const,
    replyBody: (replyId: string, full = false) => ['inbox', 'reply-body', replyId, full] as const,
    replyCopilot: (replyId: string) => ['inbox', 'reply-copilot', replyId] as const,
    manualReplyDraft: (replyId: string) => ['inbox', 'manual-reply-draft', replyId] as const,
    inboundThreads: (params?: Record<string, unknown>) => ['inbox', 'inbound-threads', params ?? {}] as const,
    inboundThreadDetail: (threadId: string) => ['inbox', 'inbound-thread', threadId] as const,
    inboundThreadTargets: (threadId: string, q = '') => ['inbox', 'inbound-thread-targets', threadId, q] as const,
    recipientReviews: (params?: { status?: string; cursor?: string; limit?: number }) =>
      ['inbox', 'recipient-reviews', params ?? {}] as const,
    recipientReviewDetail: (reviewId: string) => ['inbox', 'recipient-review', reviewId] as const,
    emails: (params?: { cursor?: string; limit?: number }) => ['inbox', 'emails', params ?? {}] as const,
    reminders: (params?: { conversationId?: string; status?: string }) =>
      ['inbox', 'reminders', params ?? {}] as const,
  },

  purchases: {
    all: ['purchases'] as const,
    list: (params?: Record<string, unknown>) => ['purchases', 'list', params ?? {}] as const,
    quotes: (projectId: string) => ['purchases', 'quotes', projectId] as const,
    quotesByConversation: (conversationId: string) =>
      ['purchases', 'quotes-by-conversation', conversationId] as const,
    quotesAll: (params?: { projectId?: string; conversationId?: string }) =>
      ['purchases', 'quotes-query', params ?? {}] as const,
    sourceMessage: (sourceId: string) => ['purchases', 'source-message', sourceId] as const,
    capabilities: () => ['purchases', 'capabilities'] as const,
    qgos: (params?: Record<string, unknown>) => ['purchases', 'qgos', params ?? {}] as const,
    qgoDetail: (qgoId: string) => ['purchases', 'qgo', qgoId] as const,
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
    draftsQuery: (params?: { mine?: boolean; provider?: string; cursor?: string; q?: string }) =>
      ['social', 'drafts-query', params ?? {}] as const,
    draftDetail: (draftId: string) => ['social', 'draft', draftId] as const,
    accounts: () => ['social', 'accounts'] as const,
    tiktokSettings: (accountId: string) => ['social', 'tiktok-settings', accountId] as const,
    connectionAttempt: (attemptId: string) => ['social', 'connection-attempt', attemptId] as const,
    asset: (assetId: string) => ['social', 'asset', assetId] as const,
    batch: (batchId: string) => ['social', 'batch', batchId] as const,
    publishTasks: (params?: Record<string, unknown>) => ['social', 'publish-tasks', params ?? {}] as const,
    publishTaskDetail: (taskId: string) => ['social', 'publish-task', taskId] as const,
    postAnalytics: (taskId: string) => ['social', 'post-analytics', taskId] as const,
    postComments: (taskId: string, params?: { parentCommentId?: string; cursor?: string }) =>
      ['social', 'post-comments', taskId, params ?? {}] as const,
    xEngagements: (taskId: string, kind: string) => ['social', 'x-engagements', taskId, kind] as const,
  },

  analytics: {
    all: ['analytics'] as const,
    costReport: (windowDays = 30) => ['analytics', 'cost-report', windowDays] as const,
    usageSummary: (windowDays: 28 | 30 = 30) => ['analytics', 'usage-summary', windowDays] as const,
    metrics: (metric: 'vric' | 'catalog' | 'observations' | 'rollups' | 'source-yield') =>
      ['analytics', 'metrics', metric] as const,
    metricsQuery: (
      metric: 'vric' | 'catalog' | 'observations' | 'rollups' | 'source-yield',
      params?: Record<string, unknown>,
    ) => ['analytics', 'metrics', metric, params ?? {}] as const,
    weeklyReport: (params?: { from?: string; to?: string; icpId?: string }) =>
      ['analytics', 'weekly-report', params ?? {}] as const,
    reconciliation: (date?: string) => ['analytics', 'reconciliation', date ?? 'today'] as const,
    judgmentStats: (params?: { icpId?: string; from?: string; to?: string }) =>
      ['analytics', 'judgment-stats', params ?? {}] as const,
    overview: (windowDays: 28 | 30 = 30) => ['analytics', 'overview', windowDays] as const,
  },

  settings: {
    all: ['settings'] as const,
    employees: () => ['settings', 'employees'] as const,
    members: () => ['settings', 'members'] as const,
    mailboxes: () => ['settings', 'mailboxes'] as const,
    mailboxUsage: () => ['settings', 'mailbox-usage'] as const,
    senderDomains: () => ['settings', 'sender-domains'] as const,
    warmupChecklist: () => ['settings', 'warmup-checklist'] as const,
    seedTests: (domain?: string) => ['settings', 'seed-tests', domain ?? 'all'] as const,
    whatsappQr: (accountId: string) => ['settings', 'whatsapp-qr', accountId] as const,
    whatsappDevice: (accountId: string) => ['settings', 'whatsapp-device', accountId] as const,
    health: () => ['settings', 'health'] as const,
    dnc: () => ['settings', 'dnc'] as const,
    dncQuery: (params?: { type?: string; cursor?: string; limit?: number }) =>
      ['settings', 'dnc', params ?? {}] as const,
    footerSettings: () => ['settings', 'footer-settings'] as const,
    templates: () => ['settings', 'templates'] as const,
    templatesQuery: (params?: { kind?: string; state?: string }) =>
      ['settings', 'templates', params ?? {}] as const,
    legalReviews: (subjectKind?: string) => ['settings', 'legal-reviews', subjectKind ?? 'all'] as const,
    contactConsent: (contactRef: string) => ['settings', 'contact-consent', contactRef] as const,
    callBases: (contactRef?: string) => ['settings', 'call-bases', contactRef ?? 'all'] as const,
    t1Readiness: () => ['settings', 't1-readiness'] as const,
    t1Sequences: () => ['settings', 't1-sequences'] as const,
    experiments: () => ['settings', 'experiments'] as const,
    experimentDetail: (experimentId: string) => ['settings', 'experiment', experimentId] as const,
    campaigns: () => ['settings', 'campaigns'] as const,
    campaignDetail: (campaignId: string) => ['settings', 'campaign', campaignId] as const,
    audit: (cursor?: string) => ['settings', 'audit', cursor ?? 'first'] as const,
    auditQuery: (params?: { limit?: number; action?: string; from?: string; to?: string; cursor?: string }) =>
      ['settings', 'audit-query', params ?? {}] as const,
  },

  ops: {
    all: ['ops'] as const,
    session: () => ['ops', 'session'] as const,
    overview: () => ['ops', 'overview'] as const,
    alerts: () => ['ops', 'alerts'] as const,
    workspaces: () => ['ops', 'workspaces'] as const,
    workspaceDetail: (workspaceId: string) => ['ops', 'workspace', workspaceId] as const,
    dispatchReviews: (workspaceId: string, params?: { view?: string; after?: string }) =>
      ['ops', 'dispatch-reviews', workspaceId, params ?? {}] as const,
    quarantinedEvents: (workspaceId: string, params?: Record<string, unknown>) =>
      ['ops', 'event-quarantine', workspaceId, params ?? {}] as const,
    quarantinedEventDetail: (workspaceId: string, eventId: string) =>
      ['ops', 'event-quarantine-detail', workspaceId, eventId] as const,
    attribution: (workspaceId: string) => ['ops', 'attribution', workspaceId] as const,
    providers: () => ['ops', 'providers'] as const,
    providerHealth: (workspaceId?: string) => ['ops', 'provider-health', workspaceId ?? 'all'] as const,
    channels: () => ['ops', 'channels'] as const,
    sources: (params?: { status?: string; q?: string; limit?: number }) =>
      ['ops', 'sources', params ?? {}] as const,
    users: (q?: string) => ['ops', 'users', q ?? ''] as const,
    schedules: () => ['ops', 'schedules'] as const,
    workflows: (params?: { status?: string; limit?: number }) => ['ops', 'workflows', params ?? {}] as const,
    audit: (params?: { limit?: number; workspaceId?: string; realm?: string }) =>
      ['ops', 'audit', params ?? {}] as const,
    cooperationIntents: (params?: { status?: string; limit?: number; offset?: number }) =>
      ['ops', 'cooperation-intents', params ?? {}] as const,
    channelRuntimeSummary: () => ['ops', 'channel-runtime-summary'] as const,
    channelRuntimeDiagnostics: (workspaceId: string) =>
      ['ops', 'channel-runtime-diagnostics', workspaceId] as const,
  },
} as const;
