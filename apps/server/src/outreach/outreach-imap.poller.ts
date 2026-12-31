import type { EmailTruncationReason } from '@gain-saas/shared';
import { recoveryConfigured } from '../shared/recovery-hold.js';
import {
  Inject,
  Injectable,
  NotFoundException,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { ImapFlow } from 'imapflow';
import { recordServiceAudit, requireServiceActor, FollowupServicePrincipals, type FollowupServiceActor } from '../followup/service-principals.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { mailCheckFailure, resolveAndAssertSafeMailHost, retryableMailConnectError } from './outreach-host-guard.js';
import {
  MAX_FULL_REVIEW_EMAIL_BYTES,
  MAX_FULL_REVIEW_MIME_DEPTH,
  MAX_RAW_EMAIL_BYTES,
  parseEmail,
} from './outreach-email-ingest.js';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import { OutreachIngestService } from './outreach-ingest.service.js';
import { pollSentFolder, requireImapLease, SENT_HEADER_FIELDS, type ImapMailboxLease } from './sent-poll.js';
import { mailboxReadScope, requireMailboxRead, type MailboxReader } from './mailbox-content.js';
import { hasClassifiedMailboxes, mailboxChanged, mailboxDenied, mailboxOwnershipEnabled, requireMailboxActor } from './mailbox-ownership.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { importSentMessage } from './sent-import.js';
import { OutreachOAuthService } from './outreach-oauth.service.js';
import {
  OUTREACH_PII_PURPOSE,
  type MailboxAuthMode,
  type StoredMailboxCredentials,
} from './outreach-pii.constants.js';
import {
  DEFAULT_OUTREACH_BACKOFF_BASE_MS,
  DEFAULT_OUTREACH_BACKOFF_MAX_MS,
  DEFAULT_OUTREACH_CONCURRENCY,
  DEFAULT_OUTREACH_MAILBOX_TIMEOUT_MS,
  MailboxBackoffTracker,
  OutreachOperationTimeoutError,
  clampConcurrency,
  resolveRuntimeTimeoutMs,
  runBoundedPool,
  runWithHardTimeout,
} from './outreach-worker-pool.js';

export const OUTREACH_IMAP_CLIENT = Symbol('OUTREACH_IMAP_CLIENT');

const INITIAL_LOOKBACK_DAYS = 14;
const INITIAL_SCAN_LIMIT = 100;
const MAX_MESSAGES_PER_POLL = 50;
const UID_FETCH_CHUNK_SIZE = 20;
const INCREMENTAL_UID_WINDOW = 500n;
const MAX_FULL_FALLBACK_BYTES = 2 * 1024 * 1024;
const MAX_IMAP_UID = 4_294_967_295n;
const DEFAULT_MANUAL_SYNC_COOLDOWN_MS = 10_000;
const SOFT_FETCH_HEADROOM_MS = 2_500;
const LEASE_SAFETY_MARGIN_MS = 5_000;
const LEASE_RECHECK_INTERVAL_MS = 10_000;

/** RFC 9051 §5.1：仅 INBOX 大小写不敏感，非 INBOX 目录保留原始大小写。 */
export function canonicalImapFolder(folder: string | null | undefined): string {
  const trimmed = (folder ?? '').trim();
  if (!trimmed) return 'INBOX';
  return trimmed.toLowerCase() === 'inbox' ? 'INBOX' : trimmed;
}

function safeImapErrorCode(prefix: 'IMAP' | 'IMAP_CRED', err: unknown): string {
  return `${prefix}_${mailCheckFailure(err)}`;
}

function isImapRefusalError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = (err as { responseStatus?: unknown }).responseStatus;
  const code = (err as { code?: unknown }).code;
  return (status === 'NO' || status === 'BAD') && code !== 'ETHROTTLE';
}

function toBigIntOrNull(value: bigint | number | string | null | undefined): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    try {
      return BigInt(value.trim());
    } catch {
      return null;
    }
  }
  return null;
}

function toDateOrNull(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function parseInternalDateMs(value: unknown): number | undefined {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

export interface OutreachImapMessage {
  uid: number;
  uidValidity: bigint;
  folder: string;
  /** 原始邮件字节（保留 charset，交给解析层按 Content-Type / RFC 2047 声明解码）。 */
  raw: Buffer;
  /** S-98：拉取时是否因单封字节上限发生截断。 */
  truncated?: boolean;
  /** S-98：服务器声明的完整邮件大小（字节）。 */
  fullSize?: number;
}

/** 隔离入口显式注入，不提供线上 IMAP 或凭据回退。 */
export abstract class ManualReplyImapReader {
  abstract fetchOriginal(input: {
    workspaceId: string; mailboxId: string; folder: string; uid: number;
    uidValidity: bigint; signal: AbortSignal; maxBytes: number;
  }): Promise<OutreachImapMessage | null>;
}

type ReplyPreview = {
  format: 'text' | 'html' | 'excerpt' | 'unavailable';
  body: string | null;
  truncated?: boolean;
  truncationReasons?: EmailTruncationReason[];
  canLoadFull?: boolean;
  fullReview?: boolean;
};

export type ReplyOriginal = {
  parsed: ReturnType<typeof parseEmail>;
  ownershipVersion?: number;
  threadId: string;
  imapMailbox: string;
  address: string;
  identity: {
    id: string; workspaceId: string; replyId: string; mailboxId: string;
    messageKey: string; folderKey: string; uid: bigint; uidValidity: bigint;
  };
};

export interface OutreachImapCursor {
  readonly uidValidity: bigint | null;
  readonly lastUid: bigint | null;
  readonly folder: string | null;
  /** 首次同步或 UIDVALIDITY 重建尚未完成时的 14 天时间截止点，分页与重试保持同一边界。 */
  readonly cursorSince?: Date | null;
}

export interface OutreachImapIncrementalResult {
  readonly folder: string;
  readonly uidValidity: bigint;
  readonly exists: number;
  readonly mode: 'initial' | 'incremental';
  readonly messages: OutreachImapMessage[];
  /** 本次元数据与正文拉取实际覆盖到的最高 UID（无失败时可安全推进为此水位）。 */
  readonly scanHighUid: bigint;
  readonly sentThroughUid?: bigint;
  /** 首次扫描若首条 UID 失败且无前置成功条目，可持久化此锚点（firstTargetUid - 1），防新信顶出尾部窗口。 */
  readonly retryAnchorUid: bigint | null;
  /** 拉取成功后仍可能入库失败。只有入库完成才可丢弃首次回溯截止点。 */
  readonly retryCursorSince?: Date | null;
  /** 首次扫描/重建回溯的时间截止点（hasMore=false 且全部成功时清为 null）。 */
  readonly activeCursorSince: Date | null;
  /** 本轮是否受单轮条数上限或软时间预算截断，尚有更新 UID 待下轮继续同步。 */
  readonly hasMore: boolean;
  /** partial BODY.PEEK[]<0.N> 未返回正文并回落到完整 BODY.PEEK[] 的次数。 */
  readonly fallbackBodyCount: number;
  /** 经安全回落后仍无法完整取得正文的 UID 列表（绝不以仅含头部的残缺字节入库，水位不越过最小失败 UID）。 */
  readonly failedUids: number[];
}

/** 单租户 BYO IMAP 连接凭据（内存中按租户 DEK 解密，绝不跨租户复用）。 */
export interface OutreachImapCredentials {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly mailbox: string;
  readonly authMode: MailboxAuthMode;
  readonly user: string;
  readonly password?: string;
  readonly accessToken?: string;
}

export interface OutreachImapCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly expectedUidValidity?: bigint;
  readonly expectedFolder?: string;
  readonly readOnly?: boolean;
  /** 已发目录只请求关联所需的信头，不拉取正文或附件。补扫只读首轮扫描确定的范围。 */
  readonly sentHeadersOnly?: boolean;
  readonly sentThroughUid?: bigint;
  /** S-98：受控完整复核时放宽读取字节上限（最高 2MiB）。 */
  readonly maxBytes?: number;
}

/**
 * 极窄的 IMAP 客户端接口：支持按租户 BYO 凭据连接或兼容单信箱配置，提供取未读、标已读与连通性自检。
 */
export interface OutreachImapClient {
  fetchUnseen(
    account: string,
    credentials?: OutreachImapCredentials,
    options?: OutreachImapCallOptions,
  ): Promise<OutreachImapMessage[]>;
  fetchIncremental?(
    credentials: OutreachImapCredentials,
    cursor: OutreachImapCursor,
    options?: OutreachImapCallOptions,
  ): Promise<OutreachImapIncrementalResult>;
  markSeen(
    account: string,
    uid: number,
    credentials?: OutreachImapCredentials,
    options?: OutreachImapCallOptions,
  ): Promise<void>;
  fetchOriginal?(
    uid: number,
    credentials: OutreachImapCredentials,
    options: OutreachImapCallOptions,
  ): Promise<OutreachImapMessage | null>;
  testConnection?(
    credentials: OutreachImapCredentials,
    options?: OutreachImapCallOptions,
  ): Promise<{ ok: true; latencyMs: number }>;
}

// Some servers omit UIDVALIDITY even though the client type declares it.
function validMailboxGeneration(value: unknown): value is bigint {
  return typeof value === 'bigint' && value > 0n && value <= 0xffff_ffffn;
}

/**
 * imapflow 多租户 BYO 适配器（Wave 3 I3 加固）：
 * - 传入 credentials 时使用该租户独立主机、端口与认证（密码或 OAuth2 accessToken），并执行 SSRF 校验；
 * - 强制单连接/单信箱硬超时（默认 15s）与 AbortController 联动，超时即立刻 client.close() 销毁挂死 socket；
 * - 未传入 credentials 时保持旧单信箱 env 降级路径。
 */
@Injectable()
export class ImapFlowClient implements OutreachImapClient {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private async withClient<T>(
    credentials: OutreachImapCredentials | undefined,
    fn: (client: ImapFlow, signal: AbortSignal) => Promise<T>,
    options: OutreachImapCallOptions = {},
  ): Promise<T> {
    const timeoutMs = resolveRuntimeTimeoutMs(
      options.timeoutMs ?? this.config.OUTREACH_MAILBOX_TIMEOUT_MS,
      DEFAULT_OUTREACH_MAILBOX_TIMEOUT_MS,
    );

    const deadline = Date.now() + timeoutMs;
    return runWithHardTimeout(timeoutMs, (timeoutSignal) => {
      const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
      return this.runClient(credentials, fn, options, signal, deadline, timeoutMs);
    }, { label: 'IMAP' });
  }

  private async runClient<T>(
    credentials: OutreachImapCredentials | undefined,
    fn: (client: ImapFlow, signal: AbortSignal) => Promise<T>,
    options: OutreachImapCallOptions,
    signal: AbortSignal,
    deadline: number,
    timeoutMs: number,
  ): Promise<T> {
    signal.throwIfAborted();
    let hosts: string[];
    let port: number;
    let secure: boolean;
    let mailboxName: string;
    let auth: { user: string; pass?: string; accessToken?: string };

    if (credentials) {
      const checked = await resolveAndAssertSafeMailHost(
        credentials.host,
        credentials.port,
        'imap',
        {
          allowPrivate: this.config.OUTREACH_BYO_ALLOW_PRIVATE_HOSTS === true,
          dohProvider: this.config.OUTREACH_BYO_DOH_PROVIDER,
          signal,
        },
      );
      hosts = checked.addresses;
      port = checked.port;
      secure = credentials.secure;
      mailboxName = credentials.mailbox || 'INBOX';
      auth =
        credentials.authMode === 'password'
          ? { user: credentials.user, pass: credentials.password }
          : { user: credentials.user, accessToken: credentials.accessToken };
    } else {
      if (mailboxOwnershipEnabled(this.config)) throw mailboxDenied();
      if (!this.config.OUTREACH_IMAP_HOST || !this.config.OUTREACH_IMAP_USER) {
        throw new Error('IMAP 未配置（OUTREACH_IMAP_HOST/OUTREACH_IMAP_USER）');
      }
      hosts = [this.config.OUTREACH_IMAP_HOST];
      port = this.config.OUTREACH_IMAP_PORT;
      secure = true;
      mailboxName = this.config.OUTREACH_IMAP_MAILBOX;
      auth = {
        user: this.config.OUTREACH_IMAP_USER,
        pass: this.config.OUTREACH_IMAP_PASSWORD,
      };
    }

    const createClient = (host: string, connectionTimeout: number) => new ImapFlow({
      host,
      port,
      secure,
      // 143 端口非直连 TLS 模式强制要求 STARTTLS 升级，拒绝明文传输凭据（防降级攻击）
      ...(!secure ? { doSTARTTLS: true } : {}),
      auth,
      connectionTimeout,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs,
      tls: {
        servername: credentials?.host ?? host,
        rejectUnauthorized: this.config.OUTREACH_SMTP_TLS_REJECT_UNAUTHORIZED,
      },
      logger: false,
    });

    let client: ImapFlow | undefined;
    const forceClose = () => {
      try {
        client?.close();
      } catch {
        // 已销毁的连接不需要重复清理。
      }
    };
    signal.addEventListener('abort', forceClose, { once: true });
    try {
      for (let i = 0; ; i++) {
        signal.throwIfAborted();
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new OutreachOperationTimeoutError(timeoutMs, 'IMAP');
        client = createClient(hosts[i]!, Math.ceil(remaining / (hosts.length - i)));
        try {
          await client.connect();
          break;
        } catch (error) {
          // ImapFlow 在传输层接通时设置 connectedAt，此后不可重放认证。
          const connected = client.connectedAt !== null;
          forceClose();
          client = undefined;
          if (connected || i + 1 >= hosts.length || !retryableMailConnectError(error)) throw error;
        }
      }
      signal.throwIfAborted();
      if (!client.secureConnection) {
        throw new Error('IMAP 服务器未启用 TLS/STARTTLS 加密通道，已拒绝拉取');
      }
      const lock = await client.getMailboxLock(mailboxName, { readOnly: options.readOnly });
      try {
        signal.throwIfAborted();
        return await fn(client, signal);
      } finally {
        lock.release();
      }
    } finally {
      if (client && !signal.aborted) await client.logout().catch(forceClose);
      signal.removeEventListener('abort', forceClose);
    }
  }

  async fetchUnseen(
    _account: string,
    credentials?: OutreachImapCredentials,
    options?: OutreachImapCallOptions,
  ): Promise<OutreachImapMessage[]> {
    return this.withClient(
      credentials,
      async (client, signal) => {
        const messages: OutreachImapMessage[] = [];
        const mailbox = client.mailbox;
        if (!mailbox || !validMailboxGeneration(mailbox.uidValidity)) throw new Error('IMAP_UIDVALIDITY_UNAVAILABLE');
        for await (const message of client.fetch({ seen: false }, { source: { maxLength: MAX_RAW_EMAIL_BYTES }, uid: true })) {
          if (signal.aborted) break;
          if (!message.source) continue;
          messages.push({
            uid: message.uid, uidValidity: mailbox.uidValidity, folder: mailbox.path,
            raw: message.source,
          });
        }
        return messages;
      },
      { ...options, readOnly: true },
    );
  }

  async fetchIncremental(
    credentials: OutreachImapCredentials,
    cursor: OutreachImapCursor,
    options?: OutreachImapCallOptions,
  ): Promise<OutreachImapIncrementalResult> {
    const effectiveTimeoutMs = resolveRuntimeTimeoutMs(
      options?.timeoutMs ?? this.config.OUTREACH_MAILBOX_TIMEOUT_MS,
      DEFAULT_OUTREACH_MAILBOX_TIMEOUT_MS,
    );
    const softDeadlineMs = Date.now() + Math.max(2_000, effectiveTimeoutMs - SOFT_FETCH_HEADROOM_MS);

    return this.withClient(
      credentials,
      async (client, signal) => {
        const mailbox = client.mailbox;
        if (!mailbox || !validMailboxGeneration(mailbox.uidValidity)) throw new Error('IMAP_UIDVALIDITY_UNAVAILABLE');
        const folder = canonicalImapFolder(mailbox.path);
        const uidValidity = mailbox.uidValidity;
        if (options?.sentHeadersOnly && (!mailbox.path || folder !== options.expectedFolder)) {
          throw new Error('IMAP_SENT_FOLDER_MISMATCH');
        }
        const exists = Number(mailbox.exists ?? 0);
        const remoteUidNext =
          typeof mailbox.uidNext === 'number' && Number.isInteger(mailbox.uidNext) && mailbox.uidNext >= 1
            ? BigInt(mailbox.uidNext)
            : typeof mailbox.uidNext === 'bigint' && mailbox.uidNext >= 1n
              ? mailbox.uidNext
              : null;

        const sameCursor =
          cursor.uidValidity !== null &&
          cursor.lastUid !== null &&
          cursor.lastUid >= 0n &&
          cursor.uidValidity === uidValidity &&
          Boolean(cursor.folder) &&
          canonicalImapFolder(cursor.folder) === folder;

        const ceiling = sameCursor && options?.sentHeadersOnly ? options.sentThroughUid : undefined;
        const uidNext = ceiling !== undefined && (remoteUidNext === null || remoteUidNext > ceiling + 1n)
          ? ceiling + 1n : remoteUidNext;
        const mode: 'initial' | 'incremental' = sameCursor ? 'incremental' : 'initial';
        const activeCursorSince: Date | null = sameCursor
          ? toDateOrNull(cursor.cursorSince ?? null)
          : new Date(Date.now() - INITIAL_LOOKBACK_DAYS * 86_400_000);

        if (exists <= 0) {
          return {
            folder,
            uidValidity,
            exists: 0,
            mode,
            messages: [],
            scanHighUid: sameCursor ? cursor.lastUid! : 0n,
            retryAnchorUid: null,
            activeCursorSince: null,
            hasMore: false,
            fallbackBodyCount: 0,
            failedUids: [],
          };
        }

        type MetaEntry = { uid: number; size?: number; internalDateMs?: number };
        const metaMap = new Map<number, MetaEntry>();
        let metadataTruncated = false;
        let windowScannedUpTo: bigint | null = null;

        if (sameCursor) {
          const startUid = cursor.lastUid! + 1n;
          if (startUid > MAX_IMAP_UID || (uidNext !== null && uidNext <= startUid)) {
            return {
              folder,
              uidValidity,
              exists,
              mode,
              messages: [],
              scanHighUid: cursor.lastUid!,
              retryAnchorUid: null,
              activeCursorSince: null,
              hasMore: false,
              fallbackBodyCount: 0,
              failedUids: [],
            };
          }

          const metaQuery = activeCursorSince
            ? { uid: true, size: true, internalDate: true }
            : { uid: true, size: true };

          // 大积压邮箱按有界 UID 窗口步进读取元数据，避免一次性拉全量元数据触发 15s 超时。
          const targetUpper = uidNext !== null ? uidNext - 1n : null;
          if (targetUpper !== null && targetUpper - startUid > INCREMENTAL_UID_WINDOW) {
            let winStart = startUid;
            let step = INCREMENTAL_UID_WINDOW;
            while (winStart <= targetUpper) {
              signal.throwIfAborted();
              if (Date.now() >= softDeadlineMs) {
                metadataTruncated = true;
                break;
              }
              const winEnd = winStart + step - 1n < targetUpper ? winStart + step - 1n : targetUpper;
              for await (const msg of client.fetch(
                `${winStart.toString()}:${winEnd.toString()}`,
                metaQuery,
                { uid: true },
              )) {
                if (signal.aborted) break;
                if (typeof msg.uid !== 'number' || !Number.isInteger(msg.uid) || msg.uid < 1) continue;
                if (BigInt(msg.uid) <= cursor.lastUid!) continue;
                metaMap.set(msg.uid, {
                  uid: msg.uid,
                  size: typeof msg.size === 'number' ? msg.size : undefined,
                  internalDateMs: activeCursorSince ? parseInternalDateMs(msg.internalDate) : undefined,
                });
              }
              windowScannedUpTo = winEnd;
              if (metaMap.size > MAX_MESSAGES_PER_POLL) {
                if (winEnd < targetUpper) metadataTruncated = true;
                break;
              }
              winStart = winEnd + 1n;
              if (metaMap.size === 0 && step < 10_000n) {
                step *= 2n;
              }
            }
          } else {
            for await (const msg of client.fetch(
              `${startUid.toString()}:${ceiling?.toString() ?? "*"}`,
              metaQuery,
              { uid: true },
            )) {
              if (signal.aborted) break;
              if (typeof msg.uid !== 'number' || !Number.isInteger(msg.uid) || msg.uid < 1) continue;
              if (BigInt(msg.uid) <= cursor.lastUid!) continue;
              metaMap.set(msg.uid, {
                uid: msg.uid,
                size: typeof msg.size === 'number' ? msg.size : undefined,
                internalDateMs: activeCursorSince ? parseInternalDateMs(msg.internalDate) : undefined,
              });
            }
          }
        } else {
          const startSeq = Math.max(1, exists - INITIAL_SCAN_LIMIT + 1);
          for await (const msg of client.fetch(
            `${startSeq}:*`,
            { uid: true, size: true, internalDate: true },
          )) {
            if (signal.aborted) break;
            if (typeof msg.uid !== 'number' || !Number.isInteger(msg.uid) || msg.uid < 1) continue;
            metaMap.set(msg.uid, {
              uid: msg.uid,
              size: typeof msg.size === 'number' ? msg.size : undefined,
              internalDateMs: parseInternalDateMs(msg.internalDate),
            });
          }
        }

        signal.throwIfAborted();
        const allEntries = [...metaMap.values()]
          .filter(entry => ceiling === undefined || BigInt(entry.uid) <= ceiling)
          .sort((a, b) => a.uid - b.uid);
        const maxScannedUid = allEntries.length
          ? BigInt(allEntries[allEntries.length - 1]!.uid)
          : windowScannedUpTo ?? (sameCursor ? cursor.lastUid! : 0n);

        let targetEntries: MetaEntry[];
        if (activeCursorSince) {
          const cutoffMs = activeCursorSince.getTime();
          targetEntries = allEntries.filter(
            (entry) => entry.internalDateMs === undefined || entry.internalDateMs >= cutoffMs,
          );
          if (!targetEntries.length) {
            return {
              folder,
              uidValidity,
              exists,
              mode,
              messages: [],
              scanHighUid: maxScannedUid,
              retryAnchorUid: null,
              activeCursorSince: metadataTruncated ? activeCursorSince : null,
              hasMore: metadataTruncated,
              fallbackBodyCount: 0,
              failedUids: [],
            };
          }
        } else {
          targetEntries = allEntries;
        }

        const retryAnchorUid = !sameCursor && targetEntries.length
          ? BigInt(targetEntries[0]!.uid) - 1n
          : null;

        // 补扫上限由首轮看到的最大 UID 固定，后续新信仅由正常增量处理。
        const sentThroughUid = options?.sentHeadersOnly ? ceiling ?? maxScannedUid : undefined;
        let hasMore = metadataTruncated || targetEntries.length > MAX_MESSAGES_PER_POLL;
        const selected = targetEntries.slice(0, MAX_MESSAGES_PER_POLL);

        const messages: OutreachImapMessage[] = [];
        const failedUids: number[] = [];
        let fallbackBodyCount = 0;
        let lastAttemptedUid: bigint | null = null;
        let stoppedEarlyForBudget = false;

        for (let offset = 0; offset < selected.length; offset += UID_FETCH_CHUNK_SIZE) {
          signal.throwIfAborted();
          if (offset > 0 && Date.now() >= softDeadlineMs) {
            stoppedEarlyForBudget = true;
            hasMore = true;
            break;
          }
          const chunk = selected.slice(offset, offset + UID_FETCH_CHUNK_SIZE);
          const uidSet = chunk.map((entry) => String(entry.uid)).join(',');
          if (options?.sentHeadersOnly) {
            const headers = new Map<number, Buffer>();
            for await (const msg of client.fetch(uidSet, { uid: true, headers: SENT_HEADER_FIELDS }, { uid: true })) {
              signal.throwIfAborted();
              if (Buffer.isBuffer(msg.headers) && msg.headers.length > 0 && msg.headers.length <= MAX_RAW_EMAIL_BYTES) {
                headers.set(msg.uid, msg.headers);
              }
            }
            for (const entry of chunk) {
              lastAttemptedUid = BigInt(entry.uid);
              const raw = headers.get(entry.uid);
              if (raw) messages.push({ uid: entry.uid, uidValidity, folder, raw });
              else failedUids.push(entry.uid);
            }
            continue;
          }
          const fetchedByUid = new Map<number, { source?: Buffer; size?: number }>();

          try {
            for await (const msg of client.fetch(
              uidSet,
              { uid: true, size: true, source: { maxLength: MAX_RAW_EMAIL_BYTES + 1 } },
              { uid: true },
            )) {
              if (signal.aborted) break;
              if (typeof msg.uid !== 'number') continue;
              fetchedByUid.set(msg.uid, {
                source: Buffer.isBuffer(msg.source) && msg.source.length > 0 ? msg.source : undefined,
                size: typeof msg.size === 'number' ? msg.size : undefined,
              });
            }
          } catch (err) {
            if (signal.aborted || !isImapRefusalError(err)) throw err;
            // 部分邮局（如 Coremail/163）可能拒绝 partial BODY.PEEK[]<0.N>，回落逐封有界完整拉取。
          }

          for (const entry of chunk) {
            signal.throwIfAborted();
            if ((messages.length > 0 || failedUids.length > 0) && Date.now() >= softDeadlineMs) {
              stoppedEarlyForBudget = true;
              hasMore = true;
              break;
            }
            lastAttemptedUid = BigInt(entry.uid);
            const fetched = fetchedByUid.get(entry.uid);
            const partialSize = fetched?.size ?? entry.size;
            if (
              fetched?.source &&
              (partialSize === undefined ||
                (partialSize <= MAX_RAW_EMAIL_BYTES
                  ? fetched.source.length === partialSize
                  : fetched.source.length >= MAX_RAW_EMAIL_BYTES))
            ) {
              const isTruncated =
                fetched.source.length > MAX_RAW_EMAIL_BYTES ||
                (partialSize !== undefined
                  ? partialSize > MAX_RAW_EMAIL_BYTES || fetched.source.length < partialSize
                  : fetched.source.length >= MAX_RAW_EMAIL_BYTES);
              if (!isTruncated) {
                messages.push({
                  uid: entry.uid,
                  uidValidity,
                  folder,
                  raw: fetched.source,
                });
                continue;
              }

              // B-R07：超过 256KiB 但在受控 2MiB 合规复核上限内的长信，做一次有界全文拉取以完整识别尾部退订；
              // 绝不做无界下载；超过 2MiB 或无法可靠获取完整字节时保留 256KiB 前缀并标 truncated=true 进入可恢复待核。
              let extendedRaw: Buffer | undefined;
              let extendedFullSize: number | undefined;
              if (
                partialSize !== undefined &&
                partialSize > MAX_RAW_EMAIL_BYTES &&
                partialSize <= MAX_FULL_REVIEW_EMAIL_BYTES
              ) {
                let ext: { uid?: number; size?: number; source?: Buffer } | false = false;
                try {
                  ext = await client.fetchOne(
                    entry.uid,
                    { uid: true, size: true, source: { maxLength: MAX_FULL_REVIEW_EMAIL_BYTES + 1 } },
                    { uid: true },
                  );
                } catch (err) {
                  if (signal.aborted || !isImapRefusalError(err)) throw err;
                }
                const confirmedSize = ext && typeof ext.size === 'number' ? ext.size : partialSize;
                if (
                  ext &&
                  ext.uid === entry.uid &&
                  Buffer.isBuffer(ext.source) &&
                  ext.source.length > 0 &&
                  confirmedSize <= MAX_FULL_REVIEW_EMAIL_BYTES &&
                  ext.source.length === confirmedSize
                ) {
                  extendedRaw = ext.source;
                  extendedFullSize = confirmedSize;
                }
              }

              if (extendedRaw) {
                messages.push({
                  uid: entry.uid,
                  uidValidity,
                  folder,
                  raw: extendedRaw,
                  ...(extendedFullSize !== undefined ? { fullSize: extendedFullSize } : {}),
                });
              } else {
                const raw = fetched.source.length > MAX_RAW_EMAIL_BYTES
                  ? fetched.source.subarray(0, MAX_RAW_EMAIL_BYTES)
                  : fetched.source;
                messages.push({
                  uid: entry.uid,
                  uidValidity,
                  folder,
                  raw,
                  truncated: true,
                  ...(partialSize !== undefined ? { fullSize: partialSize } : {}),
                });
              }
              continue;
            }

            // 回落完整正文拉取前必须确认精确 RFC822.SIZE 且不超上限；绝不无界下载，也绝不以仅含头部的残缺字节入库。
            let trustedSize = fetched?.size ?? entry.size;
            if (trustedSize === undefined) {
              try {
                const sizeMeta = await client.fetchOne(
                  entry.uid,
                  { uid: true, size: true },
                  { uid: true },
                );
                if (sizeMeta && sizeMeta.uid === entry.uid && typeof sizeMeta.size === 'number') {
                  trustedSize = sizeMeta.size;
                }
              } catch (err) {
                if (signal.aborted || !isImapRefusalError(err)) throw err;
              }
            }

            let raw: Buffer | undefined;
            let fallbackTruncated = false;
            let fallbackFullSize: number | undefined;
            if (typeof trustedSize === 'number' && trustedSize >= 0 && trustedSize <= MAX_FULL_FALLBACK_BYTES) {
              try {
                // 仅使用有界 maxLength 逐封重试，严禁回退无界 source: true。
                const full = await client.fetchOne(
                  entry.uid,
                  { uid: true, size: true, source: { maxLength: MAX_FULL_REVIEW_EMAIL_BYTES + 1 } },
                  { uid: true },
                );
                const confirmedSize = full && typeof full.size === 'number' ? full.size : trustedSize;
                if (
                  full &&
                  full.uid === entry.uid &&
                  confirmedSize === trustedSize &&
                  Buffer.isBuffer(full.source) &&
                  full.source.length === trustedSize &&
                  full.source.length > 0
                ) {
                  fallbackTruncated =
                    confirmedSize > MAX_FULL_REVIEW_EMAIL_BYTES ||
                    full.source.length > MAX_FULL_REVIEW_EMAIL_BYTES;
                  fallbackFullSize = confirmedSize;
                  raw = full.source.length > MAX_FULL_REVIEW_EMAIL_BYTES
                    ? full.source.subarray(0, MAX_FULL_REVIEW_EMAIL_BYTES)
                    : full.source;
                  fallbackBodyCount += 1;
                }
              } catch (err) {
                if (signal.aborted || !isImapRefusalError(err)) throw err;
              }
            }

            if (raw) {
              messages.push({
                uid: entry.uid,
                uidValidity,
                folder,
                raw,
                ...(fallbackTruncated ? { truncated: true } : {}),
                ...(fallbackFullSize !== undefined && (fallbackTruncated || fallbackFullSize > MAX_RAW_EMAIL_BYTES)
                  ? { fullSize: fallbackFullSize }
                  : {}),
              });
            } else {
              failedUids.push(entry.uid);
            }
          }
          if (stoppedEarlyForBudget) break;
        }

        messages.sort((a, b) => a.uid - b.uid);
        const scanHighUid = lastAttemptedUid !== null
          ? hasMore
            ? lastAttemptedUid
            : maxScannedUid > lastAttemptedUid
              ? maxScannedUid
              : lastAttemptedUid
          // 无目标信件时也需越过完整扫描的空窗口，否则稀疏 UID 每轮都从同一位置超时。
          : maxScannedUid;

        return {
          folder,
          uidValidity,
          exists,
          mode,
          messages,
          scanHighUid,
          ...(sentThroughUid !== undefined ? { sentThroughUid } : {}),
          retryAnchorUid,
          retryCursorSince: activeCursorSince,
          activeCursorSince: hasMore || failedUids.length > 0 ? activeCursorSince : null,
          hasMore,
          fallbackBodyCount,
          failedUids,
        };
      },
      { ...options, readOnly: true },
    );
  }

  async fetchOriginal(
    uid: number,
    credentials: OutreachImapCredentials,
    options: OutreachImapCallOptions,
  ): Promise<OutreachImapMessage | null> {
    const maxBytes = Math.min(
      Math.max(options.maxBytes ?? MAX_RAW_EMAIL_BYTES, MAX_RAW_EMAIL_BYTES),
      MAX_FULL_REVIEW_EMAIL_BYTES,
    );
    return this.withClient(credentials, async (client) => {
      const mailbox = client.mailbox;
      if (!mailbox || !validMailboxGeneration(mailbox.uidValidity) || mailbox.uidValidity !== options.expectedUidValidity) return null;
      let message: { uid?: number; size?: number; source?: Buffer } | false = false;
      try {
        message = await client.fetchOne(uid, {
          uid: true, size: true, source: { maxLength: maxBytes + 1 },
        }, { uid: true });
      } catch (err) {
        if (!isImapRefusalError(err)) throw err;
      }
      // B-R07：有界 source.maxLength 被拒绝（NO/false）或无有效字节时直接返回 null（不可用），严禁回退无界 source: true。
      if (!message || message.uid !== uid || !Buffer.isBuffer(message.source)) {
        return null;
      }
      const effectiveSize = typeof message.size === 'number' ? message.size : undefined;
      // S-98：默认 256KiB 预览若原信更大，保留前 maxBytes 字节并标记 truncated=true，供受控完整复核（最高 2MiB）。
      const exceedsLimit =
        message.source.length > maxBytes || (effectiveSize !== undefined && effectiveSize > maxBytes);
      if (!exceedsLimit && effectiveSize !== undefined && message.source.length !== effectiveSize) {
        return null;
      }
      const raw = message.source.length > maxBytes ? message.source.subarray(0, maxBytes) : message.source;
      return {
        uid,
        uidValidity: mailbox.uidValidity,
        folder: canonicalImapFolder(mailbox.path),
        raw,
        ...(exceedsLimit ? { truncated: true, ...(effectiveSize !== undefined ? { fullSize: effectiveSize } : {}) } : {}),
      };
    }, { ...options, readOnly: true });
  }

  async markSeen(
    _account: string,
    uid: number,
    credentials?: OutreachImapCredentials,
    options?: OutreachImapCallOptions,
  ): Promise<void> {
    await this.withClient(
      credentials,
      async (client) => {
        const mailbox = client.mailbox;
        if (!mailbox || !validMailboxGeneration(mailbox.uidValidity) || mailbox.uidValidity !== options?.expectedUidValidity || mailbox.path !== options?.expectedFolder) {
          throw new Error('IMAP_MAILBOX_GENERATION_CHANGED');
        }
        if (!await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true })) {
          throw new Error('IMAP_SEEN_NOT_CONFIRMED');
        }
      },
      options,
    );
  }

  async testConnection(
    credentials: OutreachImapCredentials,
    options?: OutreachImapCallOptions,
  ): Promise<{ ok: true; latencyMs: number }> {
    const startedAt = Date.now();
    await this.withClient(credentials, async () => undefined, options);
    return { ok: true, latencyMs: Date.now() - startedAt };
  }
}

export interface ImapPollSummary {
  processed: number;
  duplicates: number;
  unmatched: number;
  errors: number;
}

export interface WorkspaceImapSyncSummary extends ImapPollSummary {
  enabled: boolean;
  mailboxesChecked: number;
  skippedCooldown: number;
  skippedInFlight: number;
  skippedBackoff: number;
  lastPolledAt: string | null;
}

interface ActiveByoImapRow {
  id?: string;
  ownership_version?: number;
  lease?: ImapMailboxLease;
  principal?: FollowupServiceActor<'imap_ingest'>;
  workspace_id: string;
  address: string;
  auth_mode?: string;
  imap_host?: string | null;
  imap_port?: number | null;
  imap_secure?: boolean | null;
  imap_mailbox?: string | null;
  credentials_ciphertext?: string | null;
  oauth_token_expires_at?: Date | null;
  imap_consecutive_failures?: number | null;
  imap_backoff_until?: Date | string | null;
  imap_uid_validity?: bigint | number | string | null;
  imap_last_uid?: bigint | number | string | null;
  imap_cursor_folder?: string | null;
  imap_cursor_since?: Date | string | null;
  imap_last_polled_at?: Date | string | null;
}

const DEFAULT_LEASE_TTL_MS = 60_000;

/**
 * 多租户高并发弹性 IMAP 入站轮询器（M9-PR2 + Wave 3 I3 + UID 增量同步）：
 * - PostgreSQL `FOR UPDATE SKIP LOCKED` 事务级租约认领（PgBouncer transaction pooling 安全，无会话锁）；
 * - 共享有界并发预算（默认 20，后台轮询与手动刷新共用进程内信号量，且按工作空间合并并发手动请求）；
 * - 单信箱 15s 硬超时 + 软时间预算 + AbortController + socket 强制清理；
 * - 隔离 BYO 信箱采用只读 EXAMINE + UID 水位增量拉取，不依赖也不篡改用户邮箱的 \Seen 标志；
 * - 历史共享全局信箱保留 UNSEEN + markSeen 兼容通道与防跨租户吞信守卫。
 */
@Injectable()
export class OutreachImapPoller implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutreachImapPoller.name);
  private readonly backoff = new MailboxBackoffTracker();
  private readonly workspaceSyncInFlight = new Map<string, Promise<WorkspaceImapSyncSummary>>();
  private activeMailboxSlots = 0;
  private readonly slotWaiters: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ingest: OutreachIngestService,
    @Inject(OUTREACH_IMAP_CLIENT) private readonly client: OutreachImapClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional() private readonly oauth?: OutreachOAuthService,
    @Optional() private readonly principals?: FollowupServicePrincipals,
    @Optional() private readonly mailLinks?: FollowupMailLinksService,
  ) {}

  onModuleInit(): void {
    if (recoveryConfigured()) return;
    if (!this.config.OUTREACH_IMAP_ENABLED) return;
    this.timer = setInterval(() => {
      void this.pollOnce().catch(() => undefined);
    }, this.config.OUTREACH_IMAP_POLL_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 测试或运维观测用：读取当前内存退避条目。 */
  getBackoffState(mailboxKey: string) {
    return this.backoff.get(mailboxKey);
  }

  private concurrency(): number {
    return clampConcurrency(this.config.OUTREACH_IMAP_CONCURRENCY, DEFAULT_OUTREACH_CONCURRENCY);
  }

  private mailboxTimeoutMs(): number {
    return resolveRuntimeTimeoutMs(
      this.config.OUTREACH_MAILBOX_TIMEOUT_MS,
      DEFAULT_OUTREACH_MAILBOX_TIMEOUT_MS,
    );
  }

  private leaseTtlMs(): number {
    const configured = this.config.OUTREACH_IMAP_LEASE_TTL_MS;
    const minLease = Math.max(15_000, this.mailboxTimeoutMs() * 2);
    if (typeof configured === 'number' && Number.isFinite(configured)) {
      return Math.min(600_000, Math.max(minLease, Math.trunc(configured)));
    }
    return Math.max(DEFAULT_LEASE_TTL_MS, minLease);
  }

  private backoffBaseMs(): number {
    const raw = this.config.OUTREACH_IMAP_BACKOFF_BASE_MS;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 100
      ? Math.trunc(raw)
      : DEFAULT_OUTREACH_BACKOFF_BASE_MS;
  }

  private backoffMaxMs(): number {
    const raw = this.config.OUTREACH_IMAP_BACKOFF_MAX_MS;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= this.backoffBaseMs()
      ? Math.trunc(raw)
      : DEFAULT_OUTREACH_BACKOFF_MAX_MS;
  }

  private backgroundMinPollGapMs(): number {
    const interval = this.config.OUTREACH_IMAP_POLL_INTERVAL_MS;
    if (typeof interval === 'number' && Number.isFinite(interval) && interval > 0) {
      return Math.max(5_000, Math.floor(interval * 0.8));
    }
    return 24_000;
  }

  private manualSyncCooldownMs(): number {
    const raw = this.config.OUTREACH_IMAP_MANUAL_SYNC_COOLDOWN_MS;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 3_000
      ? Math.trunc(raw)
      : DEFAULT_MANUAL_SYNC_COOLDOWN_MS;
  }

  private mailboxKey(row: ActiveByoImapRow): string {
    return row.id ? `id:${row.id}` : `${row.workspace_id}:${row.address.toLowerCase()}`;
  }

  async readReplyBody(
    workspaceId: string,
    replyId: string,
    options?: { includeEmptyBodySubject?: boolean; full?: boolean },
    reader?: MailboxReader,
  ): Promise<ReplyPreview> {
    const result = await this.readReply(workspaceId, replyId, options, undefined, reader);
    return 'parsed' in result ? { format: 'unavailable', body: null } : result;
  }

  async readReplyOriginal(workspaceId: string, replyId: string, imapReader: ManualReplyImapReader, reader?: MailboxReader) {
    if (!imapReader) return null;
    const result = await this.readReply(workspaceId, replyId, { full: true }, imapReader, reader);
    return 'parsed' in result ? result : null;
  }

  /** Formal original MIME read reusing BYO IMAP credentials, timeout, UID/UIDVALIDITY, Message-ID and retention checks. */
  async readFormalReplyOriginal(workspaceId: string, replyId: string, reader?: MailboxReader): Promise<ReplyOriginal | null> {
    const result = await this.readReply(workspaceId, replyId, { full: true, wantOriginal: true }, undefined, reader);
    return 'parsed' in result ? result : null;
  }

  private async readReply(
    workspaceId: string,
    replyId: string,
    options?: { includeEmptyBodySubject?: boolean; full?: boolean; wantOriginal?: boolean },
    original?: ManualReplyImapReader,
    reader?: MailboxReader,
  ): Promise<ReplyPreview | ReplyOriginal> {
    const wantOriginal = Boolean(original || options?.wantOriginal);
    const managed = mailboxOwnershipEnabled(this.config);
    const issuedAt = new Date();
    const { reply, authorized } = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      let scope: Prisma.OutreachReplyWhereInput | undefined;
      if (!managed && await hasClassifiedMailboxes(tx, workspaceId)) throw mailboxDenied();
      if (managed) {
        if (!reader) throw mailboxDenied();
        if ('binding' in reader) {
          if (!wantOriginal || reader.binding?.workspaceId !== workspaceId) throw mailboxDenied();
          scope = { followupMessage: { is: { mailboxId: reader.binding.mailboxId } } };
        } else {
          if (reader.workspaceId !== workspaceId) throw mailboxDenied();
          const access = await mailboxReadScope(tx, reader, this.config);
          if (!access) throw mailboxDenied();
          scope = access.reply;
        }
      }
      const reply = await tx.outreachReply.findFirst({
        where: { workspaceId, id: replyId, ...(scope && { AND: [scope] }) },
        select: {
          snippet: true,
          sourceMailbox: true,
          followupMessage: { select: {
            id: true, threadId: true, direction: true, mailboxId: true, mailboxScope: true, messageKey: true,
            folderKey: true, uid: true, uidValidity: true, erasedAt: true, erasureHoldAt: true, retentionUntil: true,
          } },
        },
      });
      const id = reply?.followupMessage?.mailboxId;
      const authorized = managed && id
        ? await requireMailboxRead(tx, workspaceId, id, reader, undefined, false, issuedAt) : null;
      return { reply, authorized };
    }, { requireTopLevel: managed });
    if (!reply) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '回信记录不存在' } });
    const unavailable = { format: 'unavailable', body: null } as const;
    const source = reply.followupMessage;
    if (source?.erasedAt || source?.erasureHoldAt) return unavailable;
    if (managed && source && (source.direction !== 'inbound' ||
        source.mailboxScope !== (source.mailboxId ? 'mailbox:' + source.mailboxId : 'manual') ||
        (authorized && reply.sourceMailbox && reply.sourceMailbox.toLowerCase() !== authorized.address.toLowerCase()) ||
        (source.retentionUntil && source.retentionUntil.getTime() <= Date.now()))) return unavailable;

    if (wantOriginal && (!source?.threadId || (source.retentionUntil && source.retentionUntil.getTime() <= Date.now()))) {
      return unavailable;
    }
    if (!source?.mailboxId || source.mailboxScope !== 'mailbox:' + source.mailboxId ||
      source.direction !== 'inbound' || !source.folderKey || !source.uid || !source.uidValidity ||
      (!original && !this.client.fetchOriginal) || !this.mailLinks) {
      if (wantOriginal) return unavailable;
      return reply.snippet ? { format: 'excerpt', body: reply.snippet } : unavailable;
    }
    const { mailboxId, threadId } = source;
    const identity = {
      id: source.id, workspaceId, replyId, mailboxId, mailboxScope: source.mailboxScope,
      direction: source.direction, messageKey: source.messageKey, folderKey: source.folderKey,
      uid: source.uid, uidValidity: source.uidValidity, erasedAt: null, erasureHoldAt: null,
    };
    const recheck = async (tx: Prisma.TransactionClient) => {
      if (!managed && await hasClassifiedMailboxes(tx, workspaceId)) throw mailboxDenied();
      if (!authorized) return;
      const current = await requireMailboxRead(tx, workspaceId, mailboxId, reader, authorized.ownershipVersion, false, issuedAt);
      if (current.address !== authorized.address || current.imapMailbox !== authorized.imapMailbox) throw mailboxChanged();
    };
    const retainedSource = () => ({
      ...identity,
      ...(managed && { threadId, reply: { is: { sourceMailbox: reply.sourceMailbox } } }),
      ...((managed || wantOriginal) && { OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }] }),
    });
    // IMAP 等待期间回信可能被清理、解除绑定或替换。失败路径也只返回当前仍可读的节选。
    const currentExcerpt = async () => {
      if (wantOriginal || !reply.snippet) return unavailable;
      try {
        const row = await this.prisma.withWorkspace(workspaceId, async (tx) => {
          await recheck(tx);
          return tx.outreachReply.findFirst({
            where: { id: replyId, workspaceId, followupMessage: { is: retainedSource() } },
            select: { snippet: true },
          });
        });
        return row?.snippet ? { format: 'excerpt' as const, body: row.snippet } : unavailable;
      } catch {
        return unavailable;
      }
    };
    const mailbox = authorized ?? await this.prisma.withWorkspace(workspaceId, (tx) => tx.outreachMailbox.findFirst({
      where: { workspaceId, id: mailboxId, state: 'ACTIVE', kind: null },
      select: {
        id: true, address: true, imapHost: true, imapPort: true, imapSecure: true,
        imapMailbox: true, credentialsCiphertext: true,
      },
    }));
    if (!mailbox) return currentExcerpt();
    const retained = () => this.prisma.withWorkspace(workspaceId, async (tx) => {
      await recheck(tx);
      return tx.followupMessage.findFirst({
        where: {
          ...retainedSource(),
          mailbox: { is: { state: 'ACTIVE', address: mailbox.address, imapMailbox: mailbox.imapMailbox } },
        },
        select: { id: true },
      });
    });
    const uid = Number(source.uid);
    const expected = {
      mailboxId, accountAddress: mailbox.address, folder: mailbox.imapMailbox || 'INBOX',
      uidValidity: source.uidValidity, uid,
    };
    // B-R07：待核原件核查（includeEmptyBodySubject=true，仅由 OutreachRecipientReviewService.original 调用）
    // 强制启用有界完整复核（2MiB / 完整 MIME 深度），且若原件仍被截断、不完整或不可读，必须返回 unavailable 阻止前缀放行 dismiss。
    const requireFullOriginal = options?.includeEmptyBodySubject === true;
    const isFullReview = options?.full === true || requireFullOriginal;
    const maxBytes = isFullReview ? MAX_FULL_REVIEW_EMAIL_BYTES : MAX_RAW_EMAIL_BYTES;
    try {
      const folder = this.mailLinks.keys(workspaceId, null, '', [], null, expected);
      if (!folder.folderKeys.includes(source.folderKey)) return requireFullOriginal ? unavailable : currentExcerpt();
      const message = await runWithHardTimeout(this.mailboxTimeoutMs(), async (signal) => {
        if (!managed && !(await retained())) return null;
        if (original) return original.fetchOriginal({
          workspaceId, mailboxId, folder: expected.folder, uid, uidValidity: expected.uidValidity, signal, maxBytes,
        });
        const credentials = await this.resolveByoCredentials({
          id: mailboxId, workspace_id: workspaceId, address: mailbox.address,
          imap_host: mailbox.imapHost, imap_port: mailbox.imapPort, imap_secure: mailbox.imapSecure,
          imap_mailbox: mailbox.imapMailbox, credentials_ciphertext: mailbox.credentialsCiphertext,
          ownership_version: authorized?.ownershipVersion,
        });
        if (!credentials || signal.aborted) return null;
        // An OAuth refresh can outlive the message, the old workspace mode or the session.
        if (!await retained()) return null;
        signal.throwIfAborted();
        return this.client.fetchOriginal!(uid, credentials, {
          signal,
          timeoutMs: this.mailboxTimeoutMs(),
          expectedUidValidity: source.uidValidity!,
          maxBytes,
        });
      }, { label: 'IMAP reply preview' });
      if (!message) return requireFullOriginal ? unavailable : currentExcerpt();
      const parsed = parseEmail(message.raw, {
        maxBytes,
        ...(isFullReview ? { maxMimeDepth: MAX_FULL_REVIEW_MIME_DEPTH } : {}),
      });
      const keys = this.mailLinks.keys(workspaceId, parsed.messageId, message.raw, [], null, {
        ...expected, folder: message.folder, uidValidity: message.uidValidity, uid: message.uid,
      });
      // S-98：若原信无 Message-ID 且入库时按 256KiB 截断，完整复核同时比对 256KiB 前缀的指纹。
      const prefixKeys =
        message.raw.length > MAX_RAW_EMAIL_BYTES
          ? this.mailLinks.keys(workspaceId, parsed.messageId, message.raw.subarray(0, MAX_RAW_EMAIL_BYTES), [], null, {
              ...expected, folder: message.folder, uidValidity: message.uidValidity, uid: message.uid,
            })
          : null;
      const keyMatched =
        keys.messageKeys.includes(source.messageKey) ||
        Boolean(prefixKeys?.messageKeys.includes(source.messageKey));
      if (!keys.folderKeys.includes(source.folderKey) || !keyMatched ||
        keys.uid !== source.uid || keys.uidValidity !== source.uidValidity) {
        return requireFullOriginal ? unavailable : currentExcerpt();
      }

      if (!await retained()) return unavailable;
      const truncationReasons: EmailTruncationReason[] = [...(parsed.truncationReasons ?? [])];
      if (message.truncated && !truncationReasons.includes('bytes')) truncationReasons.unshift('bytes');
      const truncated = truncationReasons.length > 0;
      const incompleteSize =
        message.fullSize !== undefined && message.fullSize !== message.raw.length;
      if (wantOriginal) {
        if (threadId && !truncated && !incompleteSize) {
          return {
            parsed, identity, address: mailbox.address, threadId, imapMailbox: mailbox.imapMailbox,
            ...(authorized && { ownershipVersion: authorized.ownershipVersion }),
          };
        }
        return unavailable;
      }
      if (requireFullOriginal && (truncated || incompleteSize)) {
        return unavailable;
      }
      const meta = {
        ...(truncated ? { truncated: true, truncationReasons } : {}),
        ...(truncated && !isFullReview ? { canLoadFull: true } : {}),
        ...(isFullReview ? { fullReview: true } : {}),
      };
      if (parsed.htmlBody?.trim()) return { format: 'html', body: parsed.htmlBody, ...meta };
      if (parsed.textBody.trim()) return { format: 'text', body: parsed.textBody, ...meta };
      if (options?.includeEmptyBodySubject && parsed.subject?.trim()) {
        return { format: 'text', body: parsed.subject, ...meta };
      }
      return requireFullOriginal ? unavailable : currentExcerpt();
    } catch {
      return requireFullOriginal ? unavailable : currentExcerpt();
    }
  }

  private async resolveByoCredentials(
    row: ActiveByoImapRow,
  ): Promise<OutreachImapCredentials | undefined> {
    if (!row.imap_host || !row.credentials_ciphertext) return undefined;
    if (!this.crypto?.enabled) {
      throw new Error('PII_KEYRING_JSON 未配置，无法解密租户 IMAP 凭据');
    }
    const raw = this.crypto.decryptSecret(
      row.workspace_id,
      row.credentials_ciphertext,
      OUTREACH_PII_PURPOSE.MAILBOX_CREDENTIALS,
    );
    let bundle = JSON.parse(raw) as StoredMailboxCredentials;
    if (
      this.oauth &&
      row.id &&
      (bundle.authMode === 'oauth_google' || bundle.authMode === 'oauth_m365')
    ) {
      bundle = await this.oauth.refreshOAuthCredentialsIfNeeded(
        row.workspace_id, row.id, bundle, undefined,
        { ciphertext: row.credentials_ciphertext, ownershipVersion: row.ownership_version },
      );
    }
    return {
      host: row.imap_host,
      port: row.imap_port ?? 993,
      secure: row.imap_secure ?? true,
      mailbox: row.imap_mailbox || 'INBOX',
      authMode: bundle.authMode,
      user: bundle.imapUsername || bundle.username || row.address,
      password: bundle.imapPassword ?? bundle.password,
      accessToken: bundle.accessToken,
    };
  }

  private async withSharedConcurrencySlot<T>(fn: () => Promise<T>): Promise<T> {
    const limit = this.concurrency();
    if (this.activeMailboxSlots >= limit) {
      await new Promise<void>((resolve) => {
        this.slotWaiters.push(resolve);
      });
    }
    this.activeMailboxSlots += 1;
    try {
      return await fn();
    } finally {
      this.activeMailboxSlots -= 1;
      const next = this.slotWaiters.shift();
      if (next) next();
    }
  }

  private async legacyLeaseCurrent(
    tx: Prisma.TransactionClient, row: ActiveByoImapRow, token: string, now: Date,
  ): Promise<boolean> {
    if (!row.id) return false;
    if (await hasClassifiedMailboxes(tx, row.workspace_id)) {
      // A first binding can arrive during I/O. Give back only this unclassified
      // lease, without acknowledging messages or advancing the cursor/backoff.
      await tx.outreachMailbox.updateMany({
        where: {
          workspaceId: row.workspace_id, id: row.id, kind: null, ownershipVersion: 0,
          imapLeaseToken: token, imapLeaseUntil: { gt: now },
        },
        data: { imapLeaseToken: null, imapLeaseUntil: null },
      });
      return false;
    }
    const [lease] = await tx.$queryRaw<{ owned: boolean }[]>`SELECT public.app_check_byo_imap_lease(
      ${row.id}::uuid, ${token}::uuid, GREATEST(${now}::timestamptz, clock_timestamp())
    ) AS owned`;
    return lease?.owned === true;
  }

  private async checkLeaseOwned(row: ActiveByoImapRow, leaseToken: string, now: Date): Promise<boolean> {
    const mailboxId = row.id;
    if (mailboxOwnershipEnabled(this.config)) {
      const { principal, lease } = row;
      if (!principal || principal.workspaceId !== row.workspace_id || lease?.token !== leaseToken) return false;
      try {
        await this.prisma.withWorkspace(row.workspace_id, async (tx) => {
          await requireServiceActor(tx, principal, 'imap_ingest');
          await requireImapLease(tx, row.workspace_id, mailboxId, row.address, lease);
        }, { requireTopLevel: true });
        return true;
      } catch {
        return false;
      }
    }
    try {
      return await this.prisma.withWorkspace(row.workspace_id, (tx) =>
        this.legacyLeaseCurrent(tx, row, leaseToken, now),
      );
    } catch {
      return false;
    }
  }

  private async releaseMailboxLeaseTagged(
    row: ActiveByoImapRow,
    leaseToken: string,
    finishedAt: Date,
    success: boolean,
    backoffUntil: Date | null,
    errorCode: string | null,
    cursor?: { uidValidity: bigint; lastUid: bigint; folder: string; cursorSince: Date | null } | null,
  ): Promise<boolean> {
    const managed = mailboxOwnershipEnabled(this.config);
    if (!row.id) return !managed;
    const updateCursor = Boolean(cursor);
    try {
      if (typeof (this.prisma as { $queryRaw?: unknown }).$queryRaw === 'function') {
        const release = (db: Pick<Prisma.TransactionClient, '$queryRaw'>) => db.$queryRaw<Array<{ updated?: number | bigint }>>`
          SELECT public.app_release_byo_imap_mailbox_v2(
            ${row.id}::uuid,
            ${leaseToken}::uuid,
            ${finishedAt},
            ${success},
            ${backoffUntil},
            ${errorCode},
            ${updateCursor}::boolean,
            ${cursor ? cursor.uidValidity : null}::bigint,
            ${cursor ? cursor.lastUid : null}::bigint,
            ${cursor ? cursor.folder : null}::text,
            ${cursor ? cursor.cursorSince : null}::timestamptz
          ) AS updated
        `;
        const rows = await this.prisma.withWorkspace(row.workspace_id, async (tx) => {
          if (managed) {
            if (row.lease?.token !== leaseToken || (!row.principal && (success || updateCursor))) throw mailboxChanged();
            if (row.principal) await requireServiceActor(tx, row.principal, 'imap_ingest');
            await requireImapLease(tx, row.workspace_id, row.id, row.address, row.lease, true);
          } else if (!(await this.legacyLeaseCurrent(tx, row, leaseToken, finishedAt))) {
            return [{ updated: 0 }];
          }
          return release(tx);
        });
        if (Array.isArray(rows) && rows.length > 0 && rows[0]?.updated !== undefined) {
          const count = Number(rows[0].updated);
          if (count === 0) {
            this.logger.warn('IMAP_LEASE_LOST');
            return false;
          }
          return true;
        }
      }
      if (managed) return false;
      if (typeof (this.prisma as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await this.prisma.$executeRaw`
          SELECT public.app_release_byo_imap_mailbox_v2(
            ${row.id}::uuid,
            ${leaseToken}::uuid,
            ${finishedAt},
            ${success},
            ${backoffUntil},
            ${errorCode},
            ${updateCursor}::boolean,
            ${cursor ? cursor.uidValidity : null}::bigint,
            ${cursor ? cursor.lastUid : null}::bigint,
            ${cursor ? cursor.folder : null}::text,
            ${cursor ? cursor.cursorSince : null}::timestamptz
          )
        `;
      }
      return true;
    } catch {
      this.logger.warn('IMAP_LEASE_RELEASE_FAILED');
      return false;
    }
  }

  async pollOnce(now: Date = new Date()): Promise<ImapPollSummary> {
    const summary: ImapPollSummary = { processed: 0, duplicates: 0, unmatched: 0, errors: 0 };
    if (this.polling || this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED === false) return summary;
    this.polling = true;
    try {
      const concurrency = this.concurrency();
      const available = Math.max(1, concurrency - this.activeMailboxSlots);
      const claimLimit = Math.min(500, available);
      const leaseToken = randomUUID();
      const leaseUntil = new Date(now.getTime() + this.leaseTtlMs());
      const minPollBefore = new Date(now.getTime() - this.backgroundMinPollGapMs());
      const managed = mailboxOwnershipEnabled(this.config);
      const hasGlobalImapEnv = !managed && Boolean(this.config.OUTREACH_IMAP_HOST);

      // Both modes use the same claim ordering. In legacy mode the function
      // skips already-classified workspaces before taking a lease or a slot.
      const rows = await this.prisma.$queryRaw<ActiveByoImapRow[]>`
        SELECT id, workspace_id, address, auth_mode, imap_host, imap_port, imap_secure, imap_mailbox,
          credentials_ciphertext, oauth_token_expires_at, imap_consecutive_failures, imap_backoff_until,
          imap_uid_validity, imap_last_uid, imap_cursor_folder, imap_cursor_since, imap_last_polled_at,
          ownership_version
        FROM public.app_claim_byo_imap_mailboxes_v3(
          ${claimLimit}::integer, ${now}, ${leaseToken}::uuid, ${leaseUntil}, ${minPollBefore},
          ${managed}::boolean, ${hasGlobalImapEnv}::boolean
        )
      `;

      const nowMs = now.getTime();
      const leaseUntilMs = leaseUntil.getTime();
      const timeoutMs = this.mailboxTimeoutMs();

      await runBoundedPool(rows, concurrency, async (row) => {
        await this.withSharedConcurrencySlot(() =>
          this.pollSingleMailbox({
            row,
            leaseToken,
            now,
            nowMs,
            leaseUntilMs,
            timeoutMs,
            hasGlobalImapEnv,
            summary,
            trigger: 'scheduled',
          }),
        );
      });

      return summary;
    } finally {
      this.polling = false;
    }
  }

  /**
   * 单工作空间手动触发增量同步（供「回复」页刷新按钮调用）：
   * - 开启按人用箱后，仅共用并发预算和数据库租约，不向另一个会话返回前一个人的结果；
   * - 复用 PostgreSQL FOR UPDATE SKIP LOCKED 租约与防抖冷却窗口（默认 10s），绝不打爆远端 IMAP；
   * - 仅操作当前租户工作空间，凭据解密全程不出服务端。
   */
  async syncWorkspaceMailboxes(
    workspaceId: string,
    now: Date = new Date(),
    actor?: OutreachTenant,
  ): Promise<WorkspaceImapSyncSummary> {
    if (mailboxOwnershipEnabled(this.config)) {
      if (!actor || actor.workspaceId !== workspaceId) throw mailboxDenied();
      return this.runWorkspaceSync(workspaceId, now, actor);
    }
    const existing = this.workspaceSyncInFlight.get(workspaceId);
    if (existing) return existing;
    const task = this.runWorkspaceSync(workspaceId, now).finally(() => {
      if (this.workspaceSyncInFlight.get(workspaceId) === task) {
        this.workspaceSyncInFlight.delete(workspaceId);
      }
    });
    this.workspaceSyncInFlight.set(workspaceId, task);
    return task;
  }

  private async runWorkspaceSync(
    workspaceId: string,
    now: Date,
    actor?: OutreachTenant,
  ): Promise<WorkspaceImapSyncSummary> {
    const summary: WorkspaceImapSyncSummary = {
      enabled: Boolean(this.config.OUTREACH_IMAP_ENABLED && this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED !== false),
      mailboxesChecked: 0,
      skippedCooldown: 0,
      skippedInFlight: 0,
      skippedBackoff: 0,
      processed: 0,
      duplicates: 0,
      unmatched: 0,
      errors: 0,
      lastPolledAt: null,
    };
    if (!summary.enabled) return summary;

    const managed = mailboxOwnershipEnabled(this.config);
    const hasGlobalImapEnv = !managed && Boolean(this.config.OUTREACH_IMAP_HOST);
    const issuedAt = new Date();
    const nowMs = now.getTime();
    const cooldownMs = this.manualSyncCooldownMs();
    const minPollBefore = new Date(nowMs - cooldownMs);
    const leaseToken = randomUUID();
    const leaseUntil = new Date(nowMs + this.leaseTtlMs());
    const claimLimit = Math.min(20, this.concurrency());

    const { eligible, claimed } = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      if (!managed && await hasClassifiedMailboxes(tx, workspaceId)) throw mailboxDenied();
      const scope = managed && actor ? await mailboxReadScope(tx, actor, this.config) : null;
      if (managed && !scope) throw mailboxDenied();
      const eligibleRows = await tx.outreachMailbox.findMany({
        where: {
          workspaceId,
          state: 'ACTIVE',
          ...(scope && { id: { in: scope.ids } }),
          ...(hasGlobalImapEnv
            ? {
                OR: [
                  { imapHost: { not: null }, credentialsCiphertext: { not: null } },
                  { credentialsCiphertext: null },
                ],
              }
            : { imapHost: { not: null }, credentialsCiphertext: { not: null } }),
        },
        select: {
          id: true,
          ...(scope && { ownershipVersion: true }),
          imapLeaseToken: true,
          imapLeaseUntil: true,
          imapBackoffUntil: true,
          imapLastPolledAt: true,
        },
      });

      // The legacy workspace function claims before filtering. Constrain the
      // candidates by both id and version before SKIP LOCKED and LIMIT instead.
      if (scope && !eligibleRows.length) return { eligible: eligibleRows, claimed: [] as ActiveByoImapRow[] };
      const claimedRows = scope ? await tx.$queryRaw<ActiveByoImapRow[]>`
        WITH due AS (
          SELECT m.id FROM public.outreach_mailbox m
          JOIN public.workspace w ON w.id = m.workspace_id
          JOIN unnest(${eligibleRows.map(row => row.id)}::uuid[],
                      ${eligibleRows.map(row => row.ownershipVersion)}::integer[]) AS allowed(id, version)
            ON (m.id, m.ownership_version) = (allowed.id, allowed.version)
          WHERE m.workspace_id = ${workspaceId}::uuid AND m.workspace_id = public.current_workspace_id()
            AND m.state = 'ACTIVE' AND w.status = 'ACTIVE' AND NOT m.management_paused
            AND m.credentials_ciphertext IS NOT NULL AND m.imap_host IS NOT NULL
            AND (m.imap_lease_token IS NULL OR m.imap_lease_until IS NULL OR m.imap_lease_until <= ${now})
            AND (m.imap_backoff_until IS NULL OR m.imap_backoff_until <= ${now})
            AND (m.imap_last_polled_at IS NULL OR m.imap_last_polled_at <= ${minPollBefore})
          ORDER BY COALESCE(m.imap_last_polled_at, '1970-01-01T00:00:00Z'::timestamptz), m.id
          LIMIT ${claimLimit}::integer FOR UPDATE OF m SKIP LOCKED
        )
        UPDATE public.outreach_mailbox m SET imap_lease_token = ${leaseToken}::uuid, imap_lease_until = ${leaseUntil}
        FROM due WHERE m.id = due.id AND m.workspace_id = ${workspaceId}::uuid
        RETURNING m.id, m.workspace_id, m.address, m.auth_mode, m.imap_host, m.imap_port,
          m.imap_secure, m.imap_mailbox, m.credentials_ciphertext, m.oauth_token_expires_at,
          m.imap_consecutive_failures, m.imap_backoff_until, m.imap_uid_validity, m.imap_last_uid,
          m.imap_cursor_folder, m.imap_cursor_since, m.imap_last_polled_at, m.ownership_version
      ` : await tx.$queryRaw<ActiveByoImapRow[]>`
        SELECT
          id, workspace_id, address, auth_mode, imap_host, imap_port,
          imap_secure, imap_mailbox, credentials_ciphertext, oauth_token_expires_at,
          imap_consecutive_failures, imap_backoff_until,
          imap_uid_validity, imap_last_uid, imap_cursor_folder, imap_cursor_since, imap_last_polled_at
        FROM public.app_claim_workspace_byo_imap_mailboxes(
          ${workspaceId}::uuid,
          ${claimLimit}::integer,
          ${now},
          ${leaseToken}::uuid,
          ${leaseUntil},
          ${minPollBefore},
          ${hasGlobalImapEnv}::boolean
        )
      `;

      // A concurrent first binding invalidates the legacy snapshot and its claims.
      // Throw inside the transaction so no ineligible lease can be committed.
      if (!managed && await hasClassifiedMailboxes(tx, workspaceId)) throw mailboxDenied();
      if (scope && claimedRows.some(row => row.workspace_id !== workspaceId ||
          !eligibleRows.some(box => box.id === row.id && box.ownershipVersion === row.ownership_version))) {
        throw mailboxChanged();
      }
      return { eligible: eligibleRows, claimed: claimedRows };
    }, { requireTopLevel: managed });

    const claimedIds = new Set(claimed.map((row) => row.id).filter(Boolean));
    let latestPolledMs = Number.NEGATIVE_INFINITY;
    for (const item of eligible) {
      if (item.imapLastPolledAt) {
        latestPolledMs = Math.max(latestPolledMs, item.imapLastPolledAt.getTime());
      }
      if (claimedIds.has(item.id)) continue;
      if (item.imapLeaseToken && item.imapLeaseUntil && item.imapLeaseUntil.getTime() > nowMs) {
        summary.skippedInFlight += 1;
      } else if (item.imapBackoffUntil && item.imapBackoffUntil.getTime() > nowMs) {
        summary.skippedBackoff += 1;
      } else if (item.imapLastPolledAt && item.imapLastPolledAt.getTime() > minPollBefore.getTime()) {
        summary.skippedCooldown += 1;
      } else {
        summary.skippedInFlight += 1;
      }
    }

    const timeoutMs = this.mailboxTimeoutMs();
    const leaseUntilMs = leaseUntil.getTime();
    const concurrency = Math.min(this.concurrency(), Math.max(1, claimed.length));
    await runBoundedPool(claimed, concurrency, async (row) => {
      await this.withSharedConcurrencySlot(() =>
        this.pollSingleMailbox({
          row,
          leaseToken,
          now,
          nowMs,
          leaseUntilMs,
          timeoutMs,
          hasGlobalImapEnv,
          summary,
          trigger: 'manual',
          requestedBy: actor,
          issuedAt,
        }),
      );
    });

    const eligibleIds = new Set(eligible.map((item) => item.id));
    summary.mailboxesChecked = claimed.filter((row) => !row.id || eligibleIds.has(row.id)).length;
    if (summary.mailboxesChecked > 0) {
      latestPolledMs = Math.max(latestPolledMs, Date.now());
    }
    summary.lastPolledAt = Number.isFinite(latestPolledMs)
      ? new Date(latestPolledMs).toISOString()
      : null;

    if (managed && actor) {
      await this.prisma.withWorkspace(workspaceId, async (tx) => {
        await requireMailboxActor(tx, actor, issuedAt);
        const current = await mailboxReadScope(tx, actor, this.config);
        if (!current) throw mailboxDenied();
        const visible = new Set(current.ids);
        if (eligible.some(box => !visible.has(box.id))) throw mailboxChanged();
        if (eligible.length) {
          const count = await tx.outreachMailbox.count({
            where: { workspaceId, OR: eligible.map(({ id, ownershipVersion }) => ({ id, ownershipVersion })) },
          });
          if (count !== eligible.length) throw mailboxChanged();
        }
      });
    }

    return summary;
  }

  private async pollSingleMailbox(params: {
    row: ActiveByoImapRow;
    leaseToken: string;
    now: Date;
    nowMs: number;
    leaseUntilMs: number;
    timeoutMs: number;
    hasGlobalImapEnv: boolean;
    summary: ImapPollSummary;
    trigger: 'scheduled' | 'manual';
    requestedBy?: OutreachTenant;
    issuedAt?: Date;
  }): Promise<void> {
    const {
      leaseToken,
      nowMs,
      leaseUntilMs,
      timeoutMs,
      hasGlobalImapEnv,
      summary,
      trigger,
    } = params;

    const managed = mailboxOwnershipEnabled(this.config);
    const row = managed ? { ...params.row } : params.row;
    const hasByoCreds = Boolean(row.credentials_ciphertext);
    const isIsolatedByo = hasByoCreds && Boolean(row.imap_host);
    if (managed) {
      if (!isIsolatedByo || !row.id || !row.ownership_version || !this.client.fetchIncremental ||
          (trigger === 'manual' && (!params.requestedBy || !params.issuedAt))) {
        summary.errors += 1;
        return;
      }
      row.lease = {
        workspaceId: row.workspace_id, mailboxId: row.id, address: row.address,
        token: leaseToken, ownershipVersion: row.ownership_version, inboxFolder: row.imap_mailbox || 'INBOX',
        requestedBy: params.requestedBy, issuedAt: params.issuedAt ?? params.now,
      };
    }

    // 关键安全边界：仅配置 SMTP 未配 IMAP 的 BYO 信箱绝不能回落平台共享 env IMAP，防止跨租户串信！
    if (hasByoCreds && !row.imap_host) {
      await this.releaseMailboxLeaseTagged(row, leaseToken, new Date(), true, null, null);
      return;
    }
    // 历史非 BYO 行仅在显式配置了平台全局 OUTREACH_IMAP_HOST 时走兼容通道
    if (!isIsolatedByo && !hasGlobalImapEnv) {
      await this.releaseMailboxLeaseTagged(row, leaseToken, new Date(), true, null, null);
      return;
    }

    const key = this.mailboxKey(row);
    const dbBackoffMs = row.imap_backoff_until
      ? new Date(row.imap_backoff_until).getTime()
      : Number.NaN;
    if ((row.imap_consecutive_failures ?? 0) === 0 && !Number.isFinite(dbBackoffMs)) {
      this.backoff.recordSuccess(key);
    }
    if (
      this.backoff.isInBackoff(key, nowMs) ||
      (Number.isFinite(dbBackoffMs) && dbBackoffMs > nowMs)
    ) {
      // 处于退避冷却期内：直接跳过，绝不调用 success=true 清除已有退避计数。
      return;
    }

    let actor;
    let principalError = 'FOLLOWUP_SERVICE_PRINCIPAL_REQUIRED';
    try {
      actor = await this.principals?.resolve(row.workspace_id, 'imap_ingest');
    } catch {
      // 单信箱身份查询失败也要释放租约并退避，不中断其他信箱的批次。
      principalError = 'FOLLOWUP_SERVICE_PRINCIPAL_UNAVAILABLE';
    }
    if (!actor) {
      summary.errors += 1;
      const errorCode = principalError;
      const finishedAt = new Date();
      await this.releaseMailboxLeaseTagged(row, leaseToken, finishedAt, false,
        new Date(finishedAt.getTime() + this.backoffBaseMs()), errorCode);
      return;
    }

    if (managed) row.principal = actor;
    if (!(await this.checkLeaseOwned(row, leaseToken, new Date()))) {
      summary.errors += 1;
      return;
    }
    let credentials: OutreachImapCredentials | undefined;
    if (isIsolatedByo) {
      try {
        credentials = await this.resolveByoCredentials(row);
      } catch (err) {
        const errorCode = safeImapErrorCode('IMAP_CRED', err);
        summary.errors += 1;
        if (managed && !(await this.checkLeaseOwned(row, leaseToken, new Date()))) return;
        const finishedAt = new Date();
        const backoffInfo = this.backoff.recordFailure(key, finishedAt.getTime(), errorCode, {
          previousFailures: row.imap_consecutive_failures ?? 0,
          baseMs: this.backoffBaseMs(),
          maxMs: this.backoffMaxMs(),
        });
        await this.releaseMailboxLeaseTagged(
          row,
          leaseToken,
          finishedAt,
          false,
          backoffInfo.backoffUntil,
          errorCode,
        );
        this.logger.warn(
          `BYO IMAP 凭据解密/续期失败 code=${errorCode} failures=${backoffInfo.consecutiveFailures} backoffMs=${backoffInfo.backoffMs}`,
        );
        return;
      }
    }

    if (isIsolatedByo && (!credentials || !(await this.checkLeaseOwned(row, leaseToken, new Date())))) {
      summary.errors += 1;
      return;
    }
    if (isIsolatedByo && credentials && this.client.fetchIncremental) {
      const cursor: OutreachImapCursor = {
        uidValidity: toBigIntOrNull(row.imap_uid_validity),
        lastUid: toBigIntOrNull(row.imap_last_uid),
        folder: row.imap_cursor_folder ?? null,
        cursorSince: toDateOrNull(row.imap_cursor_since ?? null),
      };
      let incResult: OutreachImapIncrementalResult;
      try {
        incResult = await runWithHardTimeout(
          timeoutMs,
          (signal) => this.client.fetchIncremental!(credentials, cursor, { signal, timeoutMs }),
          { label: `IMAP fetchIncremental workspace=${row.workspace_id}` },
        );
        if (managed && (!validMailboxGeneration(incResult.uidValidity) ||
            !incResult.folder || canonicalImapFolder(incResult.folder) !== canonicalImapFolder(credentials.mailbox) ||
            incResult.messages.some(message => message.uidValidity !== incResult.uidValidity ||
              !message.folder || canonicalImapFolder(message.folder) !== canonicalImapFolder(incResult.folder)))) {
          throw new Error('IMAP_MAILBOX_GENERATION_CHANGED');
        }
      } catch (err) {
        const errorCode = safeImapErrorCode('IMAP', err);
        summary.errors += 1;
        if (managed && !(await this.checkLeaseOwned(row, leaseToken, new Date()))) return;
        const finishedAt = new Date();
        const backoffInfo = this.backoff.recordFailure(key, finishedAt.getTime(), errorCode, {
          previousFailures: row.imap_consecutive_failures ?? 0,
          baseMs: this.backoffBaseMs(),
          maxMs: this.backoffMaxMs(),
        });
        await this.releaseMailboxLeaseTagged(
          row,
          leaseToken,
          finishedAt,
          false,
          backoffInfo.backoffUntil,
          errorCode,
        );
        this.logger.warn(
          `IMAP 增量拉取失败已退避 trigger=${trigger} code=${errorCode} failures=${backoffInfo.consecutiveFailures} backoffMs=${backoffInfo.backoffMs}`,
        );
        return;
      }

      // 入库前核对租约仍归属本次拉取且未过期（防止凭据/目录切换或慢拉取后写入旧目标记录）。
      const ingestStartNow = new Date();
      if (!(await this.checkLeaseOwned(row, leaseToken, ingestStartNow))) {
        summary.errors += 1;
        this.logger.warn('IMAP_LEASE_REVOKED_BEFORE_INGEST');
        return;
      }

      let messageFailures = incResult.failedUids.length;
      if (incResult.failedUids.length) {
        summary.errors += incResult.failedUids.length;
      }
      let firstFailedUid: bigint | null = incResult.failedUids.length
        ? BigInt(Math.min(...incResult.failedUids))
        : null;
      let contiguousCommittedUid: bigint | null = null;
      let stoppedForLeaseBudget = false;
      let leaseRevokedDuringIngest = false;
      let lastLeaseCheckMs = ingestStartNow.getTime();
      let boxProcessed = 0;
      let boxDuplicates = 0;
      let boxUnmatched = 0;

      for (const message of incResult.messages) {
        const loopNowMs = Date.now();
        if (loopNowMs >= leaseUntilMs - LEASE_SAFETY_MARGIN_MS) {
          stoppedForLeaseBudget = true;
          break;
        }
        if (loopNowMs - lastLeaseCheckMs >= LEASE_RECHECK_INTERVAL_MS) {
          if (!(await this.checkLeaseOwned(row, leaseToken, new Date(loopNowMs)))) {
            summary.errors += 1;
            leaseRevokedDuringIngest = true;
            this.logger.warn('IMAP_LEASE_REVOKED_DURING_INGEST');
            break;
          }
          lastLeaseCheckMs = loopNowMs;
        }
        const uidBig = BigInt(message.uid);
        try {
          if (!row.id) throw new Error('IMAP_MAILBOX_ID_REQUIRED');
          const result = await this.ingest.ingestMailbox(actor, message.raw, {
            mailboxId: row.id,
            accountAddress: row.address,
            folder: message.folder,
            uidValidity: message.uidValidity,
            uid: message.uid,
            ...(message.truncated
              ? { truncated: true, ...(message.fullSize !== undefined ? { fullSize: message.fullSize } : {}) }
              : {}),
          }, row.lease);
          if (result.outcome === 'DUPLICATE') {
            summary.duplicates += 1;
            boxDuplicates += 1;
          } else if (result.outcome === 'UNMATCHED') {
            summary.unmatched += 1;
            boxUnmatched += 1;
          } else {
            summary.processed += 1;
            boxProcessed += 1;
          }
          if (firstFailedUid === null || uidBig < firstFailedUid) {
            contiguousCommittedUid = uidBig;
          }
        } catch {
          summary.errors += 1;
          if (managed && !(await this.checkLeaseOwned(row, leaseToken, new Date()))) {
            leaseRevokedDuringIngest = true;
            break;
          }
          messageFailures += 1;
          if (firstFailedUid === null || uidBig < firstFailedUid) {
            firstFailedUid = uidBig;
          }
          this.logger.warn('IMAP_MESSAGE_NOT_ACKNOWLEDGED');
        }
      }

      if (leaseRevokedDuringIngest) return;

      const hasRemaining = incResult.hasMore || stoppedForLeaseBudget || firstFailedUid !== null;
      const nextCursorSince = hasRemaining
        ? incResult.activeCursorSince ?? incResult.retryCursorSince ?? null
        : null;
      let nextCursor: { uidValidity: bigint; lastUid: bigint; folder: string; cursorSince: Date | null } | null = null;

      if (firstFailedUid === null && !stoppedForLeaseBudget) {
        nextCursor = {
          uidValidity: incResult.uidValidity,
          lastUid: incResult.scanHighUid,
          folder: incResult.folder,
          cursorSince: nextCursorSince,
        };
      } else if (contiguousCommittedUid !== null) {
        nextCursor = {
          uidValidity: incResult.uidValidity,
          lastUid: contiguousCommittedUid,
          folder: incResult.folder,
          cursorSince: nextCursorSince,
        };
      } else if (incResult.retryAnchorUid !== null) {
        // 首次同步若首条目标 UID 即失败，持久化 retryAnchorUid（首条 UID - 1）与截止时间，
        // 确保后续重试走增量起点、永不因新信到达而被顶出尾部窗口。
        nextCursor = {
          uidValidity: incResult.uidValidity,
          lastUid: incResult.retryAnchorUid,
          folder: incResult.folder,
          cursorSince: nextCursorSince,
        };
      }

      if (
        trigger === 'manual' ||
        incResult.mode === 'initial' ||
        incResult.messages.length > 0 ||
        incResult.fallbackBodyCount > 0 ||
        messageFailures > 0 ||
        stoppedForLeaseBudget
      ) {
        this.logger.log(
          `IMAP sync trigger=${trigger} mode=${incResult.mode} exists=${incResult.exists} fetched=${incResult.messages.length} fallbackBody=${incResult.fallbackBodyCount} processed=${boxProcessed} duplicates=${boxDuplicates} unmatched=${boxUnmatched} failures=${messageFailures} hasMore=${hasRemaining}`,
        );
      }

      // 同一租约下的独立只读同步。已发失败不得改变收件游标、失败计数或退避策略。
      // 先处理收件积压，避免尚未登记的回信被已发匹配器判成无归属并越过。
      if (!hasRemaining && row.id && this.crypto && this.mailLinks) {
        if (!managed && !(await this.checkLeaseOwned(row, leaseToken, new Date()))) {
          summary.errors += 1;
          return;
        }
        try {
          await pollSentFolder({
            prisma: this.prisma, actor, mailboxId: row.id, address: row.address, leaseToken,
            lease: row.lease,
            deadline: leaseUntilMs - LEASE_SAFETY_MARGIN_MS, timeoutMs, credentials,
            crypto: this.crypto, mailLinks: this.mailLinks, importMessage: importSentMessage,
            fetch: this.client.fetchIncremental.bind(this.client),
          });
        } catch {
          summary.errors += 1;
          this.logger.warn('IMAP_SENT_SYNC_INCOMPLETE');
        }
      }

      const finishedAt = new Date();
      if (messageFailures > 0) {
        const errorCode = incResult.failedUids.length && messageFailures === incResult.failedUids.length
          ? 'IMAP_MESSAGE_BODY_UNAVAILABLE'
          : 'IMAP_MESSAGES_NOT_ACKNOWLEDGED';
        const retry = this.backoff.recordFailure(key, finishedAt.getTime(), errorCode, {
          previousFailures: row.imap_consecutive_failures ?? 0,
          baseMs: this.backoffBaseMs(),
          maxMs: this.backoffMaxMs(),
        });
        const released = await this.releaseMailboxLeaseTagged(
          row,
          leaseToken,
          finishedAt,
          false,
          retry.backoffUntil,
          errorCode,
          nextCursor,
        );
        if (managed && !released) return;
        try {
          await this.prisma.withWorkspace(row.workspace_id, async (tx) => {
            await requireServiceActor(tx, actor, 'imap_ingest');
            await recordServiceAudit(tx, actor, 'outreach.imap.partial_failure', row.id ?? row.workspace_id,
              errorCode, { failures: messageFailures, failedFetchCount: incResult.failedUids.length });
          });
        } catch {
          this.logger.warn('IMAP_PARTIAL_FAILURE_AUDIT_FAILED');
        }
        return;
      }

      if (await this.releaseMailboxLeaseTagged(row, leaseToken, finishedAt, true, null, null, nextCursor)) {
        this.backoff.recordSuccess(key);
      } else {
        summary.errors += 1;
      }
      return;
    }

    if (managed) return;
    // 兼容路径：历史共享全局信箱或未实现 fetchIncremental 的测试替身沿用 UNSEEN + markSeen。
    let messages: OutreachImapMessage[];
    try {
      messages = await runWithHardTimeout(
        timeoutMs,
        (signal) => this.client.fetchUnseen(row.address, credentials, { signal, timeoutMs }),
        { label: `IMAP fetchUnseen workspace=${row.workspace_id}` },
      );
    } catch (err) {
      const errorCode = safeImapErrorCode('IMAP', err);
      summary.errors += 1;
      const finishedAt = new Date();
      const backoffInfo = this.backoff.recordFailure(key, finishedAt.getTime(), errorCode, {
        previousFailures: row.imap_consecutive_failures ?? 0,
        baseMs: this.backoffBaseMs(),
        maxMs: this.backoffMaxMs(),
      });
      await this.releaseMailboxLeaseTagged(
        row,
        leaseToken,
        finishedAt,
        false,
        backoffInfo.backoffUntil,
        errorCode,
      );
      this.logger.warn(
        `IMAP 拉取失败已退避 code=${errorCode} failures=${backoffInfo.consecutiveFailures} backoffMs=${backoffInfo.backoffMs}`,
      );
      return;
    }

    if (!(await this.checkLeaseOwned(row, leaseToken, new Date()))) {
      summary.errors += 1;
      return;
    }
    let messageFailures = 0;
    for (const message of messages) {
      if (Date.now() >= leaseUntilMs - LEASE_SAFETY_MARGIN_MS) break;
      try {
        if (isIsolatedByo && !row.id) throw new Error('IMAP_MAILBOX_ID_REQUIRED');
        const result = await this.ingest.ingestMailbox(actor, message.raw, {
          mailboxId: isIsolatedByo ? row.id ?? null : null, accountAddress: row.address,
          folder: message.folder, uidValidity: message.uidValidity, uid: message.uid,
        });
        if (result.outcome === 'DUPLICATE') summary.duplicates += 1;
        else if (result.outcome === 'UNMATCHED') summary.unmatched += 1;
        else summary.processed += 1;

        // An unassigned shared-box message stays unread. A BYO pending receipt must have committed.
        if (result.outcome !== 'UNMATCHED' || result.messageId) {
          if (!(await this.checkLeaseOwned(row, leaseToken, new Date()))) {
            summary.errors += 1;
            return;
          }
          await runWithHardTimeout(
            timeoutMs,
            (signal) => this.client.markSeen(row.address, message.uid, credentials, {
              signal, timeoutMs, expectedUidValidity: message.uidValidity, expectedFolder: message.folder,
            }),
            { label: 'IMAP markSeen' },
          );
        }
      } catch {
        summary.errors += 1;
        messageFailures += 1;
        this.logger.warn('IMAP_MESSAGE_NOT_ACKNOWLEDGED');
      }
    }

    const finishedAt = new Date();
    if (messageFailures) {
      const errorCode = 'IMAP_MESSAGES_NOT_ACKNOWLEDGED';
      const retry = this.backoff.recordFailure(key, finishedAt.getTime(), errorCode, {
        previousFailures: row.imap_consecutive_failures ?? 0,
        baseMs: this.backoffBaseMs(), maxMs: this.backoffMaxMs(),
      });
      await this.releaseMailboxLeaseTagged(row, leaseToken, finishedAt, false, retry.backoffUntil, errorCode);
      try {
        await this.prisma.withWorkspace(row.workspace_id, async tx => {
          await requireServiceActor(tx, actor, 'imap_ingest');
          await recordServiceAudit(tx, actor, 'outreach.imap.partial_failure', row.id ?? row.workspace_id,
            errorCode, { failures: messageFailures });
        });
      } catch {
        this.logger.warn('IMAP_PARTIAL_FAILURE_AUDIT_FAILED');
      }
      return;
    }
    if (await this.releaseMailboxLeaseTagged(row, leaseToken, finishedAt, true, null, null)) {
      this.backoff.recordSuccess(key);
    } else {
      summary.errors += 1;
    }
  }
}
