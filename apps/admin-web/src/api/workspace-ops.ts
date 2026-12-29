import { adminRequest, isId } from './desk';

export type WorkspaceStatus = 'ACTIVE' | 'DISABLED' | 'ARCHIVED';
export const workspaceStatusLabels = { ACTIVE: '启用', DISABLED: '停用', ARCHIVED: '归档' };
export const platformWorkspaceListPath = '/directory/workspace/operations';

export interface WorkspaceListEntry {
  id: string;
  name: string;
  status: WorkspaceStatus;
}

type RestrictedStatus = Exclude<WorkspaceStatus, 'ACTIVE'>;

interface WorkspaceInfo extends WorkspaceListEntry {
  statusNote: string | null;
}

export interface WorkspaceDetail {
  workspace: WorkspaceInfo;
  memberSummary: { total: number; active: number; pendingActivation: number };
  registry: { enabled: boolean } | null;
  storageQuota: {
    workspaceId: string;
    maxDocumentsPerWorkspace: number;
    maxDocumentsPerCompany: number;
    maxBytesPerWorkspace: string;
  };
  activeSessions: number;
  engine: {
    available: boolean;
    exists: boolean;
    sellerDocuments: { total: number; totalBytes: number | null; pendingUpload: number } | null;
  };
}

export interface WorkspaceDiagnoseCheck {
  key: string;
  label: string;
  status: 'ok' | 'warn' | 'error' | 'unknown';
  summary: string;
}

export interface WorkspaceDiagnoseResult {
  workspaceId: string;
  checkedAt: string;
  workspace: WorkspaceInfo;
  summary: {
    activeMembers: number;
    pendingActivationMembers: number;
    activeSessions: number;
    totalDocuments: number | null;
    totalBytes: number | null;
    pendingUpload: number | null;
    recentRunsCount: number | null;
    failedRunsCount: number | null;
    unpublishedOutboxCount: number | null;
    parkedOutboxCount: number | null;
  };
  checks: WorkspaceDiagnoseCheck[];
}

export interface WorkspaceStatusUpdateResult {
  auditMirrored?: boolean;
  workspace: WorkspaceListEntry & { statusUpdatedAt?: string | null };
}

type StatusUpdate =
  | { status: 'ACTIVE'; note?: string }
  | { status: RestrictedStatus; note?: string; confirmation: {
      targetId: string; targetLabel: string; consequence: string; confirmed: true;
    } };

export function workspaceStatusConsequence(status: RestrictedStatus, workspaceName: string): string {
  return status === 'DISABLED'
    ? `停用工作空间 ${workspaceName}，立即撤销全部租户会话与执行授权并停止后台调度`
    : `归档工作空间 ${workspaceName}，立即撤销全部租户会话与执行授权并停止后台调度`;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function string(value: unknown): value is string {
  return typeof value === 'string';
}

function nullableString(value: unknown): value is string | null {
  return value === null || string(value);
}

function isWorkspaceStatus(value: unknown): value is WorkspaceStatus {
  return value === 'ACTIVE' || value === 'DISABLED' || value === 'ARCHIVED';
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function workspaceInfo(value: unknown, id: string): value is WorkspaceInfo {
  return record(value) && value.id === id && string(value.name) &&
    isWorkspaceStatus(value.status) && nullableString(value.statusNote);
}

function detail(value: unknown, id: string): value is WorkspaceDetail {
  if (!record(value)) return false;
  const { workspace, memberSummary, registry, storageQuota, activeSessions, engine } = value;
  return workspaceInfo(workspace, id) &&
    record(memberSummary) && [memberSummary.total, memberSummary.active, memberSummary.pendingActivation].every(count) &&
    (registry === null || (record(registry) && typeof registry.enabled === 'boolean')) &&
    record(storageQuota) && storageQuota.workspaceId === id &&
    [storageQuota.maxDocumentsPerWorkspace, storageQuota.maxDocumentsPerCompany].every(count) &&
    string(storageQuota.maxBytesPerWorkspace) && /^\d+$/.test(storageQuota.maxBytesPerWorkspace) &&
    count(activeSessions) && record(engine) && typeof engine.available === 'boolean' && typeof engine.exists === 'boolean' &&
    (engine.sellerDocuments === null || (record(engine.sellerDocuments) &&
      count(engine.sellerDocuments.total) && count(engine.sellerDocuments.pendingUpload) &&
      (engine.sellerDocuments.totalBytes === null || count(engine.sellerDocuments.totalBytes))));
}

function diagnosis(value: unknown, id: string): value is WorkspaceDiagnoseResult {
  if (!record(value)) return false;
  const { workspaceId, workspace, checkedAt, summary, checks } = value;
  return workspaceId === id && workspaceInfo(workspace, id) &&
    string(checkedAt) && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(checkedAt) && Number.isFinite(Date.parse(checkedAt)) &&
    record(summary) && [summary.activeMembers, summary.pendingActivationMembers, summary.activeSessions].every(count) &&
    [summary.totalDocuments, summary.totalBytes, summary.pendingUpload, summary.recentRunsCount,
      summary.failedRunsCount, summary.unpublishedOutboxCount, summary.parkedOutboxCount].every(
      item => item === null || count(item)) &&
    Array.isArray(checks) && checks.every(check => record(check) &&
      [check.key, check.label, check.summary].every(item => string(item) && item.length > 0) &&
      (check.status === 'ok' || check.status === 'warn' || check.status === 'error' || check.status === 'unknown'));
}

function statusUpdate(value: unknown, id: string, status: WorkspaceStatus): value is WorkspaceStatusUpdateResult {
  if (!record(value) || !record(value.workspace)) return false;
  const { workspace } = value;
  return (value.auditMirrored === undefined || typeof value.auditMirrored === 'boolean') &&
    workspace.id === id && string(workspace.name) && workspace.status === status &&
    (workspace.statusUpdatedAt === undefined || nullableString(workspace.statusUpdatedAt));
}

async function request(
  workspaceId: string, suffix: 'detail' | 'diagnose' | 'status', signal: AbortSignal, body?: StatusUpdate,
): Promise<unknown> {
  if (!isId(workspaceId)) throw new Error('Invalid workspace ID');
  const envelope = await adminRequest<unknown>(`/workspaces/${workspaceId}/${suffix}`, signal, body);
  return record(envelope) ? envelope.data : undefined;
}

export async function listPlatformWorkspaces(signal: AbortSignal): Promise<WorkspaceListEntry[]> {
  const envelope = await adminRequest<unknown>('/workspaces', signal);
  const rows = record(envelope) && record(envelope.data) ? envelope.data.workspaces : undefined;
  if (!Array.isArray(rows)) throw new Error('Invalid workspace list response');
  const seen = new Set<string>();
  return rows.map((row: unknown) => {
    if (!record(row) || !isId(row.id) || !string(row.name) || !isWorkspaceStatus(row.status)) {
      throw new Error('Invalid workspace list row');
    }
    const id = row.id.toLowerCase();
    if (seen.has(id)) throw new Error('Duplicate workspace list row');
    seen.add(id);
    return { id, name: row.name, status: row.status };
  });
}

export async function getWorkspaceDetail(workspaceId: string, signal: AbortSignal): Promise<WorkspaceDetail> {
  const data = await request(workspaceId, 'detail', signal);
  if (!detail(data, workspaceId)) throw new Error('Invalid workspace detail response');
  return data;
}

export async function diagnoseWorkspace(workspaceId: string, signal: AbortSignal): Promise<WorkspaceDiagnoseResult> {
  const data = await request(workspaceId, 'diagnose', signal);
  if (!diagnosis(data, workspaceId)) throw new Error('Invalid workspace diagnose response');
  return data;
}

export async function updateWorkspaceStatus(
  workspaceId: string, payload: StatusUpdate, signal: AbortSignal,
): Promise<WorkspaceStatusUpdateResult> {
  const data = await request(workspaceId, 'status', signal, payload);
  if (!statusUpdate(data, workspaceId, payload.status)) throw new Error('Invalid workspace status response');
  return data;
}
