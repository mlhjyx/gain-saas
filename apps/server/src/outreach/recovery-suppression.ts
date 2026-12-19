import { isRecoveryHeld, mayReplayWorkspace, recoveryConfigured } from '../shared/recovery-hold.js';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import {
  canonicalizeSuppressionChannel,
  type WorkspaceSuppressionChannelType,
} from '@gain-saas/shared';
import type { EngineHttp } from '../bff/engine-http.js';
import type { AppConfig } from '../config/configuration.js';
import {
  PENDING_CONTENT_PURPOSE,
  THREAD_META_PURPOSE,
} from '../followup/mail-links.service.js';
import {
  type FollowupServicePrincipals,
  recordServiceAudit,
  requireServiceActor,
} from '../followup/service-principals.service.js';
import type { AuditService } from '../shared/audit.service.js';
import {
  isCurrentLiveFollowupSource,
  lockFollowupClass,
} from '../shared/followup-classification.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import type {
  OutreachConsentService,
  OutreachTenant,
} from './outreach-consent.service.js';
import { lockOutreachContact } from './outreach-dispatch-lock.js';
import {
  dncChannelKey,
  type DncChannelCheckInput,
  type DncChannelCheckResult,
  type OutreachDncChecker,
} from './outreach-dnc.checker.js';
import {
  OutreachGlobalSuppressionService,
  readGlobalSuppressionGate,
  type WorkspaceServiceSuppressionReason,
} from './outreach-global-suppression.service.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import {
  heldBounceAddressKeys,
  reviewAddressKeys,
} from './outreach-recipient-review.store.js';

/**
 * 受控恢复期两侧精确禁联对账与补齐（不进入日常热路径，仅由显式恢复步骤调用）。
 *
 * 硬边界：
 * - 不新增长期 PII 存储，不改库结构或合同，不直接改引擎数据库；
 * - 复用既有 SaaS PiiCryptoService / OutreachGlobalSuppressionService / EngineHttp /
 *   EngineOutreachDncChecker / bounce-events 服务回写路径；
 * - 严禁将单地址扩大为域名/公司级禁联；
 * - 严禁将可撤回 recipient_request / personal.refused / hard_bounce / 未证明来源提升为 LEGAL；
 * - 不可证明、解密失败、404 缺失联系点、多邮箱共享 contactRef、待核中的记录一律保持 pendingReview。
 */

export type SuppressionRecoveryMode = 'reconcile' | 'engine_behind' | 'saas_behind';

export interface RecoverySuppressionDeps {
  readonly prisma: PrismaService;
  readonly crypto?: PiiCryptoService;
  readonly globalSuppression: OutreachGlobalSuppressionService;
  readonly dncChecker: OutreachDncChecker;
  readonly engineHttp: EngineHttp;
  readonly config: Pick<
    AppConfig,
    'ENGINE_ORIGIN' | 'OUTREACH_ENGINE_SERVICE_TOKEN'
  > & { readonly OUTREACH_SEND_ENABLED?: boolean };
  readonly audit?: AuditService;
  readonly consentService?: OutreachConsentService;
  readonly principals?: FollowupServicePrincipals;
}

export interface RecoverWorkspaceSuppressionsInput {
  readonly tenant: OutreachTenant;
  readonly mode?: SuppressionRecoveryMode;
  readonly dryRun?: boolean;
  /** 生产受控恢复窗口可置 true，强制校验 OUTREACH_SEND_ENABLED !== true 后才执行。 */
  readonly requireSendDisabled?: boolean;
}

export interface RecoverySuppressionActionItem {
  readonly direction: 'saas_to_engine' | 'engine_to_saas';
  readonly kind: 'legal_suppression' | 'hard_bounce_writeback' | 'manual_preference' | 'saas_legal_consent';
  readonly channel: WorkspaceSuppressionChannelType;
  readonly maskedValue: string | null;
  readonly valueHash: string | null;
  readonly reason: string;
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly contactRef?: string | null;
  readonly contactPointId?: string | null;
  readonly status: 'planned' | 'replayed' | 'already_synced' | 'duplicate' | 'backfilled' | 'already_aligned' | 'failed';
  readonly detail?: string;
}

export interface RecoveryReadbackItem {
  readonly target: 'engine_channel' | 'saas_consent';
  readonly channel: WorkspaceSuppressionChannelType;
  readonly maskedValue: string | null;
  readonly valueHash: string | null;
  readonly contactRef?: string | null;
  readonly expectedKind: 'legal' | 'hard_bounce' | 'manual_preference' | 'engine_preserved' | 'saas_opt_out';
  readonly expectedReason?: string;
  readonly exactWorkspaceReasons?: readonly string[];
  readonly expectsGlobalHardBounce?: boolean;
  readonly verified: boolean;
  readonly suppressed: boolean;
  readonly scope: 'workspace' | 'global' | null;
  readonly reason: string | null;
  readonly reasons: readonly string[];
  readonly revocable: boolean;
  readonly failureReason?: string;
}

export interface RecoveryLocalOnlyItem {
  readonly code:
    | 'LOCAL_ONLY_TOKEN_PRESERVED'
    | 'LOCAL_ONLY_WORKSPACE_REPLY'
    | 'RECIPIENT_REVIEW_LOCAL_ONLY'
    | 'RECIPIENT_REVIEW_COMPANY_SCOPE_LOCAL_ONLY'
    | 'BOUNCE_NON_LIVE_SOURCE'
    | 'BOUNCE_EXCLUDED_FAILED_ROW'
    | 'LOCAL_HARD_BOUNCE_NO_CONTACT_POINT';
  readonly sourceId: string;
  readonly contactRef?: string | null;
  readonly maskedValue?: string | null;
  readonly valueHash?: string | null;
  readonly detail: string;
}

export interface RecoveryEnginePreservedItem {
  readonly engineSuppressionId: string;
  readonly channel: WorkspaceSuppressionChannelType;
  readonly maskedValue: string;
  readonly valueHash: string;
  readonly reason: string;
  readonly protectionClass: string;
  readonly revocable: boolean;
  readonly readbackVerified: boolean;
}

export interface RecoveryPendingReviewItem {
  readonly code:
    | 'PENDING_QUEUE_TRUNCATED'
    | 'EXISTING_PENDING_SUPPRESSION_NOT_DRAINED'
    | 'REQUEUED_SUPPRESSION_NOT_DRAINED'
    | 'WORKSPACE_PENDING_QUEUE_NOT_EMPTY'
    | 'ENGINE_SUPPRESSION_LIST_TRUNCATED'
    | 'TOKEN_EMAIL_DECRYPT_FAILED'
    | 'TOKEN_EMAIL_UNRESOLVABLE'
    | 'USED_UNSUBSCRIBE_TOKEN_WITHOUT_LOCAL_OPT_OUT'
    | 'REPLY_EMAIL_DECRYPT_FAILED'
    | 'REPLY_EMAIL_UNRESOLVABLE'
    | 'REPLY_PROVENANCE_UNPROVABLE'
    | 'PURE_INBOUND_UNSUB_EMAIL_EXPIRED_OR_UNRESOLVABLE'
    | 'RECIPIENT_REVIEW_EMAIL_UNRESOLVABLE'
    | 'RECIPIENT_REVIEW_PERSONAL_SUPPRESSED_UNBACKED'
    | 'LOCAL_RECIPIENT_REVIEW_PENDING'
    | 'LOCAL_SUPPRESSION_HOLDS_PENDING'
    | 'DISMISSED_REVIEW_WITH_PERSONAL_SUPPRESSED_UNBACKED'
    | 'BOUNCE_ORIGIN_UNPROVABLE'
    | 'BOUNCE_WRITEBACK_PREVIOUSLY_FAILED'
    | 'BOUNCE_CONTACT_POINT_NOT_FOUND'
    | 'BOUNCE_REPLAY_FAILED'
    | 'BOUNCE_EMAIL_UNRESOLVABLE_FOR_READBACK'
    | 'SERVICE_TOKEN_UNAVAILABLE'
    | 'ENQUEUE_RETURNED_NULL'
    | 'ENGINE_REVOKED_AFTER_MANUAL_REPLY'
    | 'MANUAL_PREFERENCE_REPLAY_FAILED'
    | 'OPT_OUT_UNSUBSCRIBE_TOKEN_MISSING'
    | 'OPT_OUT_REPLY_MISSING'
    | 'OPT_OUT_REVIEW_MISSING'
    | 'RECOVERY_CONSENT_MISSING_PRIMARY_SOURCE'
    | 'SAAS_CONSENT_OPT_OUT_NO_ENGINE_SYNC_SOURCE'
    | 'LOCAL_HARD_BOUNCE_MISSING_ADDRESS_KEY'
    | 'SAAS_PHONE_OPT_OUT_UNRESOLVABLE'
    | 'SAAS_PHONE_OPT_OUT_NOT_IN_ENGINE'
    | 'HISTORICAL_OPT_OUT_OVERRIDDEN'
    | 'ENGINE_LEGAL_WITHOUT_SAAS_CONTACT_REF'
    | 'SAAS_CONTACT_REF_MULTI_EMAIL_AMBIGUOUS'
    | 'ENGINE_HARD_BOUNCE_MISSING_IN_SAAS_LOCAL'
    | 'ENGINE_EXACT_REASONS_UNSUPPORTED'
    | 'ENGINE_READBACK_MISMATCH'
    | 'SAAS_CONSENT_READBACK_MISMATCH';
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly channel?: WorkspaceSuppressionChannelType;
  readonly maskedValue?: string | null;
  readonly valueHash?: string | null;
  readonly contactRef?: string | null;
  readonly contactPointId?: string | null;
  readonly localProtected?: boolean;
  readonly detail: string;
}

export interface WorkspaceSuppressionRecoveryReport {
  readonly workspaceId: string;
  readonly workspaceClass: string;
  readonly mode: SuppressionRecoveryMode;
  readonly dryRun: boolean;
  readonly executedAt: string;
  readonly sendEnabledObserved: boolean | null;
  /** true 仅当全部可证项已对齐/读回通过、工作空间待同步队列清零、引擎列表未截断、且 pendingReview 为空（dryRun 且无待执行项）。 */
  readonly ready: boolean;
  /** true 仅当全部读回校验通过、待同步队列清零且引擎列表未截断。 */
  readonly readbackVerified: boolean;
  readonly companyEscalationCount: 0;
  readonly pendingQueueBefore: number;
  readonly pendingQueueAfter: number;
  readonly engineListTruncated: boolean;
  readonly counts: {
    readonly saasLegalCandidates: number;
    readonly replayedLegal: number;
    readonly alreadySyncedLegal: number;
    readonly saasHardBounceCandidates: number;
    readonly replayedHardBounces: number;
    readonly duplicateHardBounces: number;
    readonly saasManualCandidates: number;
    readonly replayedManualPreference: number;
    readonly engineActiveTotal: number;
    readonly enginePreserved: number;
    readonly backfilledToSaas: number;
    readonly alreadyAlignedSaas: number;
    readonly localOnlyPreserved: number;
    readonly readbackChecked: number;
    readonly readbackFailed: number;
    readonly pendingReview: number;
  };
  readonly actions: readonly RecoverySuppressionActionItem[];
  readonly readback: readonly RecoveryReadbackItem[];
  readonly localOnlyPreserved: readonly RecoveryLocalOnlyItem[];
  readonly enginePreserved: readonly RecoveryEnginePreservedItem[];
  readonly pendingReview: readonly RecoveryPendingReviewItem[];
  readonly unrecoverableBoundaryNotes: readonly string[];
}

interface EngineSuppressionItem {
  readonly id: string;
  readonly type: WorkspaceSuppressionChannelType;
  readonly value: string;
  readonly canonicalValue: string;
  readonly reason: string;
  readonly protectionClass: string;
  readonly actorId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly suppressedAt: string;
  readonly revokedAt: string | null;
  readonly revokedBy: string | null;
  readonly active: boolean;
  readonly revocable: boolean;
}

interface SaasLegalCandidate {
  readonly email: string;
  readonly reason: WorkspaceServiceSuppressionReason;
  readonly actorId: string;
  readonly occurredAt: Date;
  readonly sourceKind: 'unsubscribe_token' | 'reply_service' | 'recipient_review_confirmed' | 'pure_inbound_service';
  readonly sourceId: string;
  readonly contactRef: string | null;
}

interface SaasManualCandidate {
  readonly email: string;
  readonly occurredAt: Date;
  readonly sourceKind: 'reply_manual' | 'pure_inbound_manual';
  readonly sourceId: string;
  readonly contactRef: string | null;
}

interface SaasHardBounceCandidate {
  readonly id: string;
  readonly status: 'DONE' | 'PENDING';
  readonly contactPointId: string;
  readonly messageId: string;
  readonly smtpCode: string | null;
  readonly receivedAt: Date;
  readonly originKind: 'send' | 'reply';
  readonly originId: string;
  readonly email: string | null;
  readonly expectsGlobalHardBounce: boolean;
}

interface SaasPhoneOptOutCandidate {
  readonly consentId: string;
  readonly contactRef: string;
  readonly phoneE164: string;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 500;
const ENGINE_LIST_LIMIT = 500;
const PENDING_INSPECT_LIMIT = 1000;
const ENGINE_CHANNELS: readonly WorkspaceSuppressionChannelType[] = ['email', 'phone', 'whatsapp'];
const LEGAL_REASONS: ReadonlySet<string> = new Set(['unsubscribe_link', 'unsubscribe', 'complaint']);
const GLOBAL_HARD_BOUNCE_ENHANCED_CODES: ReadonlySet<string> = new Set([
  '5.1.1',
  '5.1.2',
  '5.1.3',
  '5.1.6',
  '5.1.10',
]);
const ENHANCED_STATUS_CODE_RE = /(?:^|[^\d.])(5\.\d{1,3}\.\d{1,3})(?:$|[^\d.])/gu;

const UNRECOVERABLE_BOUNDARY_NOTES: readonly string[] = Object.freeze([
  'engineBehind 恢复点后管理员直接在引擎登记或软撤回的手动 recipient_request（含 email/phone/whatsapp）在 SaaS 无独立副本，须人工核对恢复窗口沟通记录。',
  'saasBehind 恢复点后丢失的 SaaS 独占待核（PENDING / 公司范围 / personal.refused）及未同步退订链接，须在停发态受控补拉 IMAP 并人工复核 UNMATCHED 清单。',
  '超过 90 天留存期或已擦除正文的纯入站退订仅保留审计痕迹、无法自动重推，已按不可证明转入 pendingReview。',
]);

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function maskChannelValue(
  type: WorkspaceSuppressionChannelType,
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  if (type === 'email') {
    const at = value.lastIndexOf('@');
    if (at < 0) return '***';
    return `***@${value.slice(at + 1)}`;
  }
  const digits = value.replace(/\D/gu, '');
  if (digits.length <= 4) return '+***';
  return `+***${digits.slice(-4)}`;
}

function isGlobalHardBounceSmtpCode(smtpCode?: string | null): boolean {
  if (typeof smtpCode !== 'string' || !smtpCode.trim()) return false;
  for (const match of smtpCode.matchAll(ENHANCED_STATUS_CODE_RE)) {
    const code = match[1];
    if (code && GLOBAL_HARD_BOUNCE_ENHANCED_CODES.has(code)) return true;
  }
  return false;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasSignalId(signals: unknown, id: string): boolean {
  return Array.isArray(signals) && signals.some((s) => isObjectRecord(s) && s.id === id);
}

function tryDecryptField(
  crypto: PiiCryptoService | undefined,
  workspaceId: string,
  stored: string | null | undefined,
  purpose: string,
): { ok: true; value: string | null } | { ok: false } {
  if (stored === null || stored === undefined) return { ok: true, value: null };
  if (!crypto) {
    if (stored.startsWith('enc:')) return { ok: false };
    return { ok: true, value: stored };
  }
  try {
    return { ok: true, value: crypto.decryptField(workspaceId, stored, purpose) };
  } catch {
    return { ok: false };
  }
}

function tryDecryptJsonSecret(
  crypto: PiiCryptoService | undefined,
  workspaceId: string,
  stored: string | null | undefined,
  purpose: string,
): Record<string, unknown> | null {
  if (!stored || !crypto?.enabled) return null;
  try {
    const parsed = JSON.parse(crypto.decryptSecret(workspaceId, stored, purpose));
    return isObjectRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function addBinding(
  emailsByContactRef: Map<string, Set<string>>,
  contactRefsByEmail: Map<string, Set<string>>,
  contactRef: string,
  canonicalEmail: string,
): void {
  const ref = contactRef.toLowerCase();
  let emails = emailsByContactRef.get(ref);
  if (!emails) {
    emails = new Set<string>();
    emailsByContactRef.set(ref, emails);
  }
  emails.add(canonicalEmail);
  let refs = contactRefsByEmail.get(canonicalEmail);
  if (!refs) {
    refs = new Set<string>();
    contactRefsByEmail.set(canonicalEmail, refs);
  }
  refs.add(ref);
}

function isKnownExactReason(channel: WorkspaceSuppressionChannelType, reason: string): boolean {
  return LEGAL_REASONS.has(reason) || reason === 'recipient_request' ||
    (channel === 'email' && (reason === 'hard_bounce' || reason === 'bounce'));
}

function hasActiveExactReason(hit: DncChannelCheckResult | undefined, reason: string): boolean {
  return hit?.suppressed === true && hit.scope === 'workspace' &&
    hit.exactWorkspaceReasons?.includes(reason) === true;
}

function isActiveEngineRow(row: EngineSuppressionItem): boolean {
  return row.active && row.revokedAt === null;
}

function isProvableListedReason(row: EngineSuppressionItem): boolean {
  return isKnownExactReason(row.type, row.reason) &&
    row.protectionClass === (LEGAL_REASONS.has(row.reason) ? 'LEGAL' : 'PREFERENCE');
}

async function fetchEngineSuppressions(
  engineHttp: EngineHttp,
  tenant: OutreachTenant,
): Promise<{
  readonly items: EngineSuppressionItem[];
  readonly byKey: Map<string, EngineSuppressionItem[]>;
  readonly truncated: boolean;
}> {
  const items: EngineSuppressionItem[] = [];
  const byKey = new Map<string, EngineSuppressionItem[]>();
  let truncated = false;

  for (const channelType of ENGINE_CHANNELS) {
    const res = await engineHttp.call(tenant, 'GET', '/outreach/dnc/workspace/suppressions', {
      query: {
        type: channelType,
        includeRevoked: 'true',
        limit: String(ENGINE_LIST_LIMIT),
      },
      timeoutMs: 15_000,
    });
    if (res.status >= 400) {
      throw new Error(`RECOVERY_ENGINE_SUPPRESSIONS_READ_FAILED (type=${channelType}, HTTP ${res.status})`);
    }
    const body = res.body as { data?: { suppressions?: unknown } } | null;
    const list = body?.data?.suppressions;
    if (!Array.isArray(list)) {
      throw new Error(`RECOVERY_ENGINE_SUPPRESSIONS_INVALID_PAYLOAD (type=${channelType})`);
    }
    if (list.length >= ENGINE_LIST_LIMIT) {
      truncated = true;
    }
    for (const raw of list) {
      if (!isObjectRecord(raw)) continue;
      if (
        typeof raw.id !== 'string' ||
        raw.type !== channelType ||
        typeof raw.value !== 'string' ||
        typeof raw.reason !== 'string' ||
        typeof raw.protectionClass !== 'string' ||
        typeof raw.active !== 'boolean'
      ) {
        throw new Error(`RECOVERY_ENGINE_SUPPRESSIONS_MALFORMED_ITEM (type=${channelType})`);
      }
      const canonical = canonicalizeSuppressionChannel(channelType, raw.value);
      if (!canonical) continue;
      const item: EngineSuppressionItem = {
        id: raw.id,
        type: channelType,
        value: raw.value,
        canonicalValue: canonical,
        reason: raw.reason,
        protectionClass: raw.protectionClass,
        actorId: typeof raw.actorId === 'string' ? raw.actorId : null,
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
        suppressedAt: typeof raw.suppressedAt === 'string' ? raw.suppressedAt : '',
        revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : null,
        revokedBy: typeof raw.revokedBy === 'string' ? raw.revokedBy : null,
        active: raw.active,
        revocable: raw.revocable === true,
      };
      items.push(item);
      const key = dncChannelKey(item.type, item.canonicalValue);
      const sameAddress = byKey.get(key) ?? [];
      sameAddress.push(item);
      byKey.set(key, sameAddress);
    }
  }
  return { items, byKey, truncated };
}

async function listWorkspacePendingQueue(
  tx: Prisma.TransactionClient,
): Promise<{
  readonly pendingCount: number;
  readonly rows: Array<{ id: string; crypto_workspace_id: string; recipient_secret: string }>;
  readonly truncated: boolean;
}> {
  const gate = await readGlobalSuppressionGate(tx);
  const rows = await tx.$queryRaw<
    Array<{ id: string; crypto_workspace_id: string; recipient_secret: string }>
  >`
    SELECT id, crypto_workspace_id, recipient_secret
    FROM public.app_list_workspace_pending_suppressions(${PENDING_INSPECT_LIMIT}::integer)
  `;
  const pendingCount = Number(gate.pending_count);
  return {
    pendingCount,
    rows,
    truncated: gate.pending_count > BigInt(rows.length),
  };
}

async function recordBackfilledConsent(
  deps: RecoverySuppressionDeps,
  tenant: OutreachTenant,
  contactRef: string,
  engineRow: EngineSuppressionItem,
): Promise<void> {
  const evidence = {
    recovery: true,
    engineSuppressionId: engineRow.id,
    engineReason: engineRow.reason,
    protectionClass: engineRow.protectionClass,
    engineSuppressedAt: engineRow.suppressedAt,
  } as Prisma.InputJsonValue;

  if (deps.consentService) {
    await deps.consentService.record(tenant, {
      contactRef,
      status: 'OPT_OUT',
      source: 'recovery:engine_legal',
      lawfulBasis: 'consent_withdrawal',
      evidence,
    });
    return;
  }

  await deps.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
    await lockOutreachContact(tx, tenant.workspaceId, contactRef);
    const latest = await tx.outreachConsent.findFirst({
      where: { workspaceId: tenant.workspaceId, contactRef, channel: 'email' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { status: true },
    });
    if (latest?.status === 'OPT_OUT') return;
    await tx.outreachConsent.create({
      data: {
        workspaceId: tenant.workspaceId,
        contactRef,
        channel: 'email',
        status: 'OPT_OUT',
        source: 'recovery:engine_legal',
        lawfulBasis: 'consent_withdrawal',
        evidence,
      },
    });
    await tx.auditLog.create({
      data: {
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.consent.recorded',
        target: contactRef,
        detail: {
          status: 'OPT_OUT',
          source: 'recovery:engine_legal',
          engineSuppressionId: engineRow.id,
        },
      },
    });
  });
}

/**
 * 受控恢复期单空间两侧精确禁联对账与补齐入口。
 *
 * 不会在任何日常 worker/cron/发信/入站路径自动调用；须由运维或隔离验收脚本显式触发。
 */
export async function recoverWorkspaceSuppressions(
  deps: RecoverySuppressionDeps,
  input: RecoverWorkspaceSuppressionsInput,
): Promise<WorkspaceSuppressionRecoveryReport> {
  const { tenant } = input;
  const mode: SuppressionRecoveryMode = input.mode ?? 'reconcile';
  const dryRun = input.dryRun !== false;
  const sendEnabledObserved =
    typeof deps.config.OUTREACH_SEND_ENABLED === 'boolean'
      ? deps.config.OUTREACH_SEND_ENABLED
      : null;

  if (!tenant || !UUID_RE.test(tenant.workspaceId) || !UUID_RE.test(tenant.userId)) {
    throw new Error('RECOVERY_INVALID_TENANT: workspaceId and userId must be valid UUIDs');
  }
  if (tenant.senderActor) {
    throw new Error('RECOVERY_FORBIDDEN_SENDER_ACTOR: controlled recovery must not run as outreach_send worker');
  }
  if (tenant.role !== 'admin') {
    throw new Error('RECOVERY_ADMIN_REQUIRED: workspace suppression reconciliation requires admin tenant role');
  }
  if (!dryRun && (!recoveryConfigured() || !isRecoveryHeld(tenant.workspaceId) ||
      !mayReplayWorkspace(tenant.workspaceId))) {
    throw new Error('RECOVERY_SCOPE_NOT_FROZEN');
  }
  if (input.requireSendDisabled === true && sendEnabledObserved === true) {
    throw new Error('RECOVERY_SEND_MUST_BE_DISABLED: OUTREACH_SEND_ENABLED must be false during controlled recovery');
  }

  const workspaceId = tenant.workspaceId.toLowerCase();
  const actor = await deps.prisma.withWorkspace(workspaceId, tx => tx.membership.findFirst({
    where: { workspaceId, userId: tenant.userId, role: 'admin', status: 'active',
      user: { status: 'active' }, workspace: { status: 'ACTIVE' } },
    select: { id: true },
  }));
  if (!actor) throw new Error('RECOVERY_ADMIN_NOT_ACTIVE');
  const normalizedTenant: OutreachTenant = {
    workspaceId,
    userId: tenant.userId.toLowerCase(),
    role: 'admin',
  };

  const actions: RecoverySuppressionActionItem[] = [];
  const readback: RecoveryReadbackItem[] = [];
  const localOnlyPreserved: RecoveryLocalOnlyItem[] = [];
  const enginePreserved: RecoveryEnginePreservedItem[] = [];
  const pendingReview: RecoveryPendingReviewItem[] = [];

  // ---------------------------------------------------------------------------
  // Phase 1: 只读采集本空间 SaaS 侧全部禁联依据与精确地址绑定
  // ---------------------------------------------------------------------------
  const saasSnapshot = await deps.prisma.withWorkspace(workspaceId, async (tx) => {
    const workspace = await tx.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true, status: true, statusNote: true },
    });
    if (!workspace || workspace.status !== 'ACTIVE' || workspace.statusNote === 'PURGED') {
      throw new Error(`RECOVERY_WORKSPACE_INACTIVE: workspace=${workspaceId} status=${workspace?.status ?? 'MISSING'}`);
    }
    const wsClassRow = await tx.followupWorkspaceClass.findUnique({
      where: { workspaceId },
      select: { dataClass: true, version: true },
    });
    const workspaceClass = wsClassRow?.dataClass ?? 'unclassified';
    const isLocalOnlyWorkspace = workspaceClass === 'test' || workspaceClass === 'demo';

    const pendingBefore = await listWorkspacePendingQueue(tx);

    // 1.1 读取全部已使用退订 token + 未用 token（后者仅用于建立 contactRef<->email 绑定）
    const usedTokens: Array<{
      id: string;
      contactRef: string;
      recipientEmail: string | null;
      localOnly: boolean;
      usedAt: Date;
      createdAt: Date;
    }> = [];
    const emailsByContactRef = new Map<string, Set<string>>();
    const contactRefsByEmail = new Map<string, Set<string>>();

    for (let cursor: string | undefined; ; ) {
      const page = await tx.outreachUnsubscribeToken.findMany({
        where: { workspaceId, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: {
          id: true,
          contactRef: true,
          recipientEmail: true,
          localOnly: true,
          usedAt: true,
          createdAt: true,
        },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
      });
      for (const row of page) {
        if (row.usedAt) {
          usedTokens.push({ ...row, usedAt: row.usedAt });
        }
        const dec = tryDecryptField(
          deps.crypto,
          workspaceId,
          row.recipientEmail,
          OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL,
        );
        if (dec.ok && dec.value) {
          const canonical = canonicalizeSuppressionChannel('email', dec.value);
          if (canonical) addBinding(emailsByContactRef, contactRefsByEmail, row.contactRef, canonical);
        }
      }
      if (page.length < PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }

    // 遗留 11-1 token 若 recipientEmail 为空，仅允许按精确外键 unsubscribeTokenId 回查原 outreach_send。
    const nullEmailUsedTokenIds = usedTokens
      .filter((t) => !t.recipientEmail)
      .map((t) => t.id);
    const sendEmailByTokenId = new Map<string, string | null>();
    for (let i = 0; i < nullEmailUsedTokenIds.length; i += PAGE_SIZE) {
      const slice = nullEmailUsedTokenIds.slice(i, i + PAGE_SIZE);
      const sends = await tx.outreachSend.findMany({
        where: { workspaceId, unsubscribeTokenId: { in: slice } },
        select: { unsubscribeTokenId: true, recipientEmail: true },
      });
      for (const s of sends) {
        if (!s.unsubscribeTokenId) continue;
        const dec = tryDecryptField(
          deps.crypto,
          workspaceId,
          s.recipientEmail,
          OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL,
        );
        sendEmailByTokenId.set(s.unsubscribeTokenId, dec.ok ? dec.value : null);
      }
    }

    // 1.2 从既有草稿与发送台账补全本空间 contactRef <-> canonicalEmail 精确绑定（只读）
    const draftContactRefById = new Map<string, string>();
    for (let cursor: string | undefined; ; ) {
      const page = await tx.outreachDraft.findMany({
        where: { workspaceId, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: { id: true, contactRef: true, recipientEmail: true },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
      });
      for (const row of page) {
        draftContactRefById.set(row.id, row.contactRef);
        const dec = tryDecryptField(
          deps.crypto,
          workspaceId,
          row.recipientEmail,
          OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL,
        );
        if (dec.ok && dec.value) {
          const canonical = canonicalizeSuppressionChannel('email', dec.value);
          if (canonical) addBinding(emailsByContactRef, contactRefsByEmail, row.contactRef, canonical);
        }
      }
      if (page.length < PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }

    const sendEmailById = new Map<string, { ok: boolean; value: string | null }>();
    for (let cursor: string | undefined; ; ) {
      const page = await tx.outreachSend.findMany({
        where: { workspaceId, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: { id: true, draftId: true, recipientEmail: true },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
      });
      for (const row of page) {
        const dec = tryDecryptField(
          deps.crypto,
          workspaceId,
          row.recipientEmail,
          OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL,
        );
        sendEmailById.set(row.id, dec.ok ? { ok: true, value: dec.value } : { ok: false, value: null });
        const contactRef = draftContactRefById.get(row.draftId);
        if (contactRef && dec.ok && dec.value) {
          const canonical = canonicalizeSuppressionChannel('email', dec.value);
          if (canonical) addBinding(emailsByContactRef, contactRefsByEmail, contactRef, canonical);
        }
      }
      if (page.length < PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }

    // 1.3 读取全部合规回信（UNSUBSCRIBE / COMPLAINT）与硬退信回信（用于 origin 解析）
    const complianceReplies: Array<{
      id: string;
      contactRef: string;
      recipientEmail: string | null;
      kind: 'UNSUBSCRIBE' | 'COMPLAINT';
      receivedAt: Date;
      createdAt: Date;
    }> = [];
    const replyEmailById = new Map<string, { ok: boolean; value: string | null }>();
    for (let cursor: string | undefined; ; ) {
      const page = await tx.outreachReply.findMany({
        where: { workspaceId, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: {
          id: true,
          contactRef: true,
          recipientEmail: true,
          kind: true,
          receivedAt: true,
          createdAt: true,
        },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
      });
      for (const row of page) {
        const dec = tryDecryptField(
          deps.crypto,
          workspaceId,
          row.recipientEmail,
          OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL,
        );
        replyEmailById.set(row.id, dec.ok ? { ok: true, value: dec.value } : { ok: false, value: null });
        if (dec.ok && dec.value) {
          const canonical = canonicalizeSuppressionChannel('email', dec.value);
          if (canonical) addBinding(emailsByContactRef, contactRefsByEmail, row.contactRef, canonical);
        }
        if (row.kind === 'UNSUBSCRIBE' || row.kind === 'COMPLAINT') {
          complianceReplies.push({
            id: row.id,
            contactRef: row.contactRef,
            recipientEmail: row.recipientEmail,
            kind: row.kind,
            receivedAt: row.receivedAt,
            createdAt: row.createdAt,
          });
        }
      }
      if (page.length < PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }

    // 读取合规回信来源证明：followup_source_stamp (actor_kind='imap' vs 'member') + audit_log (service)
    const replyStampById = new Map<
      string,
      { actorKind: string; workspaceClass: string; sourceCategory: string | null }
    >();
    const serviceAuditedReplyIds = new Set<string>();
    const complianceReplyIds = complianceReplies.map((r) => r.id);
    for (let i = 0; i < complianceReplyIds.length; i += PAGE_SIZE) {
      const slice = complianceReplyIds.slice(i, i + PAGE_SIZE);
      const [stamps, audits] = await Promise.all([
        tx.followupSourceStamp.findMany({
          where: {
            workspaceId,
            originKind: 'reply',
            originId: { in: slice },
            originRevision: 1,
          },
          select: { originId: true, actorKind: true, workspaceClass: true, sourceCategory: true },
        }),
        tx.auditLog.findMany({
          where: {
            workspaceId,
            realm: 'service',
            action: 'outreach.reply.recorded',
            target: { in: slice },
          },
          select: { target: true },
        }),
      ]);
      for (const s of stamps) {
        replyStampById.set(s.originId, {
          actorKind: s.actorKind,
          workspaceClass: s.workspaceClass,
          sourceCategory: s.sourceCategory,
        });
      }
      for (const a of audits) {
        if (a.target) serviceAuditedReplyIds.add(a.target);
      }
    }

    // 1.4 读取纯入站显式退订审计轨迹（不依赖已删除的队列行，复用既有 90 天加密载荷/线索元数据）
    const pureInboundAudits: Array<{
      id: string;
      realm: string;
      target: string | null;
      detail: Prisma.JsonValue;
      at: Date;
    }> = [];
    for (let cursor: string | undefined; ; ) {
      const page = await tx.auditLog.findMany({
        where: {
          workspaceId,
          action: 'outreach.inbound_thread.suppressed',
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: { id: true, realm: true, target: true, detail: true, at: true },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
      });
      pureInboundAudits.push(...page);
      if (page.length < PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }

    const pureInboundMsgIds = [
      ...new Set(
        pureInboundAudits
          .map((a) => (isObjectRecord(a.detail) && typeof a.detail.messageId === 'string' ? a.detail.messageId : null))
          .filter((v): v is string => Boolean(v && UUID_RE.test(v))),
      ),
    ];
    const pureInboundThreadIds = [
      ...new Set(
        pureInboundAudits
          .map((a) => (a.target && UUID_RE.test(a.target) ? a.target : null))
          .filter((v): v is string => Boolean(v)),
      ),
    ];
    const pureInboundMsgById = new Map<
      string,
      { id: string; encryptedPendingContent: string | null; erasedAt: Date | null }
    >();
    for (let i = 0; i < pureInboundMsgIds.length; i += PAGE_SIZE) {
      const rows = await tx.followupMessage.findMany({
        where: { workspaceId, id: { in: pureInboundMsgIds.slice(i, i + PAGE_SIZE) } },
        select: { id: true, encryptedPendingContent: true, erasedAt: true },
      });
      for (const r of rows) pureInboundMsgById.set(r.id, r);
    }
    const pureInboundAttrByThreadId = new Map<
      string,
      { threadId: string; isSharedSender: boolean; encryptedMeta: string | null }
    >();
    for (let i = 0; i < pureInboundThreadIds.length; i += PAGE_SIZE) {
      const rows = await tx.followupThreadAttribution.findMany({
        where: { workspaceId, threadId: { in: pureInboundThreadIds.slice(i, i + PAGE_SIZE) } },
        select: { threadId: true, isSharedSender: true, encryptedMeta: true },
      });
      for (const r of rows) pureInboundAttrByThreadId.set(r.threadId, r);
    }

    // 1.5 读取全部 outreach_recipient_review
    const recipientReviews: Array<{
      id: string;
      status: string;
      kind: string;
      recipientEmail: string;
      contactRef: string;
      companyKey: string | null;
      domainKey: string | null;
      companyReleasedAt: Date | null;
      signals: Prisma.JsonValue;
      decisionSync: string | null;
      decidedAt: Date | null;
      receivedAt: Date;
      createdAt: Date;
    }> = [];
    for (let cursor: string | undefined; ; ) {
      const page = await tx.outreachRecipientReview.findMany({
        where: { workspaceId, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: {
          id: true,
          status: true,
          kind: true,
          recipientEmail: true,
          contactRef: true,
          companyKey: true,
          domainKey: true,
          companyReleasedAt: true,
          signals: true,
          decisionSync: true,
          decidedAt: true,
          receivedAt: true,
          createdAt: true,
        },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
      });
      for (const row of page) {
        recipientReviews.push(row);
        const dec = tryDecryptField(
          deps.crypto,
          workspaceId,
          row.recipientEmail,
          OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_EMAIL,
        );
        if (dec.ok && dec.value) {
          const canonical = canonicalizeSuppressionChannel('email', dec.value);
          if (canonical) addBinding(emailsByContactRef, contactRefsByEmail, row.contactRef, canonical);
        }
      }
      if (page.length < PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }

    // 1.6 读取全部硬退信回写记录（覆盖 DONE、PENDING、FAILED）
    const hardBounceRows: Array<{
      id: string;
      originKind: string | null;
      originId: string | null;
      contactPointId: string;
      event: string;
      messageId: string;
      smtpCode: string | null;
      receivedAt: Date;
      status: string;
      lastError: string | null;
      isLiveSource: boolean;
    }> = [];
    for (let cursor: string | undefined; ; ) {
      const page = await tx.outreachBounceWriteback.findMany({
        where: { workspaceId, event: 'hard_bounce', ...(cursor ? { id: { gt: cursor } } : {}) },
        select: {
          id: true,
          originKind: true,
          originId: true,
          contactPointId: true,
          event: true,
          messageId: true,
          smtpCode: true,
          receivedAt: true,
          status: true,
          lastError: true,
        },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
      });
      for (const row of page) {
        let isLiveSource = false;
        if (
          (row.status === 'DONE' || row.status === 'PENDING') &&
          row.originId &&
          (row.originKind === 'send' || row.originKind === 'reply')
        ) {
          isLiveSource = await isCurrentLiveFollowupSource(tx, workspaceId, {
            kind: row.originKind,
            id: row.originId,
          });
        }
        hardBounceRows.push({ ...row, isLiveSource });
      }
      if (page.length < PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }

    // 1.7 读取全部同意记录（取各 contactRef + channel 最新值，同时保留全部 OPT_OUT 历史供交叉核对）
    const allConsents: Array<{
      id: string;
      contactRef: string;
      channel: string;
      status: string;
      source: string;
      lawfulBasis: string;
      evidence: Prisma.JsonValue;
      createdAt: Date;
    }> = [];
    for (let cursor: string | undefined; ; ) {
      const page = await tx.outreachConsent.findMany({
        where: { workspaceId, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: {
          id: true,
          contactRef: true,
          channel: true,
          status: true,
          source: true,
          lawfulBasis: true,
          evidence: true,
          createdAt: true,
        },
        orderBy: { id: 'asc' },
        take: PAGE_SIZE,
      });
      allConsents.push(...page);
      if (page.length < PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }

    // 1.8 读取电话渠道 OPT_OUT 对应的拨号依据（仅用于核对，绝不提升为 LEGAL）
    const phoneBasisIds = [
      ...new Set(
        allConsents
          .filter((c) => c.channel === 'phone' && c.status === 'OPT_OUT')
          .map((c) => (isObjectRecord(c.evidence) && typeof c.evidence.basisId === 'string' ? c.evidence.basisId : null))
          .filter((v): v is string => Boolean(v && UUID_RE.test(v))),
      ),
    ];
    const phoneBasisById = new Map<string, string>();
    for (let i = 0; i < phoneBasisIds.length; i += PAGE_SIZE) {
      const rows = await tx.outreachCallBasis.findMany({
        where: { workspaceId, id: { in: phoneBasisIds.slice(i, i + PAGE_SIZE) } },
        select: { id: true, phoneE164: true },
      });
      for (const r of rows) phoneBasisById.set(r.id, r.phoneE164);
    }

    return {
      workspaceClass,
      isLocalOnlyWorkspace,
      pendingBefore,
      usedTokens,
      sendEmailByTokenId,
      sendEmailById,
      complianceReplies,
      replyEmailById,
      replyStampById,
      serviceAuditedReplyIds,
      pureInboundAudits,
      pureInboundMsgById,
      pureInboundAttrByThreadId,
      recipientReviews,
      hardBounceRows,
      allConsents,
      phoneBasisById,
      emailsByContactRef,
      contactRefsByEmail,
    };
  });

  if (saasSnapshot.pendingBefore.truncated) {
    pendingReview.push({
      code: 'PENDING_QUEUE_TRUNCATED',
      sourceKind: 'pending_queue',
      sourceId: workspaceId,
      detail: `工作空间待同步队列超过单次检查上限（count=${saasSnapshot.pendingBefore.pendingCount}），需分批清查。`,
    });
  }

  // 计算每个 (contactRef, channel) 的最新同意状态以及全部 OPT_OUT 记录
  const sortedConsentsDesc = [...saasSnapshot.allConsents].sort((a, b) => {
    const dt = b.createdAt.getTime() - a.createdAt.getTime();
    return dt !== 0 ? dt : b.id.localeCompare(a.id);
  });
  const latestConsentByContactChannel = new Map<string, (typeof sortedConsentsDesc)[number]>();
  const historicalEmailOptOutContacts = new Set<string>();
  for (const row of sortedConsentsDesc) {
    const key = `${row.contactRef.toLowerCase()}\n${row.channel}`;
    if (!latestConsentByContactChannel.has(key)) {
      latestConsentByContactChannel.set(key, row);
    }
    if (row.channel === 'email' && row.status === 'OPT_OUT') {
      historicalEmailOptOutContacts.add(row.contactRef.toLowerCase());
    }
  }
  for (const contactRef of historicalEmailOptOutContacts) {
    const latest = latestConsentByContactChannel.get(`${contactRef}\nemail`);
    if (latest && latest.status !== 'OPT_OUT') {
      pendingReview.push({
        code: 'HISTORICAL_OPT_OUT_OVERRIDDEN',
        sourceKind: 'outreach_consent',
        sourceId: latest.id,
        channel: 'email',
        contactRef,
        detail: `联系人曾有 OPT_OUT 但最新状态为 ${latest.status}，需人工核实是否存在误覆写。`,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 1B: 归类 SaaS 侧全部候选（严守原原因与单地址范围）
  // ---------------------------------------------------------------------------
  const saasLegalCandidates: SaasLegalCandidate[] = [];
  const saasManualCandidates: SaasManualCandidate[] = [];
  const saasHardBounceCandidates: SaasHardBounceCandidate[] = [];
  const saasPhoneOptOuts: SaasPhoneOptOutCandidate[] = [];

  const accountedUsedTokenIds = new Set<string>();
  const accountedComplianceReplyIds = new Set<string>();
  const accountedReviewIds = new Set<string>();
  const accountedBounceOriginKeys = new Set<string>();
  const reviewsNeedingPersonalSuppressedCheck: Array<{
    id: string;
    status: string;
    email: string | null;
    contactRef: string;
  }> = [];

  // (1) 已使用退订 token
  for (const token of saasSnapshot.usedTokens) {
    accountedUsedTokenIds.add(token.id);
    const localOptOut =
      latestConsentByContactChannel.get(`${token.contactRef.toLowerCase()}\nemail`)?.status === 'OPT_OUT';
    if (!localOptOut) {
      pendingReview.push({
        code: 'USED_UNSUBSCRIBE_TOKEN_WITHOUT_LOCAL_OPT_OUT',
        sourceKind: 'unsubscribe_token',
        sourceId: token.id,
        channel: 'email',
        contactRef: token.contactRef,
        localProtected: false,
        detail: '退订 token 已使用，但 SaaS 本地 outreach_consent 未处于 OPT_OUT，需人工核对。',
      });
    }
    if (token.localOnly || saasSnapshot.isLocalOnlyWorkspace) {
      localOnlyPreserved.push({
        code: 'LOCAL_ONLY_TOKEN_PRESERVED',
        sourceId: token.id,
        contactRef: token.contactRef,
        detail: '本地/测试空间退订 token，仅保持本空间本地拦截，不同步至引擎。',
      });
      continue;
    }
    const dec = tryDecryptField(
      deps.crypto,
      workspaceId,
      token.recipientEmail,
      OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL,
    );
    if (!dec.ok) {
      pendingReview.push({
        code: 'TOKEN_EMAIL_DECRYPT_FAILED',
        sourceKind: 'unsubscribe_token',
        sourceId: token.id,
        channel: 'email',
        contactRef: token.contactRef,
        localProtected: localOptOut,
        detail: '已用退订 token 的收件邮箱密文解密失败，无法重推引擎，保持待核。',
      });
      continue;
    }
    const rawEmail = dec.value ?? saasSnapshot.sendEmailByTokenId.get(token.id) ?? null;
    const canonical = rawEmail ? canonicalizeSuppressionChannel('email', rawEmail) : null;
    if (!canonical) {
      pendingReview.push({
        code: 'TOKEN_EMAIL_UNRESOLVABLE',
        sourceKind: 'unsubscribe_token',
        sourceId: token.id,
        channel: 'email',
        contactRef: token.contactRef,
        localProtected: localOptOut,
        detail: '已用退订 token 缺少可规范化的收件邮箱（如遗留 11-1 无邮箱 token），保持本地 OPT_OUT 并转待核。',
      });
      continue;
    }
    saasLegalCandidates.push({
      email: canonical,
      reason: 'unsubscribe_link',
      actorId: 'gain-saas:unsubscribe',
      occurredAt: token.usedAt,
      sourceKind: 'unsubscribe_token',
      sourceId: token.id,
      contactRef: token.contactRef,
    });
  }

  // (2) 合规回信（UNSUBSCRIBE / COMPLAINT），严格区分服务自动 IMAP 与用户手工录入
  for (const reply of saasSnapshot.complianceReplies) {
    accountedComplianceReplyIds.add(reply.id);
    const stamp = saasSnapshot.replyStampById.get(reply.id);
    const isServiceAudited = saasSnapshot.serviceAuditedReplyIds.has(reply.id);
    if (
      saasSnapshot.isLocalOnlyWorkspace ||
      stamp?.workspaceClass === 'test' ||
      stamp?.workspaceClass === 'demo'
    ) {
      localOnlyPreserved.push({
        code: 'LOCAL_ONLY_WORKSPACE_REPLY',
        sourceId: reply.id,
        contactRef: reply.contactRef,
        detail: '测试/演示空间退订或投诉回信，仅保持本地拦截，不同步至引擎。',
      });
      continue;
    }
    const dec = saasSnapshot.replyEmailById.get(reply.id);
    if (!dec?.ok) {
      pendingReview.push({
        code: 'REPLY_EMAIL_DECRYPT_FAILED',
        sourceKind: 'outreach_reply',
        sourceId: reply.id,
        channel: 'email',
        contactRef: reply.contactRef,
        detail: '退订/投诉回信的收件邮箱解密失败，无法补同步引擎，保持待核。',
      });
      continue;
    }
    const canonical = dec.value ? canonicalizeSuppressionChannel('email', dec.value) : null;
    if (!canonical) {
      pendingReview.push({
        code: 'REPLY_EMAIL_UNRESOLVABLE',
        sourceKind: 'outreach_reply',
        sourceId: reply.id,
        channel: 'email',
        contactRef: reply.contactRef,
        detail: '退订/投诉回信缺少可规范化的收件邮箱，无法补同步引擎，保持待核。',
      });
      continue;
    }
    if (stamp?.actorKind === 'imap' || isServiceAudited) {
      const reason: WorkspaceServiceSuppressionReason =
        reply.kind === 'COMPLAINT' ? 'complaint' : 'unsubscribe';
      saasLegalCandidates.push({
        email: canonical,
        reason,
        actorId: reason === 'complaint' ? 'gain-saas:complaint' : 'gain-saas:unsubscribe',
        occurredAt: reply.receivedAt,
        sourceKind: 'reply_service',
        sourceId: reply.id,
        contactRef: reply.contactRef,
      });
    } else if (stamp?.actorKind === 'member') {
      saasManualCandidates.push({
        email: canonical,
        occurredAt: reply.createdAt,
        sourceKind: 'reply_manual',
        sourceId: reply.id,
        contactRef: reply.contactRef,
      });
    } else {
      pendingReview.push({
        code: 'REPLY_PROVENANCE_UNPROVABLE',
        sourceKind: 'outreach_reply',
        sourceId: reply.id,
        channel: 'email',
        maskedValue: maskChannelValue('email', canonical),
        valueHash: sha256Hex(canonical),
        contactRef: reply.contactRef,
        detail: '无法证明该退订/投诉回信来自自动 IMAP 还是人工录入，禁止提升为 LEGAL，转待核。',
      });
    }
  }

  // (3) 纯入站显式退订（仅在可由既有 90 天加密载荷或非共享线索元数据解出单发件地址时重放）
  for (const auditRow of saasSnapshot.pureInboundAudits) {
    if (saasSnapshot.isLocalOnlyWorkspace) continue;
    const detail = isObjectRecord(auditRow.detail) ? auditRow.detail : null;
    const messageId = typeof detail?.messageId === 'string' ? detail.messageId : null;
    const threadId = auditRow.target && UUID_RE.test(auditRow.target) ? auditRow.target : null;

    let resolvedEmail: string | null = null;
    if (messageId) {
      const msg = saasSnapshot.pureInboundMsgById.get(messageId);
      if (msg && !msg.erasedAt && msg.encryptedPendingContent) {
        const parsed = tryDecryptJsonSecret(
          deps.crypto,
          workspaceId,
          msg.encryptedPendingContent,
          PENDING_CONTENT_PURPOSE,
        );
        if (
          parsed &&
          parsed.workspaceSuppressed === true &&
          parsed.kind === 'UNSUBSCRIBE' &&
          Array.isArray(parsed.from) &&
          parsed.from.length === 1 &&
          typeof parsed.from[0] === 'string'
        ) {
          resolvedEmail = canonicalizeSuppressionChannel('email', parsed.from[0]);
        }
      }
    }
    if (!resolvedEmail && threadId) {
      const attr = saasSnapshot.pureInboundAttrByThreadId.get(threadId);
      if (attr && !attr.isSharedSender && attr.encryptedMeta) {
        const meta = tryDecryptJsonSecret(
          deps.crypto,
          workspaceId,
          attr.encryptedMeta,
          THREAD_META_PURPOSE,
        );
        if (meta && typeof meta.senderEmail === 'string') {
          resolvedEmail = canonicalizeSuppressionChannel('email', meta.senderEmail);
        }
      }
    }

    if (!resolvedEmail) {
      pendingReview.push({
        code: 'PURE_INBOUND_UNSUB_EMAIL_EXPIRED_OR_UNRESOLVABLE',
        sourceKind: 'pure_inbound_unsubscribe',
        sourceId: auditRow.id,
        channel: 'email',
        detail: '审计记录存在纯入站显式退订，但原加密载荷已过保留期/擦除或无法解密，无法自动重推引擎，保持待核。',
      });
      continue;
    }

    if (auditRow.realm === 'service') {
      saasLegalCandidates.push({
        email: resolvedEmail,
        reason: 'unsubscribe',
        actorId: 'gain-saas:unsubscribe',
        occurredAt: auditRow.at,
        sourceKind: 'pure_inbound_service',
        sourceId: auditRow.id,
        contactRef: null,
      });
    } else if (auditRow.realm === 'tenant') {
      saasManualCandidates.push({
        email: resolvedEmail,
        occurredAt: auditRow.at,
        sourceKind: 'pure_inbound_manual',
        sourceId: auditRow.id,
        contactRef: null,
      });
    }
  }

  // (4) outreach_recipient_review（严禁升级 companyKey/domainKey 或 personal.refused / PENDING）
  for (const rev of saasSnapshot.recipientReviews) {
    accountedReviewIds.add(rev.id);
    const dec = tryDecryptField(
      deps.crypto,
      workspaceId,
      rev.recipientEmail,
      OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_EMAIL,
    );
    const canonical = dec.ok && dec.value ? canonicalizeSuppressionChannel('email', dec.value) : null;
    const hasActiveCompanyScope = Boolean((rev.companyKey || rev.domainKey) && !rev.companyReleasedAt);

    if (rev.status === 'PENDING') {
      pendingReview.push({
        code: 'LOCAL_RECIPIENT_REVIEW_PENDING',
        sourceKind: 'outreach_recipient_review',
        sourceId: rev.id,
        channel: 'email',
        maskedValue: maskChannelValue('email', canonical),
        valueHash: canonical ? sha256Hex(canonical) : null,
        contactRef: rev.contactRef,
        localProtected: true,
        detail: 'SaaS 侧存在尚未裁决的疑似拒联待核记录，继续在本地阻断发信，禁止自动升级推送引擎。',
      });
      continue;
    }

    if (rev.status === 'CONFIRMED') {
      if (hasActiveCompanyScope) {
        localOnlyPreserved.push({
          code: 'RECIPIENT_REVIEW_COMPANY_SCOPE_LOCAL_ONLY',
          sourceId: rev.id,
          contactRef: rev.contactRef,
          maskedValue: maskChannelValue('email', canonical),
          valueHash: canonical ? sha256Hex(canonical) : null,
          detail: '已确认拒联包含本空间公司范围限制，严格保持 SaaS 本地生效，禁止升级为引擎域/公司禁联。',
        });
      }
      if (rev.decisionSync === 'queued') {
        if (saasSnapshot.isLocalOnlyWorkspace) {
          localOnlyPreserved.push({
            code: 'RECIPIENT_REVIEW_LOCAL_ONLY',
            sourceId: rev.id,
            contactRef: rev.contactRef,
            detail: '测试/演示空间已确认待核记录，仅保持本地拦截。',
          });
          continue;
        }
        if (!canonical) {
          pendingReview.push({
            code: 'RECIPIENT_REVIEW_EMAIL_UNRESOLVABLE',
            sourceKind: 'outreach_recipient_review',
            sourceId: rev.id,
            channel: 'email',
            contactRef: rev.contactRef,
            localProtected: true,
            detail: '已确认待核（decisionSync=queued）的收件邮箱无法解密或规范化，无法补同步引擎，保持待核。',
          });
          continue;
        }
        const reason: WorkspaceServiceSuppressionReason =
          rev.kind === 'REPORT' ? 'complaint' : 'unsubscribe';
        saasLegalCandidates.push({
          email: canonical,
          reason,
          actorId: 'gain-saas:recipient-review',
          occurredAt: rev.decidedAt ?? rev.receivedAt,
          sourceKind: 'recipient_review_confirmed',
          sourceId: rev.id,
          contactRef: rev.contactRef,
        });
      } else {
        localOnlyPreserved.push({
          code: 'RECIPIENT_REVIEW_LOCAL_ONLY',
          sourceId: rev.id,
          contactRef: rev.contactRef,
          maskedValue: maskChannelValue('email', canonical),
          valueHash: canonical ? sha256Hex(canonical) : null,
          detail: `已确认待核记录 decisionSync=${rev.decisionSync ?? 'null'}（如 personal.refused 本地停发），保留在 SaaS 本地，不提升同步至引擎。`,
        });
        if (hasSignalId(rev.signals, 'personal.suppressed')) {
          reviewsNeedingPersonalSuppressedCheck.push({
            id: rev.id,
            status: rev.status,
            email: canonical,
            contactRef: rev.contactRef,
          });
        }
      }
      continue;
    }

    if (rev.status === 'DISMISSED' && hasSignalId(rev.signals, 'personal.suppressed')) {
      reviewsNeedingPersonalSuppressedCheck.push({
        id: rev.id,
        status: rev.status,
        email: canonical,
        contactRef: rev.contactRef,
      });
    }
  }

  // (5) 硬退信回写队列（覆盖已 DONE 与 PENDING）
  for (const row of saasSnapshot.hardBounceRows) {
    if (row.originKind && row.originId) {
      accountedBounceOriginKeys.add(`${row.originKind}:${row.originId}`);
    }
    if (row.status === 'FAILED') {
      if (
        row.lastError === 'FOLLOWUP_SOURCE_EXCLUDED' ||
        row.lastError === 'BOUNCE_CONTACT_POINT_REQUIRED'
      ) {
        localOnlyPreserved.push({
          code: 'BOUNCE_EXCLUDED_FAILED_ROW',
          sourceId: row.id,
          detail: `退信回写按既有规则排除（lastError=${row.lastError}），保持本地拦截。`,
        });
      } else {
        pendingReview.push({
          code: 'BOUNCE_WRITEBACK_PREVIOUSLY_FAILED',
          sourceKind: 'outreach_bounce_writeback',
          sourceId: row.id,
          channel: 'email',
          contactPointId: row.contactPointId,
          detail: `硬退信回写此前终结失败（lastError=${row.lastError ?? 'UNKNOWN'}），需人工复核。`,
        });
      }
      continue;
    }

    if (row.status !== 'DONE' && row.status !== 'PENDING') continue;

    if (!row.originId || (row.originKind !== 'send' && row.originKind !== 'reply')) {
      pendingReview.push({
        code: 'BOUNCE_ORIGIN_UNPROVABLE',
        sourceKind: 'outreach_bounce_writeback',
        sourceId: row.id,
        channel: 'email',
        contactPointId: row.contactPointId,
        detail: '硬退信回写缺少 originKind/originId，无法核实是否为当前 live 真实来源或解析原邮箱，保持待核。',
      });
      continue;
    }

    if (!row.isLiveSource) {
      localOnlyPreserved.push({
        code: 'BOUNCE_NON_LIVE_SOURCE',
        sourceId: row.id,
        detail: '硬退信回写来源非当前 live 业务来源，跳过远端回写，仅保持本地拦截。',
      });
      continue;
    }

    const emailLookup =
      row.originKind === 'send'
        ? saasSnapshot.sendEmailById.get(row.originId)
        : saasSnapshot.replyEmailById.get(row.originId);
    const canonical =
      emailLookup?.ok && emailLookup.value
        ? canonicalizeSuppressionChannel('email', emailLookup.value)
        : null;

    saasHardBounceCandidates.push({
      id: row.id,
      status: row.status,
      contactPointId: row.contactPointId,
      messageId: row.messageId,
      smtpCode: row.smtpCode,
      receivedAt: row.receivedAt,
      originKind: row.originKind,
      originId: row.originId,
      email: canonical,
      expectsGlobalHardBounce: isGlobalHardBounceSmtpCode(row.smtpCode),
    });
  }

  // (6) 交叉核对全部有效 OPT_OUT 同意记录，防止孤立或未归类 OPT_OUT 漏检
  const recoveryConsentRowsToCrossCheck: Array<{
    consentId: string;
    contactRef: string;
    engineSuppressionId: string | null;
  }> = [];
  const seenBounceConsentIds = new Set<string>();
  const seenPhoneBasisKeys = new Set<string>();

  for (const row of latestConsentByContactChannel.values()) {
    if (row.status !== 'OPT_OUT') continue;
    const ev = isObjectRecord(row.evidence) ? row.evidence : null;

    if (row.channel === 'email') {
      if (row.source === 'unsubscribe' || row.source === 'unsubscribe:reinitiated') {
        const tokenId = typeof ev?.tokenId === 'string' ? ev.tokenId : null;
        if (!tokenId || !accountedUsedTokenIds.has(tokenId)) {
          pendingReview.push({
            code: 'OPT_OUT_UNSUBSCRIBE_TOKEN_MISSING',
            sourceKind: 'outreach_consent',
            sourceId: row.id,
            channel: 'email',
            contactRef: row.contactRef,
            localProtected: true,
            detail: '存在退订来源的 OPT_OUT 同意记录，但关联的已用退订 token 缺失，无法证明原邮箱，保持待核。',
          });
        }
        continue;
      }
      if (row.source === 'reply:unsubscribe' || row.source === 'reply:complaint') {
        const replyId = typeof ev?.replyId === 'string' ? ev.replyId : null;
        if (!replyId || !accountedComplianceReplyIds.has(replyId)) {
          pendingReview.push({
            code: 'OPT_OUT_REPLY_MISSING',
            sourceKind: 'outreach_consent',
            sourceId: row.id,
            channel: 'email',
            contactRef: row.contactRef,
            localProtected: true,
            detail: '存在回信退订/投诉 OPT_OUT 记录，但关联的 outreach_reply 缺失，无法自动重推，保持待核。',
          });
        }
        continue;
      }
      if (row.source === 'recipient_review:confirm') {
        const reviewId = typeof ev?.reviewId === 'string' ? ev.reviewId : null;
        if (!reviewId || !accountedReviewIds.has(reviewId)) {
          pendingReview.push({
            code: 'OPT_OUT_REVIEW_MISSING',
            sourceKind: 'outreach_consent',
            sourceId: row.id,
            channel: 'email',
            contactRef: row.contactRef,
            localProtected: true,
            detail: '存在待核确认 OPT_OUT 记录，但关联的 outreach_recipient_review 缺失，保持待核。',
          });
        }
        continue;
      }
      if (row.source === 'recovery:engine_legal') {
        recoveryConsentRowsToCrossCheck.push({
          consentId: row.id,
          contactRef: row.contactRef,
          engineSuppressionId: typeof ev?.engineSuppressionId === 'string' ? ev.engineSuppressionId : null,
        });
        continue;
      }
      if (row.source === 'smtp:hard_bounce' || row.source === 'reply:bounce') {
        // 统一交由下方全量硬退信同意扫描处理（同一 contactRef 可能存在多条精确地址硬退信锁）
        continue;
      }
      // 其余来源（如手工调用 OutreachConsentService.record）原本不同步引擎，绝不提升为 LEGAL
      pendingReview.push({
        code: 'SAAS_CONSENT_OPT_OUT_NO_ENGINE_SYNC_SOURCE',
        sourceKind: 'outreach_consent',
        sourceId: row.id,
        channel: 'email',
        contactRef: row.contactRef,
        localProtected: true,
        detail: `存在 SaaS 本地 OPT_OUT（source=${row.source}），无对应引擎同步来源证明，禁止提升为 LEGAL，保留本地拦截并转待核。`,
      });
    }
  }

  // 全量扫描硬退信精确地址锁（email_bounce 或 email 渠道下的 smtp:hard_bounce / reply:bounce）以及电话渠道 OPT_OUT
  for (const row of sortedConsentsDesc) {
    if (row.status !== 'OPT_OUT') continue;
    const ev = isObjectRecord(row.evidence) ? row.evidence : null;

    if (
      row.channel === 'email_bounce' ||
      (row.channel === 'email' && (row.source === 'smtp:hard_bounce' || row.source === 'reply:bounce'))
    ) {
      if (seenBounceConsentIds.has(row.id)) continue;
      seenBounceConsentIds.add(row.id);
      const originKey =
        row.source === 'smtp:hard_bounce' && typeof ev?.sendId === 'string'
          ? `send:${ev.sendId}`
          : row.source === 'reply:bounce' && typeof ev?.replyId === 'string'
            ? `reply:${ev.replyId}`
            : null;
      if (originKey && accountedBounceOriginKeys.has(originKey)) continue;
      if (typeof ev?.bounceAddressKey === 'string' && ev.bounceAddressKey.length > 0) {
        localOnlyPreserved.push({
          code: 'LOCAL_HARD_BOUNCE_NO_CONTACT_POINT',
          sourceId: row.id,
          contactRef: row.contactRef,
          detail: '无联系点硬退信已由本空间 bounceAddressKey 精确地址锁保护，不推平台全局表。',
        });
      } else {
        pendingReview.push({
          code: 'LOCAL_HARD_BOUNCE_MISSING_ADDRESS_KEY',
          sourceKind: 'outreach_consent',
          sourceId: row.id,
          channel: 'email',
          contactRef: row.contactRef,
          localProtected: row.channel === 'email',
          detail: '硬退信 OPT_OUT 缺少联系点回写且无 bounceAddressKey，保持待核。',
        });
      }
      continue;
    }

    if (row.channel === 'phone') {
      const basisId = typeof ev?.basisId === 'string' ? ev.basisId : null;
      const dedupeKey = `${row.contactRef.toLowerCase()}\n${basisId ?? row.id}`;
      if (seenPhoneBasisKeys.has(dedupeKey)) continue;
      seenPhoneBasisKeys.add(dedupeKey);
      const encryptedPhone = basisId ? saasSnapshot.phoneBasisById.get(basisId) : undefined;
      const dec = tryDecryptField(
        deps.crypto,
        workspaceId,
        encryptedPhone,
        OUTREACH_PII_PURPOSE.CALL_BASIS_PHONE_E164,
      );
      const canonicalPhone =
        dec.ok && dec.value ? canonicalizeSuppressionChannel('phone', dec.value) : null;
      if (!canonicalPhone) {
        pendingReview.push({
          code: 'SAAS_PHONE_OPT_OUT_UNRESOLVABLE',
          sourceKind: 'outreach_consent',
          sourceId: row.id,
          channel: 'phone',
          contactRef: row.contactRef,
          localProtected: true,
          detail: '电话渠道 OPT_OUT 无法解析对应 E.164 号码，保持本地拨号拦截并转待核。',
        });
      } else {
        saasPhoneOptOuts.push({
          consentId: row.id,
          contactRef: row.contactRef,
          phoneE164: canonicalPhone,
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 2: 只读采集引擎侧当前本空间全部渠道禁联（含已软撤回记录，防误复活）
  // ---------------------------------------------------------------------------
  const engineSnapshot = await fetchEngineSuppressions(deps.engineHttp, normalizedTenant);
  if (engineSnapshot.truncated) {
    pendingReview.push({
      code: 'ENGINE_SUPPRESSION_LIST_TRUNCATED',
      sourceKind: 'engine_suppressions',
      sourceId: workspaceId,
      detail: `引擎禁联列表达到单渠道上限 ${ENGINE_LIST_LIMIT} 条，可能存在截断，无法证明完整覆盖，保持待核。`,
    });
  }

  // 交叉检查曾由 recovery:engine_legal 回填的本地同意：若引擎不再持有且无 SaaS 一手来源，则转待核
  const legalCandidateEmails = new Set(saasLegalCandidates.map((c) => c.email));
  for (const recConsent of recoveryConsentRowsToCrossCheck) {
    const engineStillHas =
      recConsent.engineSuppressionId !== null &&
      engineSnapshot.items.some((it) => it.id === recConsent.engineSuppressionId && isActiveEngineRow(it));
    const contactEmails = saasSnapshot.emailsByContactRef.get(recConsent.contactRef.toLowerCase());
    const coveredBySaasPrimary =
      contactEmails !== undefined && [...contactEmails].some((e) => legalCandidateEmails.has(e));
    if (!engineStillHas && !coveredBySaasPrimary) {
      pendingReview.push({
        code: 'RECOVERY_CONSENT_MISSING_PRIMARY_SOURCE',
        sourceKind: 'outreach_consent',
        sourceId: recConsent.consentId,
        channel: 'email',
        contactRef: recConsent.contactRef,
        localProtected: true,
        detail: '该本地 OPT_OUT 源自历史恢复回填，当前引擎侧缺失且 SaaS 无一手退订/投诉依据，保持本地拦截并转待核。',
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 3: SaaS → 引擎 精确禁联重建与重放（受控模式，dryRun 不写）
  // ---------------------------------------------------------------------------
  const legalByAddressAndReason = new Map<string, SaasLegalCandidate>();
  for (const cand of saasLegalCandidates) {
    const key = JSON.stringify([cand.email, cand.reason]);
    const previous = legalByAddressAndReason.get(key);
    if (!previous || cand.occurredAt < previous.occurredAt ||
        (cand.occurredAt.getTime() === previous.occurredAt.getTime() &&
          cand.sourceId.localeCompare(previous.sourceId) < 0)) {
      legalByAddressAndReason.set(key, cand);
    }
  }

  const manualByEmail = new Map<string, SaasManualCandidate>();
  for (const cand of saasManualCandidates) {
    const existing = manualByEmail.get(cand.email);
    if (!existing || cand.occurredAt.getTime() > existing.occurredAt.getTime()) {
      manualByEmail.set(cand.email, cand);
    }
  }

  let replayedLegal = 0;
  let alreadySyncedLegal = 0;
  let replayedHardBounces = 0;
  let duplicateHardBounces = 0;
  let replayedManualPreference = 0;

  type EngineReadback = {
    channel: WorkspaceSuppressionChannelType;
    value: string;
    expectedKind: 'legal' | 'hard_bounce' | 'manual_preference' | 'engine_preserved';
    expectedReason?: string;
    expectsGlobalHardBounce?: boolean;
    expectRevocable?: boolean;
    unprovenListedReason?: boolean;
  };
  const expectedEngineReadbacks = new Map<string, EngineReadback>();
  const registerEngineReadback = (entry: EngineReadback) => {
    const key = JSON.stringify([
      entry.channel, entry.value, entry.expectedKind, entry.expectedReason, entry.unprovenListedReason === true,
    ]);
    const prev = expectedEngineReadbacks.get(key);
    expectedEngineReadbacks.set(key, {
      ...entry,
      expectsGlobalHardBounce: prev?.expectsGlobalHardBounce || entry.expectsGlobalHardBounce,
    });
  };

  // 3.1 先尝试排空本空间已有的待同步队列行（仅限本空间，不跨空间）
  const stillPendingEmails = new Set<string>();
  if (!dryRun && saasSnapshot.pendingBefore.rows.length > 0) {
    for (const row of saasSnapshot.pendingBefore.rows) {
      if (row.crypto_workspace_id.toLowerCase() !== workspaceId) continue;
      await deps.globalSuppression.syncQueued(row.id);
    }
    const afterExistingDrain = await deps.prisma.withWorkspace(workspaceId, listWorkspacePendingQueue);
    for (const row of afterExistingDrain.rows) {
      const dec = tryDecryptField(
        deps.crypto,
        workspaceId,
        row.recipient_secret,
        OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL,
      );
      const canonical = dec.ok && dec.value ? canonicalizeSuppressionChannel('email', dec.value) : null;
      if (canonical) stillPendingEmails.add(canonical);
      pendingReview.push({
        code: 'EXISTING_PENDING_SUPPRESSION_NOT_DRAINED',
        sourceKind: 'pending_queue',
        sourceId: row.id,
        channel: 'email',
        maskedValue: maskChannelValue('email', canonical),
        valueHash: canonical ? sha256Hex(canonical) : null,
        detail: '本空间原有待同步退订/投诉行未能排空（可能处于退避窗口或引擎暂不可达），保持待核。',
      });
    }
  } else if (dryRun && saasSnapshot.pendingBefore.rows.length > 0) {
    for (const row of saasSnapshot.pendingBefore.rows) {
      const dec = tryDecryptField(
        deps.crypto,
        workspaceId,
        row.recipient_secret,
        OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL,
      );
      const canonical = dec.ok && dec.value ? canonicalizeSuppressionChannel('email', dec.value) : null;
      if (canonical) stillPendingEmails.add(canonical);
    }
  }

  // Read the exact types after draining existing entries and before replaying new obligations.
  // The management list's primary reason can hide other active types at this address.
  const activeEngineRows = engineSnapshot.items.filter(isActiveEngineRow);
  const precheckChannels = new Map<string, DncChannelCheckInput>();
  const addPrecheck = (type: WorkspaceSuppressionChannelType, value: string) =>
    precheckChannels.set(dncChannelKey(type, value), { type, value });
  for (const row of activeEngineRows) addPrecheck(row.type, row.canonicalValue);
  if (mode !== 'saas_behind') {
    for (const cand of legalByAddressAndReason.values()) addPrecheck('email', cand.email);
    for (const email of manualByEmail.keys()) addPrecheck('email', email);
  }
  let precheck = new Map<string, DncChannelCheckResult>();
  let precheckFailed = false;
  if (precheckChannels.size) {
    try {
      precheck = await deps.dncChecker.checkChannels(normalizedTenant, [...precheckChannels.values()]);
    } catch {
      precheckFailed = true;
    }
  }
  const exactPrecheckFailure = (channel: WorkspaceSuppressionChannelType, value: string) => {
    if (precheckFailed) return 'CHECK_CHANNELS_PRECHECK_FAILED';
    const hit = precheck.get(dncChannelKey(channel, value));
    if (!hit) return 'CHECK_CHANNELS_PRECHECK_MISSING_ENTRY';
    return hit.exactWorkspaceReasons === undefined ? 'ENGINE_EXACT_REASONS_UNSUPPORTED' : undefined;
  };

  // 检查带 personal.suppressed 的待核行是否已被一手来源或引擎覆盖
  for (const item of reviewsNeedingPersonalSuppressedCheck) {
    const coveredBySaas = item.email !== null && legalCandidateEmails.has(item.email);
    const hit = item.email === null ? undefined : precheck.get(dncChannelKey('email', item.email));
    const coveredByEngine = [...LEGAL_REASONS].some(reason => hasActiveExactReason(hit, reason));
    if (!coveredBySaas && !coveredByEngine) {
      pendingReview.push({
        code:
          item.status === 'DISMISSED'
            ? 'DISMISSED_REVIEW_WITH_PERSONAL_SUPPRESSED_UNBACKED'
            : 'RECIPIENT_REVIEW_PERSONAL_SUPPRESSED_UNBACKED',
        sourceKind: 'outreach_recipient_review',
        sourceId: item.id,
        channel: 'email',
        maskedValue: maskChannelValue('email', item.email),
        valueHash: item.email ? sha256Hex(item.email) : null,
        contactRef: item.contactRef,
        localProtected: true,
        detail: '待核记录携带 personal.suppressed 信号，但 SaaS 侧未找到对应一手退订/投诉来源且引擎侧缺失，保持本地阻断并转待核。',
      });
    }
  }

  // 3.2 SaaS LEGAL 精确禁联（已用退订 token / 自动 IMAP 退订或投诉 / 已确认 queued 待核 / 纯入站自动退订）
  if (mode !== 'saas_behind') {
    const legalReplaysBlocked = new Set(stillPendingEmails);
    for (const primary of legalByAddressAndReason.values()) {
      const { email, reason } = primary;
      const before = precheck.get(dncChannelKey('email', email));
      const alreadyLegalInEngine = hasActiveExactReason(before, reason);

      registerEngineReadback({
        channel: 'email',
        value: email,
        expectedKind: 'legal',
        expectedReason: reason,
      });

      if (alreadyLegalInEngine) {
        alreadySyncedLegal += 1;
        actions.push({
          direction: 'saas_to_engine',
          kind: 'legal_suppression',
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          reason: primary.reason,
          sourceKind: primary.sourceKind,
          sourceId: primary.sourceId,
          contactRef: primary.contactRef,
          status: 'already_synced',
        });
        continue;
      }

      if (legalReplaysBlocked.has(email)) {
        actions.push({
          direction: 'saas_to_engine',
          kind: 'legal_suppression',
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          reason: primary.reason,
          sourceKind: primary.sourceKind,
          sourceId: primary.sourceId,
          contactRef: primary.contactRef,
          status: dryRun ? 'planned' : 'failed',
          detail: '队列中已有同邮箱待同步行尚未排空，未重复入队。',
        });
        continue;
      }

      if (dryRun) {
        actions.push({
          direction: 'saas_to_engine',
          kind: 'legal_suppression',
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          reason: primary.reason,
          sourceKind: primary.sourceKind,
          sourceId: primary.sourceId,
          contactRef: primary.contactRef,
          status: 'planned',
        });
        continue;
      }

      if (exactPrecheckFailure('email', email)) continue;

      // 走既有 OutreachGlobalSuppressionService 加密入队 + syncQueued 立即投递并删行（零新增 PII 留存）
      const queueId = await deps.prisma.withWorkspace(workspaceId, (tx) =>
        deps.globalSuppression.enqueueWorkspaceSuppressionTx(
          tx,
          workspaceId,
          email,
          primary.reason,
          primary.actorId,
        ),
      );
      if (!queueId) {
        pendingReview.push({
          code: 'ENQUEUE_RETURNED_NULL',
          sourceKind: primary.sourceKind,
          sourceId: primary.sourceId,
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          contactRef: primary.contactRef,
          detail: '重建退订/投诉同步队列返回空（可能空间分类已变更或地址非法），保持待核。',
        });
        actions.push({
          direction: 'saas_to_engine',
          kind: 'legal_suppression',
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          reason: primary.reason,
          sourceKind: primary.sourceKind,
          sourceId: primary.sourceId,
          contactRef: primary.contactRef,
          status: 'failed',
          detail: 'ENQUEUE_RETURNED_NULL',
        });
        continue;
      }

      await deps.globalSuppression.syncQueued(queueId);

      // 核对本次入队的 queueId 是否已作为 SYNCED 结单出队
      const remaining = await deps.prisma.withWorkspace(workspaceId, listWorkspacePendingQueue);
      const stillInQueue = remaining.rows.some((r) => r.id === queueId);
      if (stillInQueue) {
        legalReplaysBlocked.add(email);
        pendingReview.push({
          code: 'REQUEUED_SUPPRESSION_NOT_DRAINED',
          sourceKind: primary.sourceKind,
          sourceId: primary.sourceId,
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          contactRef: primary.contactRef,
          detail: `重建的队列行 ${queueId} 未在当次重放中结单（引擎拒绝或暂不可达），保持待核。`,
        });
        actions.push({
          direction: 'saas_to_engine',
          kind: 'legal_suppression',
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          reason: primary.reason,
          sourceKind: primary.sourceKind,
          sourceId: primary.sourceId,
          contactRef: primary.contactRef,
          status: 'failed',
          detail: 'REQUEUED_SUPPRESSION_NOT_DRAINED',
        });
      } else {
        replayedLegal += 1;
        actions.push({
          direction: 'saas_to_engine',
          kind: 'legal_suppression',
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          reason: primary.reason,
          sourceKind: primary.sourceKind,
          sourceId: primary.sourceId,
          contactRef: primary.contactRef,
          status: 'replayed',
        });
      }
    }

    // 3.3 硬退信回写幂等重放（覆盖已 DONE 与 PENDING）
    const sortedHardBounces = [...saasHardBounceCandidates].sort((a, b) => {
      const dt = a.receivedAt.getTime() - b.receivedAt.getTime();
      return dt !== 0 ? dt : a.id.localeCompare(b.id);
    });
    const serviceToken = deps.config.OUTREACH_ENGINE_SERVICE_TOKEN?.trim() || '';
    const bounceActor =
      !dryRun && sortedHardBounces.some((b) => b.status === 'PENDING') && deps.principals
        ? await deps.principals.resolve(workspaceId, 'outreach_bounce_writeback')
        : null;

    for (const row of sortedHardBounces) {
      if (row.email) {
        registerEngineReadback({
          channel: 'email',
          value: row.email,
          expectedKind: 'hard_bounce',
          expectedReason: 'hard_bounce',
          expectsGlobalHardBounce: row.expectsGlobalHardBounce,
        });
      }
      if (dryRun) {
        actions.push({
          direction: 'saas_to_engine',
          kind: 'hard_bounce_writeback',
          channel: 'email',
          maskedValue: maskChannelValue('email', row.email),
          valueHash: row.email ? sha256Hex(row.email) : null,
          reason: 'hard_bounce',
          sourceKind: `bounce_writeback_${row.status.toLowerCase()}`,
          sourceId: row.id,
          contactPointId: row.contactPointId,
          status: 'planned',
        });
        continue;
      }

      if (!serviceToken) {
        pendingReview.push({
          code: 'SERVICE_TOKEN_UNAVAILABLE',
          sourceKind: 'outreach_bounce_writeback',
          sourceId: row.id,
          channel: 'email',
          maskedValue: maskChannelValue('email', row.email),
          valueHash: row.email ? sha256Hex(row.email) : null,
          contactPointId: row.contactPointId,
          detail: '缺少 OUTREACH_ENGINE_SERVICE_TOKEN，无法向引擎重放硬退信回写，保持待核。',
        });
        actions.push({
          direction: 'saas_to_engine',
          kind: 'hard_bounce_writeback',
          channel: 'email',
          maskedValue: maskChannelValue('email', row.email),
          valueHash: row.email ? sha256Hex(row.email) : null,
          reason: 'hard_bounce',
          sourceKind: `bounce_writeback_${row.status.toLowerCase()}`,
          sourceId: row.id,
          contactPointId: row.contactPointId,
          status: 'failed',
          detail: 'SERVICE_TOKEN_UNAVAILABLE',
        });
        continue;
      }

      const endpointPath = `/api/v1/contact-points/${encodeURIComponent(row.contactPointId)}/bounce-events`;
      let responseStatus = 0;
      let responseBody: unknown = null;
      let networkError = false;
      try {
        const res = await fetch(new URL(endpointPath, deps.config.ENGINE_ORIGIN), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-service-token': serviceToken,
          },
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            workspaceId,
            event: 'hard_bounce',
            messageId: row.messageId,
            ...(row.smtpCode ? { smtpCode: row.smtpCode } : {}),
            receivedAt: row.receivedAt.toISOString(),
          }),
        });
        responseStatus = res.status;
        responseBody = await res.json().catch(() => null);
      } catch {
        networkError = true;
      }

      if (networkError || responseStatus >= 400) {
        const isNotFound = responseStatus === 404;
        let localBounceHeld = false;
        if (row.email) {
          localBounceHeld = await deps.prisma.withWorkspace(workspaceId, async (tx) => {
            const keys = reviewAddressKeys(deps.crypto, workspaceId, row.email!);
            const held = await heldBounceAddressKeys(tx, workspaceId, keys);
            return held.size > 0;
          });
        }
        pendingReview.push({
          code: isNotFound ? 'BOUNCE_CONTACT_POINT_NOT_FOUND' : 'BOUNCE_REPLAY_FAILED',
          sourceKind: 'outreach_bounce_writeback',
          sourceId: row.id,
          channel: 'email',
          maskedValue: maskChannelValue('email', row.email),
          valueHash: row.email ? sha256Hex(row.email) : null,
          contactPointId: row.contactPointId,
          localProtected: localBounceHeld,
          detail: isNotFound
            ? '引擎侧找不到对应联系点（404，可能引擎回退早于联系点创建），未提升为 LEGAL 且未改动 DONE 记录，转待核。'
            : `硬退信回写重放失败（${networkError ? 'NETWORK_ERROR' : `HTTP ${responseStatus}`}），保持待核。`,
        });
        actions.push({
          direction: 'saas_to_engine',
          kind: 'hard_bounce_writeback',
          channel: 'email',
          maskedValue: maskChannelValue('email', row.email),
          valueHash: row.email ? sha256Hex(row.email) : null,
          reason: 'hard_bounce',
          sourceKind: `bounce_writeback_${row.status.toLowerCase()}`,
          sourceId: row.id,
          contactPointId: row.contactPointId,
          status: 'failed',
          detail: isNotFound ? 'HTTP_404_CONTACT_POINT_NOT_FOUND' : `HTTP_${responseStatus || 'NETWORK'}`,
        });
        continue;
      }

      const data = isObjectRecord(responseBody) && isObjectRecord(responseBody.data) ? responseBody.data : null;
      const isDuplicate = data?.duplicate === true;
      if (row.status === 'PENDING') {
        await deps.prisma.withWorkspace(workspaceId, async (tx) => {
          await lockFollowupClass(tx, workspaceId, 'shared');
          if (bounceActor) {
            await requireServiceActor(tx, bounceActor, 'outreach_bounce_writeback');
          }
          const updated = await tx.outreachBounceWriteback.updateMany({
            where: { workspaceId, id: row.id, status: 'PENDING' },
            data: { status: 'DONE', lastError: null },
          });
          if (updated.count) {
            if (bounceActor) {
              await recordServiceAudit(
                tx,
                bounceActor,
                'outreach.bounce.writeback',
                row.id,
                'recovery_engine_recorded',
              );
            } else {
              await tx.auditLog.create({
                data: {
                  realm: 'tenant',
                  actorId: normalizedTenant.userId,
                  workspaceId,
                  action: 'outreach.bounce.writeback',
                  target: row.id,
                  detail: { reason: 'recovery_engine_recorded' },
                },
              });
            }
          }
        });
      }

      if (isDuplicate) duplicateHardBounces += 1;
      else replayedHardBounces += 1;

      actions.push({
        direction: 'saas_to_engine',
        kind: 'hard_bounce_writeback',
        channel: 'email',
        maskedValue: maskChannelValue('email', row.email),
        valueHash: row.email ? sha256Hex(row.email) : null,
        reason: 'hard_bounce',
        sourceKind: `bounce_writeback_${row.status.toLowerCase()}`,
        sourceId: row.id,
        contactPointId: row.contactPointId,
        status: isDuplicate ? 'duplicate' : 'replayed',
      });

      if (!row.email) {
        pendingReview.push({
          code: 'BOUNCE_EMAIL_UNRESOLVABLE_FOR_READBACK',
          sourceKind: 'outreach_bounce_writeback',
          sourceId: row.id,
          channel: 'email',
          contactPointId: row.contactPointId,
          detail: '硬退信回写已获引擎确认，但未能从关联发送/回信解出邮箱用于 check-channels 读回核验，保持待核。',
        });
      }
    }

    // 3.4 用户手工录入退订/投诉（只按原可撤回 recipient_request 重放，绝不提升为 LEGAL！）
    for (const [email, cand] of manualByEmail.entries()) {
      const key = dncChannelKey('email', email);
      const before = precheck.get(key);
      const hasOtherExactRestriction = before?.exactWorkspaceReasons?.some(
        reason => reason !== 'recipient_request' && isKnownExactReason('email', reason),
      );
      registerEngineReadback({
        channel: 'email',
        value: email,
        expectedKind: 'manual_preference',
        expectedReason: 'recipient_request',
        expectRevocable: !hasOtherExactRestriction && !legalCandidateEmails.has(email),
      });
      if (hasActiveExactReason(before, 'recipient_request')) {
        actions.push({
          direction: 'saas_to_engine',
          kind: 'manual_preference',
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          reason: 'recipient_request',
          sourceKind: cand.sourceKind,
          sourceId: cand.sourceId,
          contactRef: cand.contactRef,
          status: 'already_synced',
        });
        continue;
      }

      const rows = engineSnapshot.byKey.get(key) ?? [];
      const revokedAfterReply = rows.some(row => !row.active && row.revokedAt !== null &&
        Date.parse(row.revokedAt) >= cand.occurredAt.getTime());
      if (revokedAfterReply) {
        pendingReview.push({
          code: 'ENGINE_REVOKED_AFTER_MANUAL_REPLY',
          sourceKind: cand.sourceKind,
          sourceId: cand.sourceId,
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          contactRef: cand.contactRef,
          detail: '引擎侧存在晚于该手工记录的合法软撤回，禁止自动重新启用或提升为 LEGAL，转待核。',
        });
        continue;
      }

      if (dryRun) {
        actions.push({
          direction: 'saas_to_engine',
          kind: 'manual_preference',
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          reason: 'recipient_request',
          sourceKind: cand.sourceKind,
          sourceId: cand.sourceId,
          contactRef: cand.contactRef,
          status: 'planned',
        });
        continue;
      }

      if (exactPrecheckFailure('email', email)) continue;

      const res = await deps.engineHttp.call(
        normalizedTenant,
        'POST',
        '/outreach/dnc/workspace/suppress',
        {
          body: { type: 'email', value: email, reason: 'recipient_request' },
          timeoutMs: 10_000,
        },
      );
      const body = res.body as { data?: { suppression?: { active?: unknown } } } | null;
      if (res.status >= 400 || body?.data?.suppression?.active !== true) {
        pendingReview.push({
          code: 'MANUAL_PREFERENCE_REPLAY_FAILED',
          sourceKind: cand.sourceKind,
          sourceId: cand.sourceId,
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          contactRef: cand.contactRef,
          detail: `手工 recipient_request 重放失败（HTTP ${res.status}），未提升为 LEGAL，保持待核。`,
        });
        actions.push({
          direction: 'saas_to_engine',
          kind: 'manual_preference',
          channel: 'email',
          maskedValue: maskChannelValue('email', email),
          valueHash: sha256Hex(email),
          reason: 'recipient_request',
          sourceKind: cand.sourceKind,
          sourceId: cand.sourceId,
          contactRef: cand.contactRef,
          status: 'failed',
          detail: `HTTP_${res.status}`,
        });
        continue;
      }

      replayedManualPreference += 1;
      actions.push({
        direction: 'saas_to_engine',
        kind: 'manual_preference',
        channel: 'email',
        maskedValue: maskChannelValue('email', email),
        valueHash: sha256Hex(email),
        reason: 'recipient_request',
        sourceKind: cand.sourceKind,
        sourceId: cand.sourceId,
        contactRef: cand.contactRef,
        status: 'replayed',
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 4: 引擎 → SaaS 精确对齐（保留引擎全部有效禁联，仅回填可证单地址 LEGAL）
  // ---------------------------------------------------------------------------
  let backfilledToSaas = 0;
  let alreadyAlignedSaas = 0;
  const saasConsentReadbackTargets: Array<{
    contactRef: string;
    email: string;
    engineSuppressionId: string;
  }> = [];

  // 收集引擎 hard_bounce 以便一次性核对 SaaS 本地 bounceAddressKey
  const engineHardBounceEmails = activeEngineRows
    .filter(
      (r) =>
        r.type === 'email' &&
        r.protectionClass !== 'LEGAL' &&
        (r.reason === 'hard_bounce' || r.reason === 'bounce'),
    )
    .map((r) => r.canonicalValue);
  const saasLocalHeldBounceEmails = new Set<string>();
  if (engineHardBounceEmails.length > 0) {
    const keyToEmail = new Map<string, string>();
    for (const email of engineHardBounceEmails) {
      for (const k of reviewAddressKeys(deps.crypto, workspaceId, email)) {
        keyToEmail.set(k, email);
      }
    }
    const heldKeys = await deps.prisma.withWorkspace(workspaceId, (tx) =>
      heldBounceAddressKeys(tx, workspaceId, [...keyToEmail.keys()]),
    );
    for (const k of heldKeys) {
      const email = keyToEmail.get(k);
      if (email) saasLocalHeldBounceEmails.add(email);
    }
  }
  const saasDoneBounceEmails = new Set(
    saasHardBounceCandidates.filter((b) => b.email).map((b) => b.email!),
  );

  const observedPreservedAddresses = new Set<string>();
  for (const row of activeEngineRows) {
    const key = dncChannelKey(row.type, row.canonicalValue);
    const before = precheck.get(key);
    const preserved = { channel: row.type, value: row.canonicalValue, expectedKind: 'engine_preserved' } as const;
    registerEngineReadback({
      ...preserved,
      expectedReason: row.reason,
      unprovenListedReason: !isProvableListedReason(row),
    });
    if (!observedPreservedAddresses.has(key)) {
      observedPreservedAddresses.add(key);
      // Check parent evidence separately from each independently proven restriction type.
      registerEngineReadback(preserved);
      const exactReasons = before?.exactWorkspaceReasons ?? [];
      for (const reason of exactReasons) {
        registerEngineReadback({ ...preserved, expectedReason: reason });
      }
    }

    if (mode === 'engine_behind') continue;

    if (row.type === 'email' && row.protectionClass === 'LEGAL' && LEGAL_REASONS.has(row.reason) &&
        hasActiveExactReason(before, row.reason)) {
      const refs = saasSnapshot.contactRefsByEmail.get(row.canonicalValue);
      if (!refs || refs.size === 0) {
        pendingReview.push({
          code: 'ENGINE_LEGAL_WITHOUT_SAAS_CONTACT_REF',
          sourceKind: 'engine_suppression',
          sourceId: row.id,
          channel: 'email',
          maskedValue: maskChannelValue('email', row.canonicalValue),
          valueHash: sha256Hex(row.canonicalValue),
          localProtected: false,
          detail: '引擎持有有效 LEGAL 禁联（发信前 DNC 仍硬拦截），但 SaaS 侧无对应 contactRef 可挂接本地 OPT_OUT，保持待核。',
        });
        continue;
      }
      for (const contactRef of refs) {
        const boundEmails = saasSnapshot.emailsByContactRef.get(contactRef);
        if (!boundEmails || boundEmails.size !== 1 || !boundEmails.has(row.canonicalValue)) {
          pendingReview.push({
            code: 'SAAS_CONTACT_REF_MULTI_EMAIL_AMBIGUOUS',
            sourceKind: 'engine_suppression',
            sourceId: row.id,
            channel: 'email',
            maskedValue: maskChannelValue('email', row.canonicalValue),
            valueHash: sha256Hex(row.canonicalValue),
            contactRef,
            localProtected: false,
            detail: '该 SaaS contactRef 关联多个不同邮箱，禁止按 contactRef 写入 OPT_OUT 以免连带误伤其他地址（引擎 DNC 仍精确拦截），保持待核。',
          });
          continue;
        }
        const latest = latestConsentByContactChannel.get(`${contactRef}\nemail`);
        if (latest?.status === 'OPT_OUT') {
          alreadyAlignedSaas += 1;
          actions.push({
            direction: 'engine_to_saas',
            kind: 'saas_legal_consent',
            channel: 'email',
            maskedValue: maskChannelValue('email', row.canonicalValue),
            valueHash: sha256Hex(row.canonicalValue),
            reason: row.reason,
            sourceKind: 'engine_suppression',
            sourceId: row.id,
            contactRef,
            status: 'already_aligned',
          });
          continue;
        }
        if (dryRun) {
          actions.push({
            direction: 'engine_to_saas',
            kind: 'saas_legal_consent',
            channel: 'email',
            maskedValue: maskChannelValue('email', row.canonicalValue),
            valueHash: sha256Hex(row.canonicalValue),
            reason: row.reason,
            sourceKind: 'engine_suppression',
            sourceId: row.id,
            contactRef,
            status: 'planned',
          });
          continue;
        }
        await recordBackfilledConsent(deps, normalizedTenant, contactRef, row);
        backfilledToSaas += 1;
        saasConsentReadbackTargets.push({
          contactRef,
          email: row.canonicalValue,
          engineSuppressionId: row.id,
        });
        actions.push({
          direction: 'engine_to_saas',
          kind: 'saas_legal_consent',
          channel: 'email',
          maskedValue: maskChannelValue('email', row.canonicalValue),
          valueHash: sha256Hex(row.canonicalValue),
          reason: row.reason,
          sourceKind: 'engine_suppression',
          sourceId: row.id,
          contactRef,
          status: 'backfilled',
        });
      }
      continue;
    }

    if (
      row.type === 'email' &&
      row.protectionClass !== 'LEGAL' &&
      (row.reason === 'hard_bounce' || row.reason === 'bounce')
    ) {
      const hasSaasLocalBounce =
        saasLocalHeldBounceEmails.has(row.canonicalValue) ||
        saasDoneBounceEmails.has(row.canonicalValue);
      if (hasSaasLocalBounce) {
        alreadyAlignedSaas += 1;
      } else {
        pendingReview.push({
          code: 'ENGINE_HARD_BOUNCE_MISSING_IN_SAAS_LOCAL',
          sourceKind: 'engine_suppression',
          sourceId: row.id,
          channel: 'email',
          maskedValue: maskChannelValue('email', row.canonicalValue),
          valueHash: sha256Hex(row.canonicalValue),
          localProtected: false,
          detail: '引擎持有有效硬退信禁联，SaaS 本地缺少对应退信记录；不伪造 smtp:hard_bounce 也不提升为 email OPT_OUT，保持待核。',
        });
      }
    }
    // 可撤回 recipient_request（email / phone / whatsapp）严格保留在引擎，绝不写入 SaaS 永久 OPT_OUT。
  }

  // ---------------------------------------------------------------------------
  // Phase 5: 强制读回核对（引擎 check-channels + SaaS 队列与同意读回）
  // ---------------------------------------------------------------------------
  const channelsToCheck: DncChannelCheckInput[] = [];
  const checkKeySet = new Set<string>();
  for (const item of expectedEngineReadbacks.values()) {
    const k = dncChannelKey(item.channel, item.value);
    if (!checkKeySet.has(k)) {
      checkKeySet.add(k);
      channelsToCheck.push({ type: item.channel, value: item.value });
    }
  }
  for (const p of saasPhoneOptOuts) {
    const k = dncChannelKey('phone', p.phoneE164);
    if (!checkKeySet.has(k)) {
      checkKeySet.add(k);
      channelsToCheck.push({ type: 'phone', value: p.phoneE164 });
    }
  }

  let checkMap: Map<string, DncChannelCheckResult> = new Map();
  let engineCheckThrew = false;
  if (channelsToCheck.length > 0) {
    try {
      checkMap = await deps.dncChecker.checkChannels(normalizedTenant, channelsToCheck);
    } catch {
      engineCheckThrew = true;
    }
  }

  let readbackFailed = 0;
  const failedPreservedAddresses = new Set<string>();

  for (const expected of expectedEngineReadbacks.values()) {
    const key = dncChannelKey(expected.channel, expected.value);
    const before = precheck.get(key);
    const actual = engineCheckThrew ? undefined : checkMap.get(key);
    let failureReason: string | undefined;

    if (expected.expectedReason === undefined) {
      // The per-type checks already report missing channel or exact-reason responses.
      if (before?.exactWorkspaceReasons === undefined || actual?.exactWorkspaceReasons === undefined) continue;
      if (before.hasUnprovenWorkspaceParent === true || actual.hasUnprovenWorkspaceParent === true) {
        failureReason = 'ENGINE_PRESERVED_REASON_UNPROVABLE';
      } else if (before.hasUnprovenWorkspaceParent !== false || actual.hasUnprovenWorkspaceParent !== false) {
        failureReason = 'ENGINE_PRESERVED_PARENT_PROOF_UNSUPPORTED';
      } else {
        continue;
      }
    } else if (!actual) {
      failureReason = engineCheckThrew ? 'CHECK_CHANNELS_CALL_FAILED' : 'CHECK_CHANNELS_MISSING_ENTRY';
    } else if (actual.exactWorkspaceReasons === undefined) {
      failureReason = 'ENGINE_EXACT_REASONS_UNSUPPORTED';
    } else if (!actual.suppressed) {
      failureReason = 'ENGINE_NOT_SUPPRESSED';
    } else if (actual.scope !== 'workspace') {
      failureReason = 'UNEXPECTED_SCOPE_' + (actual.scope ?? 'NULL');
    } else if (expected.unprovenListedReason || !isKnownExactReason(expected.channel, expected.expectedReason)) {
      failureReason = 'ENGINE_PRESERVED_REASON_UNPROVABLE';
    } else if (!hasActiveExactReason(actual, expected.expectedReason)) {
      if (expected.expectedKind === 'legal') failureReason = 'ENGINE_LEGAL_NON_REVOCABLE_NOT_CONFIRMED';
      else if (expected.expectedKind === 'hard_bounce') failureReason = 'ENGINE_HARD_BOUNCE_WORKSPACE_NOT_CONFIRMED';
      else failureReason = 'ENGINE_EXACT_REASON_NOT_CONFIRMED';
    } else if (expected.expectedKind === 'engine_preserved' && !hasActiveExactReason(before, expected.expectedReason)) {
      failureReason = exactPrecheckFailure(expected.channel, expected.value) ?? 'ENGINE_PRESERVED_REASON_UNPROVABLE';
    } else if ((expected.expectedKind === 'legal' || expected.expectedKind === 'hard_bounce') && actual.revocable) {
      failureReason = 'ENGINE_NON_REVOCABLE_REASON_CONFLICT';
    } else if (expected.expectsGlobalHardBounce && !actual.reasons.includes('global:hard_bounce')) {
      failureReason = 'ENGINE_GLOBAL_HARD_BOUNCE_NOT_CONFIRMED';
    } else if (expected.expectRevocable === true &&
        (actual.exactWorkspaceReasons.some(reason => LEGAL_REASONS.has(reason)) ||
          (!actual.revocable && actual.reasons.length === 1 && actual.reasons[0] === 'tenant:recipient_request'))) {
      failureReason = 'MANUAL_PREFERENCE_UNEXPECTEDLY_ESCALATED_NON_REVOCABLE';
    } else if (expected.expectedKind === 'legal' || expected.expectedKind === 'manual_preference') {
      failureReason = exactPrecheckFailure(expected.channel, expected.value);
    }
    const verified = failureReason === undefined;

    if (!verified) {
      readbackFailed += 1;
      if (expected.expectedKind === 'engine_preserved') failedPreservedAddresses.add(key);
      if (!dryRun) {
        pendingReview.push({
          code: failureReason === 'ENGINE_EXACT_REASONS_UNSUPPORTED'
            ? 'ENGINE_EXACT_REASONS_UNSUPPORTED'
            : 'ENGINE_READBACK_MISMATCH',
          sourceKind: 'engine_readback',
          sourceId: `${expected.channel}:${sha256Hex(expected.value).slice(0, 12)}`,
          channel: expected.channel,
          maskedValue: maskChannelValue(expected.channel, expected.value),
          valueHash: sha256Hex(expected.value),
          detail: `引擎 check-channels 读回校验未通过（${expected.expectedKind}：${failureReason}）。`,
        });
      }
    }

    readback.push({
      target: 'engine_channel',
      channel: expected.channel,
      maskedValue: maskChannelValue(expected.channel, expected.value),
      valueHash: sha256Hex(expected.value),
      expectedKind: expected.expectedKind,
      ...(expected.expectedReason !== undefined && isKnownExactReason(expected.channel, expected.expectedReason)
        ? { expectedReason: expected.expectedReason }
        : {}),
      ...(actual?.exactWorkspaceReasons === undefined ? {} : { exactWorkspaceReasons: actual.exactWorkspaceReasons }),
      ...(expected.expectsGlobalHardBounce ? { expectsGlobalHardBounce: true } : {}),
      verified,
      suppressed: actual?.suppressed ?? false,
      scope: actual?.scope ?? null,
      reason: actual?.reason ?? null,
      reasons: actual?.reasons ?? [],
      revocable: actual?.revocable ?? false,
      ...(failureReason ? { failureReason } : {}),
    });
  }

  for (const row of activeEngineRows) {
    enginePreserved.push({
      engineSuppressionId: row.id,
      channel: row.type,
      maskedValue: maskChannelValue(row.type, row.canonicalValue) ?? '***',
      valueHash: sha256Hex(row.canonicalValue),
      reason: row.reason,
      protectionClass: row.protectionClass,
      revocable: row.revocable,
      readbackVerified: !failedPreservedAddresses.has(dncChannelKey(row.type, row.canonicalValue)),
    });
  }

  // 只读核对 SaaS 电话渠道 OPT_OUT（绝不提升为引擎 LEGAL）
  for (const p of saasPhoneOptOuts) {
    const hit = engineCheckThrew ? undefined : checkMap.get(dncChannelKey('phone', p.phoneE164));
    const verified = hit?.suppressed === true && hit.scope === 'workspace' &&
      hit.exactWorkspaceReasons?.some(reason => isKnownExactReason('phone', reason)) === true;
    const failureReason = !verified && hit && hit.exactWorkspaceReasons === undefined
      ? 'ENGINE_EXACT_REASONS_UNSUPPORTED'
      : 'SAAS_PHONE_OPT_OUT_NOT_IN_ENGINE';
    if (!verified) {
      readbackFailed += 1;
      pendingReview.push({
        code: failureReason,
        sourceKind: 'outreach_consent',
        sourceId: p.consentId,
        channel: 'phone',
        maskedValue: maskChannelValue('phone', p.phoneE164),
        valueHash: sha256Hex(p.phoneE164),
        contactRef: p.contactRef,
        localProtected: true,
        detail: 'SaaS 存在电话拨号 OPT_OUT 但引擎侧缺少精确电话禁联证明；保留本地拦截并转待核。',
      });
    }
    readback.push({
      target: 'engine_channel',
      channel: 'phone',
      maskedValue: maskChannelValue('phone', p.phoneE164),
      valueHash: sha256Hex(p.phoneE164),
      contactRef: p.contactRef,
      expectedKind: 'saas_opt_out',
      verified,
      suppressed: hit?.suppressed ?? false,
      scope: hit?.scope ?? null,
      reason: hit?.reason ?? null,
      reasons: hit?.reasons ?? [],
      revocable: hit?.revocable ?? false,
      ...(hit?.exactWorkspaceReasons === undefined ? {} : { exactWorkspaceReasons: hit.exactWorkspaceReasons }),
      ...(verified ? {} : { failureReason }),
    });
  }

  // SaaS 侧读回核对：队列是否清零 + 回填的 OPT_OUT 是否已落库可读
  const afterSaasState = await deps.prisma.withWorkspace(workspaceId, async (tx) => {
    const pendingAfter = await listWorkspacePendingQueue(tx);
    const verifiedConsents = new Map<string, string | null>();
    for (const target of saasConsentReadbackTargets) {
      const latest = await tx.outreachConsent.findFirst({
        where: { workspaceId, contactRef: target.contactRef, channel: 'email' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { status: true },
      });
      verifiedConsents.set(target.contactRef, latest?.status ?? null);
    }
    const localHolds = await tx.outreachLocalSuppressionHold.count({ where: { workspaceId, resolvedAt: null } });
    return { pendingAfter, verifiedConsents, localHolds };
  });

  if (afterSaasState.localHolds > 0) {
    pendingReview.push({
      code: 'LOCAL_SUPPRESSION_HOLDS_PENDING',
      sourceKind: 'local_suppression_hold',
      sourceId: workspaceId,
      detail: `本空间仍有 ${afterSaasState.localHolds} 条本地拒联范围待核。`,
    });
  }

  if (!dryRun && afterSaasState.pendingAfter.pendingCount > 0) {
    pendingReview.push({
      code: 'WORKSPACE_PENDING_QUEUE_NOT_EMPTY',
      sourceKind: 'pending_queue',
      sourceId: workspaceId,
      detail: `恢复重放后本空间仍有 ${afterSaasState.pendingAfter.pendingCount} 条待同步禁联未清零。`,
    });
  }

  for (const target of saasConsentReadbackTargets) {
    const status = afterSaasState.verifiedConsents.get(target.contactRef) ?? null;
    const verified = status === 'OPT_OUT';
    if (!verified) {
      readbackFailed += 1;
      pendingReview.push({
        code: 'SAAS_CONSENT_READBACK_MISMATCH',
        sourceKind: 'outreach_consent',
        sourceId: target.engineSuppressionId,
        channel: 'email',
        maskedValue: maskChannelValue('email', target.email),
        valueHash: sha256Hex(target.email),
        contactRef: target.contactRef,
        detail: `SaaS 回填 OPT_OUT 读回失败（observed=${status ?? 'NULL'}）。`,
      });
    }
    readback.push({
      target: 'saas_consent',
      channel: 'email',
      maskedValue: maskChannelValue('email', target.email),
      valueHash: sha256Hex(target.email),
      contactRef: target.contactRef,
      expectedKind: 'saas_opt_out',
      verified,
      suppressed: verified,
      scope: 'workspace',
      reason: verified ? 'recovery:engine_legal' : null,
      reasons: verified ? ['saas:OPT_OUT'] : [],
      revocable: false,
      ...(verified ? {} : { failureReason: `SAAS_CONSENT_STATUS_${status ?? 'NULL'}` }),
    });
  }

  const readbackVerified =
    !engineCheckThrew &&
    readbackFailed === 0 &&
    afterSaasState.pendingAfter.pendingCount === 0 &&
    !engineSnapshot.truncated &&
    !saasSnapshot.pendingBefore.truncated;

  const hasPlannedActions = actions.some((a) => a.status === 'planned');
  const ready = readbackVerified && pendingReview.length === 0 && (!dryRun || !hasPlannedActions);

  const report: WorkspaceSuppressionRecoveryReport = {
    workspaceId,
    workspaceClass: saasSnapshot.workspaceClass,
    mode,
    dryRun,
    executedAt: new Date().toISOString(),
    sendEnabledObserved,
    ready,
    readbackVerified,
    companyEscalationCount: 0,
    pendingQueueBefore: saasSnapshot.pendingBefore.pendingCount,
    pendingQueueAfter: afterSaasState.pendingAfter.pendingCount,
    engineListTruncated: engineSnapshot.truncated,
    counts: {
      saasLegalCandidates: legalByAddressAndReason.size,
      replayedLegal,
      alreadySyncedLegal,
      saasHardBounceCandidates: saasHardBounceCandidates.length,
      replayedHardBounces,
      duplicateHardBounces,
      saasManualCandidates: manualByEmail.size,
      replayedManualPreference,
      engineActiveTotal: activeEngineRows.length,
      enginePreserved: enginePreserved.length,
      backfilledToSaas,
      alreadyAlignedSaas,
      localOnlyPreserved: localOnlyPreserved.length,
      readbackChecked: readback.length,
      readbackFailed,
      pendingReview: pendingReview.length,
    },
    actions,
    readback,
    localOnlyPreserved,
    enginePreserved,
    pendingReview,
    unrecoverableBoundaryNotes: UNRECOVERABLE_BOUNDARY_NOTES,
  };

  // 非只读模式写一条脱敏恢复审计摘要（零邮箱/手机号/令牌明文）
  if (!dryRun) {
    const auditDetail = {
      mode,
      workspaceClass: report.workspaceClass,
      ready: report.ready,
      readbackVerified: report.readbackVerified,
      pendingQueueBefore: report.pendingQueueBefore,
      pendingQueueAfter: report.pendingQueueAfter,
      replayedLegal,
      replayedHardBounces,
      duplicateHardBounces,
      replayedManualPreference,
      backfilledToSaas,
      readbackFailed,
      pendingReview: pendingReview.length,
    };
    if (deps.audit) {
      await deps.audit.record({
        realm: 'tenant',
        actorId: normalizedTenant.userId,
        workspaceId,
        action: 'outreach.recovery.suppression_reconciled',
        target: workspaceId,
        detail: auditDetail,
      });
    } else {
      await deps.prisma.withWorkspace(workspaceId, (tx) =>
        tx.auditLog.create({
          data: {
            realm: 'tenant',
            actorId: normalizedTenant.userId,
            workspaceId,
            action: 'outreach.recovery.suppression_reconciled',
            target: workspaceId,
            detail: auditDetail,
          },
        }),
      );
    }
  }

  return report;
}
