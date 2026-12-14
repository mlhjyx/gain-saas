import { requestClient } from './request';

export interface WorkspaceUsageSummaryView {
  canonicalCompanies?: { total: number };
  canonicalContacts?: { total: number };
  companies?: {
    active?: number;
    draft?: number;
    enriching?: number;
    review?: number;
    total: number;
  };
  discoveryRuns?: {
    completed?: number;
    failed?: number;
    running?: number;
    total: number;
  };
  icps?: {
    active?: number;
    total: number;
  };
  operationArtifacts?: {
    personalBytes?: number;
    personalCount?: number;
    total: number;
    totalBytes?: number;
  };
  saas?: {
    activeMembers: number;
    alertLevel: 'critical' | 'ok' | 'warning';
    campaigns: number;
    outreachSent30d: number;
    outreachWindowDays?: number;
    outreachWindowStart?: string;
    outreachWindowEnd?: string;
    outreachSentInWindow?: number;
    qgos: number;
    saos: number;
    storageQuota: {
      isDefault: boolean;
      maxBytesPerWorkspace: string;
      maxDocumentsPerCompany: number;
      maxDocumentsPerWorkspace: number;
      maxExportsPerDay?: number;
    };
  };
  sellerDocuments?: {
    failed?: number;
    pendingUpload?: number;
    pendingUploadBytes?: number;
    processing?: number;
    quota?: {
      maxBytesPerWorkspace?: number;
      maxPerCompany?: number;
      maxPerWorkspace?: number;
    };
    ready?: number;
    readyBytes?: number;
    total: number;
    totalBytes: number;
  };
  siteAssets?: {
    total: number;
    totalBytes?: number;
  };
  siteReleases?: {
    total: number;
    totalBytes?: number;
  };
  workspaceId: string;
}

export async function fetchWorkspaceUsageSummary(
  windowDays: 28 | 30 = 30,
): Promise<WorkspaceUsageSummaryView | null> {
  const res = await requestClient.get<WorkspaceUsageSummaryView | null>(
    '/workspace/usage-summary',
    { params: { windowDays }, silentErrorToast: true } as Record<string, unknown>,
  );
  if (!res || typeof res !== 'object' || Array.isArray(res)) return null;
  return res;
}
