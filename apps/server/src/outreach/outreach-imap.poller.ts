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
import { ImapFlow } from 'imapflow';
import { recordServiceAudit, requireServiceActor, FollowupServicePrincipals } from '../followup/service-principals.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { resolveAndAssertSafeMailHost, retryableMailConnectError } from './outreach-host-guard.js';
import { MAX_RAW_EMAIL_BYTES, parseEmail } from './outreach-email-ingest.js';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import { OutreachIngestService } from './outreach-ingest.service.js';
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

export interface OutreachImapMessage {
  uid: number;
  uidValidity: bigint;
  folder: string;
  /** 原始邮件字节（保留 charset，交给解析层按 Content-Type / RFC 2047 声明解码）。 */
  raw: Buffer;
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
        if (!mailbox || mailbox.uidValidity < 1n) throw new Error('IMAP_UIDVALIDITY_UNAVAILABLE');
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
      options,
    );
  }

  async fetchOriginal(
    uid: number,
    credentials: OutreachImapCredentials,
    options: OutreachImapCallOptions,
  ): Promise<OutreachImapMessage | null> {
    return this.withClient(credentials, async (client) => {
      const mailbox = client.mailbox;
      if (!mailbox || mailbox.uidValidity !== options.expectedUidValidity) return null;
      const message = await client.fetchOne(uid, {
        uid: true, size: true, source: { maxLength: MAX_RAW_EMAIL_BYTES + 1 },
      }, { uid: true });
      if (!message || message.uid !== uid || !message.source ||
        (message.size ?? message.source.length) > MAX_RAW_EMAIL_BYTES ||
        message.source.length > MAX_RAW_EMAIL_BYTES ||
        (message.size !== undefined && message.source.length < message.size)) return null;
      return { uid, uidValidity: mailbox.uidValidity, folder: mailbox.path, raw: message.source };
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
        if (!mailbox || mailbox.uidValidity !== options?.expectedUidValidity || mailbox.path !== options?.expectedFolder) {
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

interface ActiveByoImapRow {
  id?: string;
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
}

const DEFAULT_LEASE_TTL_MS = 60_000;

/**
 * 多租户高并发弹性 IMAP 入站轮询器（M9-PR2 + Wave 3 I3）：
 * - PostgreSQL `FOR UPDATE SKIP LOCKED` 事务级租约认领（PgBouncer transaction pooling 安全，无会话锁）；
 * - 有界并发池（默认 20，OUTREACH_IMAP_CONCURRENCY 可配且安全夹取）；
 * - 单信箱 15s 硬超时（OUTREACH_MAILBOX_TIMEOUT_MS）+ AbortController + socket 强制清理；
 * - 单信箱指数退避（imap_backoff_until + 本地退避表），1 个慢/挂死的海外 Exchange 绝不拖垮其余 499 租户；
 * - 隔离 BYO 信箱内所有已处理邮件（含 UNMATCHED）安全标 \Seen，历史共享全局信箱保留防跨租户吞信守卫。
 */
@Injectable()
export class OutreachImapPoller implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutreachImapPoller.name);
  private readonly backoff = new MailboxBackoffTracker();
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

  private mailboxKey(row: ActiveByoImapRow): string {
    return row.id ? `id:${row.id}` : `${row.workspace_id}:${row.address.toLowerCase()}`;
  }

  async readReplyBody(workspaceId: string, replyId: string, options?: { includeEmptyBodySubject?: boolean }): Promise<{
    format: 'text' | 'html' | 'excerpt' | 'unavailable';
    body: string | null;
  }> {
    const reply = await this.prisma.withWorkspace(workspaceId, (tx) => tx.outreachReply.findFirst({
      where: { workspaceId, id: replyId },
      select: {
        snippet: true,
        followupMessage: { select: {
          id: true, direction: true, mailboxId: true, mailboxScope: true, messageKey: true,
          folderKey: true, uid: true, uidValidity: true, erasedAt: true, erasureHoldAt: true,
        } },
      },
    }));
    if (!reply) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '回信记录不存在' } });
    const unavailable = { format: 'unavailable', body: null } as const;
    const source = reply.followupMessage;
    if (source?.erasedAt || source?.erasureHoldAt) return unavailable;
    const fallback = reply.snippet ? { format: 'excerpt' as const, body: reply.snippet } : unavailable;
    if (!source?.mailboxId || source.mailboxScope !== 'mailbox:' + source.mailboxId ||
      source.direction !== 'inbound' || !source.folderKey || !source.uid || !source.uidValidity ||
      !this.client.fetchOriginal || !this.mailLinks) return fallback;
    const mailboxId = source.mailboxId;
    const mailbox = await this.prisma.withWorkspace(workspaceId, (tx) => tx.outreachMailbox.findFirst({
      where: { workspaceId, id: mailboxId, state: 'ACTIVE' },
      select: {
        id: true, address: true, imapHost: true, imapPort: true, imapSecure: true,
        imapMailbox: true, credentialsCiphertext: true,
      },
    }));
    if (!mailbox) return fallback;
    const uid = Number(source.uid);
    const expected = {
      mailboxId, accountAddress: mailbox.address, folder: mailbox.imapMailbox || 'INBOX',
      uidValidity: source.uidValidity, uid,
    };
    try {
      const folder = this.mailLinks.keys(workspaceId, null, '', [], null, expected);
      if (!folder.folderKeys.includes(source.folderKey)) return fallback;
      const message = await runWithHardTimeout(this.mailboxTimeoutMs(), async (signal) => {
        const credentials = await this.resolveByoCredentials({
          id: mailboxId, workspace_id: workspaceId, address: mailbox.address,
          imap_host: mailbox.imapHost, imap_port: mailbox.imapPort, imap_secure: mailbox.imapSecure,
          imap_mailbox: mailbox.imapMailbox, credentials_ciphertext: mailbox.credentialsCiphertext,
        });
        if (!credentials || signal.aborted) return null;
        return this.client.fetchOriginal!(uid, credentials, {
          signal, timeoutMs: this.mailboxTimeoutMs(), expectedUidValidity: source.uidValidity!,
        });
      }, { label: 'IMAP reply preview' });
      if (!message) return fallback;
      const parsed = parseEmail(message.raw);
      const keys = this.mailLinks.keys(workspaceId, parsed.messageId, message.raw, [], null, {
        ...expected, folder: message.folder, uidValidity: message.uidValidity, uid: message.uid,
      });
      if (!keys.folderKeys.includes(source.folderKey) || !keys.messageKeys.includes(source.messageKey) ||
        keys.uid !== source.uid || keys.uidValidity !== source.uidValidity) return fallback;

      const retained = await this.prisma.withWorkspace(workspaceId, (tx) => tx.followupMessage.findFirst({
        where: {
          id: source.id, workspaceId, replyId, mailboxId,
          erasedAt: null, erasureHoldAt: null, mailbox: { is: { state: 'ACTIVE' } },
        },
        select: { id: true },
      }));
      if (!retained) return unavailable;
      if (parsed.htmlBody?.trim()) return { format: 'html', body: parsed.htmlBody };
      if (parsed.textBody.trim()) return { format: 'text', body: parsed.textBody };
      if (options?.includeEmptyBodySubject && parsed.subject?.trim()) return { format: 'text', body: parsed.subject };
      return fallback;
    } catch {
      return fallback;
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
      bundle = await this.oauth.refreshOAuthCredentialsIfNeeded(row.workspace_id, row.id, bundle);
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

  private async releaseMailboxLeaseTagged(
    row: ActiveByoImapRow,
    leaseToken: string,
    now: Date,
    success: boolean,
    backoffUntil: Date | null,
    errorMessage: string | null,
  ): Promise<void> {
    if (!row.id) return;
    if (typeof (this.prisma as { $executeRaw?: unknown }).$executeRaw !== 'function') return;
    try {
      await this.prisma.$executeRaw`
        SELECT public.app_release_byo_imap_mailbox(
          ${row.id}::uuid,
          ${leaseToken}::uuid,
          ${now},
          ${success},
          ${backoffUntil},
          ${errorMessage}
        )
      `;
    } catch {
      // 释放失败不掩盖主流程，租约会随 imap_lease_until 自动过期
    }
  }

  async pollOnce(now: Date = new Date()): Promise<ImapPollSummary> {
    const summary: ImapPollSummary = { processed: 0, duplicates: 0, unmatched: 0, errors: 0 };
    if (this.polling || this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED === false) return summary;
    this.polling = true;
    try {
      const concurrency = this.concurrency();
      const claimLimit = Math.min(500, Math.max(concurrency * 2, 40));
      const leaseToken = randomUUID();
      const leaseUntil = new Date(now.getTime() + this.leaseTtlMs());

      const rows = await this.prisma.$queryRaw<ActiveByoImapRow[]>`
        SELECT
          id, workspace_id, address, auth_mode, imap_host, imap_port,
          imap_secure, imap_mailbox, credentials_ciphertext, oauth_token_expires_at,
          imap_consecutive_failures, imap_backoff_until
        FROM public.app_claim_byo_imap_mailboxes(
          ${claimLimit}::integer,
          ${now},
          ${leaseToken}::uuid,
          ${leaseUntil}
        )
      `;

      const hasGlobalImapEnv = Boolean(this.config.OUTREACH_IMAP_HOST);
      const nowMs = now.getTime();
      const timeoutMs = this.mailboxTimeoutMs();

      await runBoundedPool(rows, concurrency, async (row) => {
        await this.pollSingleMailbox({
          row,
          leaseToken,
          now,
          nowMs,
          timeoutMs,
          hasGlobalImapEnv,
          summary,
        });
      });

      return summary;
    } finally {
      this.polling = false;
    }
  }

  private async pollSingleMailbox(params: {
    row: ActiveByoImapRow;
    leaseToken: string;
    now: Date;
    nowMs: number;
    timeoutMs: number;
    hasGlobalImapEnv: boolean;
    summary: ImapPollSummary;
  }): Promise<void> {
    const {
      row,
      leaseToken,
      now,
      nowMs,
      timeoutMs,
      hasGlobalImapEnv,
      summary,
    } = params;

    const hasByoCreds = Boolean(row.credentials_ciphertext);
    const isIsolatedByo = hasByoCreds && Boolean(row.imap_host);

    // 关键安全边界：仅配置 SMTP 未配 IMAP 的 BYO 信箱绝不能回落平台共享 env IMAP，防止跨租户串信！
    if (hasByoCreds && !row.imap_host) {
      await this.releaseMailboxLeaseTagged(row, leaseToken, now, true, null, null);
      return;
    }
    // 历史非 BYO 行仅在显式配置了平台全局 OUTREACH_IMAP_HOST 时走兼容通道
    if (!isIsolatedByo && !hasGlobalImapEnv) {
      await this.releaseMailboxLeaseTagged(row, leaseToken, now, true, null, null);
      return;
    }

    const key = this.mailboxKey(row);
    const dbBackoffMs = row.imap_backoff_until
      ? new Date(row.imap_backoff_until).getTime()
      : Number.NaN;
    if (
      this.backoff.isInBackoff(key, nowMs) ||
      (Number.isFinite(dbBackoffMs) && dbBackoffMs > nowMs)
    ) {
      // 处于退避冷却期内：直接跳过，绝不调用 success=true 清除已有退避计数。
      return;
    }

    const actor = await this.principals?.resolve(row.workspace_id, 'imap_ingest');
    if (!actor) {
      summary.errors += 1;
      const errorCode = 'FOLLOWUP_SERVICE_PRINCIPAL_REQUIRED';
      await this.releaseMailboxLeaseTagged(row, leaseToken, now, false,
        new Date(nowMs + this.backoffBaseMs()), errorCode);
      return;
    }

    let credentials: OutreachImapCredentials | undefined;
    if (isIsolatedByo) {
      try {
        credentials = await this.resolveByoCredentials(row);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        summary.errors += 1;
        const backoffInfo = this.backoff.recordFailure(key, nowMs, message, {
          previousFailures: row.imap_consecutive_failures ?? 0,
          baseMs: this.backoffBaseMs(),
          maxMs: this.backoffMaxMs(),
        });
        await this.releaseMailboxLeaseTagged(
          row,
          leaseToken,
          now,
          false,
          backoffInfo.backoffUntil,
          message,
        );
        this.logger.warn(
          `BYO IMAP 凭据解密/续期失败 workspace=${row.workspace_id} failures=${backoffInfo.consecutiveFailures} backoffMs=${backoffInfo.backoffMs}: ${message}`,
        );
        return;
      }
    }

    let messages: OutreachImapMessage[];
    try {
      messages = await runWithHardTimeout(
        timeoutMs,
        (signal) => this.client.fetchUnseen(row.address, credentials, { signal, timeoutMs }),
        { label: `IMAP fetchUnseen workspace=${row.workspace_id}` },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      summary.errors += 1;
      const backoffInfo = this.backoff.recordFailure(key, nowMs, message, {
        previousFailures: row.imap_consecutive_failures ?? 0,
        baseMs: this.backoffBaseMs(),
        maxMs: this.backoffMaxMs(),
      });
      await this.releaseMailboxLeaseTagged(
        row,
        leaseToken,
        now,
        false,
        backoffInfo.backoffUntil,
        message,
      );
      this.logger.warn(
        `IMAP 拉取失败已退避 workspace=${row.workspace_id} failures=${backoffInfo.consecutiveFailures} backoffMs=${backoffInfo.backoffMs}: ${message}`,
      );
      return;
    }

    let messageFailures = 0;
    for (const message of messages) {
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
        this.logger.warn(`IMAP_MESSAGE_NOT_ACKNOWLEDGED workspace=${row.workspace_id} mailbox=${row.id ?? 'legacy'}`);
      }
    }

    if (messageFailures) {
      const errorCode = 'IMAP_MESSAGES_NOT_ACKNOWLEDGED';
      const retry = this.backoff.recordFailure(key, nowMs, errorCode, {
        previousFailures: row.imap_consecutive_failures ?? 0,
        baseMs: this.backoffBaseMs(), maxMs: this.backoffMaxMs(),
      });
      await this.releaseMailboxLeaseTagged(row, leaseToken, now, false, retry.backoffUntil, errorCode);
      try {
        await this.prisma.withWorkspace(row.workspace_id, async tx => {
          await requireServiceActor(tx, actor, 'imap_ingest');
          await recordServiceAudit(tx, actor, 'outreach.imap.partial_failure', row.id ?? row.workspace_id,
            errorCode, { failures: messageFailures });
        });
      } catch {
        this.logger.warn(`IMAP_PARTIAL_FAILURE_AUDIT_FAILED workspace=${row.workspace_id} mailbox=${row.id ?? 'legacy'}`);
      }
      return;
    }
    this.backoff.recordSuccess(key);
    await this.releaseMailboxLeaseTagged(row, leaseToken, now, true, null, null);
  }
}
