import { requiresVerifiedMarketingConsent } from '@gain-saas/shared';
import { HttpException, Inject, Injectable, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Actor } from '../communication/communication-client.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { readMailboxBinding, sameMailboxBinding, type MailboxBinding } from './mailbox-binding.js';
import { requireMailboxRead, type MailboxReader } from './mailbox-content.js';
import { mailboxOwnershipEnabled } from './mailbox-ownership.js';
import { ManualReplyDispatch } from './manual-reply-dispatch.js';
import { requireManualReplyOrigin } from './manual-reply-mailbox.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { headerValues } from './outreach-email-ingest.js';
import { manualReplyHeadersDetailed, singleAddress, type ManualReplyHeaders } from './manual-reply-headers.js';
import { ManualReplyImapReader, OutreachImapPoller, type ReplyOriginal } from './outreach-imap.poller.js';
import { OUTREACH_PII_PURPOSE as purpose } from './outreach-pii.constants.js';

export type ManualReplySource = {
  requestedQuote?: true;
  replyId: string; messageId: string; threadId: string; mailboxId: string; sendId: string;
  draftId: string; contactRef: string; contactPointId: string | null; countryCode: string | null;
  from: string; to: string; subject: string; parentMessageId: string; references: string[]; text: string;
};

export type ManualReplySourceResult =
  | { source: ManualReplySource; reason?: undefined }
  | { source: null; reason: string };

type Evidence = {
  userId: string | null;
  sessionId?: string;
  ownershipVersion?: number;
  binding?: MailboxBinding;
  scope: 'ordinary' | 'active' | 'historical';
  threadId: string;
  imapMailbox: string;
  identity: ReplyOriginal['identity'];
  from: string;
  toHeaders: string[];
  headers: ManualReplyHeaders;
};

const MAX_TO_HEADER_LEN = 4096;
const MAX_TO_ENTRIES = 32;
const MAX_COMMENT_DEPTH = 8;

/**
 * 有界 RFC 5322 结构化 To 地址列表解析（O(N) 线性扫描，零回溯）：
 * - 正确忽略双引号展示名（如 `"a@ws.test" <b@ws.test>`）与注释（如 `(a@ws.test) <b@ws.test>`）；
 * - 仅提取真实 addr-spec 并交由 singleAddress 校验；
 * - 拒绝超长、未闭合引号/注释/尖括号、多重 `<...><...>` 伪造或非法格式（返回 null 触发 fail-closed）。
 */
function parseSingleStructuredMailbox(rawItem: string): string | null {
  let inQuotes = false;
  let escaped = false;
  let commentDepth = 0;
  let inAngle = false;
  let angleStart = -1;
  let sawQuotes = false;
  const angleSpans: Array<{ start: number; end: number }> = [];
  let bareWithoutComments = '';

  for (let i = 0; i < rawItem.length; i += 1) {
    const ch = rawItem[i]!;
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (commentDepth > 0) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '(') {
        commentDepth += 1;
        if (commentDepth > MAX_COMMENT_DEPTH) return null;
      } else if (ch === ')') {
        commentDepth -= 1;
      }
      continue;
    }
    if (ch === '"') {
      if (inAngle) return null;
      inQuotes = true;
      sawQuotes = true;
      continue;
    }
    if (ch === '(') {
      commentDepth = 1;
      continue;
    }
    if (ch === ')') {
      return null;
    }
    if (ch === '<') {
      if (inAngle) return null;
      inAngle = true;
      angleStart = i;
      continue;
    }
    if (ch === '>') {
      if (!inAngle) return null;
      angleSpans.push({ start: angleStart, end: i });
      inAngle = false;
      angleStart = -1;
      continue;
    }
    if (!inAngle) {
      if (angleSpans.length > 0 && !/\s/.test(ch)) {
        return null;
      }
      bareWithoutComments += ch;
    }
  }
  if (inQuotes || escaped || commentDepth !== 0 || inAngle) return null;

  if (angleSpans.length > 1) return null;
  if (angleSpans.length === 1) {
    let inner = rawItem.slice(angleSpans[0]!.start + 1, angleSpans[0]!.end).trim();
    if (inner.startsWith('@')) {
      const routeSep = inner.lastIndexOf(':');
      if (routeSep === -1) return null;
      inner = inner.slice(routeSep + 1).trim();
    }
    return singleAddress(inner);
  }
  if (sawQuotes) return null;
  return singleAddress(bareWithoutComments.trim());
}

function splitStructuredList(raw: string, allowGroups: boolean): string[] | null {
  const items: string[] = [];
  let inQuotes = false;
  let escaped = false;
  let commentDepth = 0;
  let inAngle = false;
  let inGroup = false;
  let start = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (commentDepth > 0) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '(') {
        commentDepth += 1;
        if (commentDepth > MAX_COMMENT_DEPTH) return null;
      } else if (ch === ')') {
        commentDepth -= 1;
      }
      continue;
    }
    if (ch === '"') {
      if (inAngle) return null;
      inQuotes = true;
      continue;
    }
    if (ch === '(') {
      commentDepth = 1;
      continue;
    }
    if (ch === ')') return null;
    if (ch === '<') {
      if (inAngle) return null;
      inAngle = true;
      continue;
    }
    if (ch === '>') {
      if (!inAngle) return null;
      inAngle = false;
      continue;
    }
    if (!inAngle) {
      if (ch === ':') {
        if (!allowGroups || inGroup) return null;
        inGroup = true;
      } else if (ch === ';') {
        if (!allowGroups || !inGroup) return null;
        inGroup = false;
      } else if (ch === ',' && !inGroup) {
        items.push(raw.slice(start, i));
        start = i + 1;
        if (items.length >= MAX_TO_ENTRIES) return null;
      }
    }
  }
  if (inQuotes || escaped || commentDepth !== 0 || inAngle || inGroup) return null;
  items.push(raw.slice(start));
  return items;
}

function parseStructuredToAddresses(rawHeader: string): string[] | null {
  if (rawHeader.length > MAX_TO_HEADER_LEN) return null;
  if (!rawHeader.trim()) return [];
  const topItems = splitStructuredList(rawHeader, true);
  if (!topItems) return null;

  const out: string[] = [];
  const seen = new Set<string>();
  const pushMailbox = (segment: string): boolean => {
    const addr = parseSingleStructuredMailbox(segment);
    if (!addr) return false;
    if (!seen.has(addr)) {
      seen.add(addr);
      out.push(addr);
    }
    return out.length <= MAX_TO_ENTRIES;
  };

  for (const rawItem of topItems) {
    const item = rawItem.trim();
    if (!item) return null;
    // 检测是否为 RFC 5322 group 语法（display-name : [mailbox-list] ;）
    let inQuotes = false;
    let escaped = false;
    let commentDepth = 0;
    let inAngle = false;
    let colonIdx = -1;
    let semiIdx = -1;
    for (let i = 0; i < item.length; i += 1) {
      const ch = item[i]!;
      if (inQuotes) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inQuotes = false;
        continue;
      }
      if (commentDepth > 0) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '(') commentDepth += 1;
        else if (ch === ')') commentDepth -= 1;
        continue;
      }
      if (ch === '"') inQuotes = true;
      else if (ch === '(') commentDepth = 1;
      else if (ch === '<') inAngle = true;
      else if (ch === '>') inAngle = false;
      else if (!inAngle) {
        if (ch === ':' && colonIdx === -1) colonIdx = i;
        else if (ch === ';') semiIdx = i;
      }
    }
    if (colonIdx !== -1) {
      if (semiIdx === -1 || semiIdx < colonIdx || item.slice(semiIdx + 1).trim() !== '') return null;
      const groupBody = item.slice(colonIdx + 1, semiIdx).trim();
      if (!groupBody) continue; // 例如 undisclosed-recipients:;
      const members = splitStructuredList(groupBody, false);
      if (!members) return null;
      for (const member of members) {
        if (!member.trim() || !pushMailbox(member)) return null;
      }
    } else {
      if (!pushMailbox(item)) return null;
    }
  }
  return out;
}

function humanAdmin(actor: Actor): actor is OutreachTenant & { role: 'admin' } {
  return actor.role === 'admin' && !!actor.userId && !('binding' in actor) && !('kind' in actor && actor.kind === 'service');
}

function classifyReplyMetadata(reply: {
  kind: string; commandId: string | null; bounceType: string | null; classification: string;
}): string | null {
  if (reply.commandId) return 'RECORDED_REPLY';
  if (reply.kind === 'BOUNCE' || reply.bounceType) return 'BOUNCE';
  if (reply.kind === 'COMPLAINT') return 'COMPLAINT';
  if (reply.kind === 'UNSUBSCRIBE') return 'UNSUBSCRIBE';
  if (reply.kind !== 'REPLY') return 'REPLY_KIND';
  if (reply.classification === 'OUT_OF_OFFICE') return 'AUTO_REPLY';
  if (reply.classification === 'NEGATIVE' || reply.classification === 'DELETION_REQUEST') return 'REFUSAL';
  if (!['POSITIVE', 'NEUTRAL', 'UNKNOWN'].includes(reply.classification)) return 'REPLY_KIND';
  return null;
}

@Injectable()
export class ManualReplySourceService {
  // 只允许将本实例刚核验的对象带入事务，不信任反序列化或由请求构造的来源。
  private readonly evidence = new WeakMap<ManualReplySource, Evidence>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly poller: OutreachImapPoller,
    private readonly crypto: PiiCryptoService,
    @Optional() private readonly reader?: ManualReplyImapReader,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig,
  ) {}

  async resolve(actor: Actor, replyId: string): Promise<ManualReplySource | null> {
    const result = await this.resolveDetailed(actor, replyId);
    return result.source;
  }

  async resolveDetailed(actor: Actor, replyId: string, historical = false): Promise<ManualReplySourceResult> {
    if (!humanAdmin(actor) || (mailboxOwnershipEnabled(this.config) && !actor.jti))
      return { source: null, reason: 'SOURCE_UNVERIFIED' };
    const useFormal = !this.reader && typeof this.poller.readFormalReplyOriginal === 'function' &&
      process.env.COMMUNICATION_MODE !== 'stub';
    if (!this.reader && !useFormal) return { source: null, reason: 'SOURCE_UNVERIFIED' };
    try {
      const original = this.reader
        ? await this.poller.readReplyOriginal(actor.workspaceId, replyId, this.reader, actor)
        : await this.poller.readFormalReplyOriginal(actor.workspaceId, replyId, actor);
      if (!original) {
        return { source: null, reason: await this.diagnoseUnavailable(actor.workspaceId, replyId, actor) };
      }
      if (original.identity.workspaceId !== actor.workspaceId || original.identity.replyId !== replyId) {
        return { source: null, reason: 'SOURCE_CHANGED' };
      }
      const headers = manualReplyHeadersDetailed(original.parsed);
      if ('reason' in headers) return { source: null, reason: headers.reason };
      const from = singleAddress(original.address);
      if (!from) return { source: null, reason: 'MAILBOX_MISMATCH' };
      if (from === headers.to) return { source: null, reason: 'RECIPIENT_MISMATCH' };
      const proof: Evidence = {
        headers, from, toHeaders: headerValues(original.parsed.headers, 'to'),
        identity: original.identity, userId: actor.userId, sessionId: actor.jti, ownershipVersion: original.ownershipVersion,
        scope: useFormal ? 'ordinary' : historical ? 'historical' : process.env.COMMUNICATION_MAIL_LAB === '1' ? 'active' : 'ordinary',
        threadId: original.threadId, imapMailbox: original.imapMailbox,
      };
      const result = await this.prisma.withWorkspace(actor.workspaceId, tx =>
        this.withReadScope(tx, actor, proof, () => this.verify(tx, proof, actor)));
      if ('reason' in result) return { source: null, reason: result.reason };
      this.evidence.set(result, proof);
      return { source: result };
    } catch {
      return { source: null, reason: 'SOURCE_UNVERIFIED' };
    }
  }

  /** Formal background worker resolution using outreach_send service identity (never fakes a browser session). */
  async resolveForService(workspaceId: string, replyId: string, binding?: MailboxBinding): Promise<ManualReplySourceResult> {
    const frozen = binding && readMailboxBinding(binding);
    if (this.reader || typeof this.poller.readFormalReplyOriginal !== 'function' ||
        (mailboxOwnershipEnabled(this.config) && (!frozen || frozen.workspaceId !== workspaceId)) ||
        process.env.COMMUNICATION_MODE === 'stub') {
      return { source: null, reason: 'SOURCE_UNVERIFIED' };
    }
    try {
      const reader = frozen ? { binding: structuredClone(frozen) } : undefined;
      const original = await this.poller.readFormalReplyOriginal(workspaceId, replyId, reader);
      if (!original) {
        return { source: null, reason: await this.diagnoseUnavailable(workspaceId, replyId, reader) };
      }
      if (original.identity.workspaceId !== workspaceId || original.identity.replyId !== replyId) {
        return { source: null, reason: 'SOURCE_CHANGED' };
      }
      const headers = manualReplyHeadersDetailed(original.parsed);
      if ('reason' in headers) return { source: null, reason: headers.reason };
      const from = singleAddress(original.address);
      if (!from) return { source: null, reason: 'MAILBOX_MISMATCH' };
      if (from === headers.to) return { source: null, reason: 'RECIPIENT_MISMATCH' };
      const proof: Evidence = {
        headers, from, toHeaders: headerValues(original.parsed.headers, 'to'),
        identity: original.identity, userId: null, ownershipVersion: original.ownershipVersion, binding: reader?.binding,
        scope: 'ordinary', threadId: original.threadId, imapMailbox: original.imapMailbox,
      };
      const result = await this.prisma.withWorkspace(workspaceId, tx => this.verify(tx, proof, reader));
      if ('reason' in result) return { source: null, reason: result.reason };
      this.evidence.set(result, proof);
      return { source: result };
    } catch {
      return { source: null, reason: 'SOURCE_UNVERIFIED' };
    }
  }

  async retainedForService(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    source: ManualReplySource,
    binding?: MailboxBinding,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const proof = this.evidence.get(source);
    if (!proof || proof.scope !== 'ordinary' || proof.userId !== null ||
        proof.identity.workspaceId !== workspaceId) {
      return { ok: false, reason: 'SOURCE_UNVERIFIED' };
    }
    if (mailboxOwnershipEnabled(this.config) &&
        (!proof.binding || !binding || !sameMailboxBinding(proof.binding, readMailboxBinding(binding))))
      return { ok: false, reason: 'SOURCE_UNVERIFIED' };
    return this.lockAndVerify(tx, source, proof, proof.binding ? { binding: proof.binding } : undefined);
  }

  // resolveDetailed runs after the session precheck has committed. Reuse the
  // same lab gates here and when loopback re-locks the source in another tx.
  private async withReadScope<T>(
    tx: Prisma.TransactionClient, actor: Actor, proof: Evidence, read: () => Promise<T>,
  ): Promise<T> {
    if (proof.scope === 'ordinary') return read();
    const [before] = await tx.$queryRaw<{ scope: string; zone: string }[]>`
      SELECT coalesce(current_setting('app.manual_reply_workspace', true), '') AS scope,
             current_setting('TimeZone') AS zone`;
    try {
      await new ManualReplyDispatch(this.prisma, this.crypto).authorize(tx, actor, proof.scope === 'historical');
      return await read();
    } finally {
      // A nested withWorkspace reuses its caller's transaction. Do not leave
      // manual rows visible or clear a surrounding dispatch's existing scope.
      await tx.$queryRaw`
        SELECT set_config('app.manual_reply_workspace', ${before.scope}, true),
               set_config('TimeZone', ${before.zone}, true)`;
    }
  }

  async retained(tx: Prisma.TransactionClient, actor: Actor, source: ManualReplySource): Promise<boolean> {
    return (await this.retainedDetailed(tx, actor, source)).ok;
  }

  async retainedDetailed(
    tx: Prisma.TransactionClient,
    actor: Actor,
    source: ManualReplySource,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const proof = this.evidence.get(source);
    if (!proof || !humanAdmin(actor) || proof.userId !== actor.userId ||
        (mailboxOwnershipEnabled(this.config) && (!proof.sessionId || proof.sessionId !== actor.jti)) ||
        (this.reader && proof.scope !== 'historical' && (proof.scope === 'active') !== (process.env.COMMUNICATION_MAIL_LAB === '1')) ||
        proof.identity.workspaceId !== actor.workspaceId) return { ok: false, reason: 'SOURCE_UNVERIFIED' };
    return this.withReadScope(tx, actor, proof, () => this.lockAndVerify(tx, source, proof, actor));
  }

  private async lockAndVerify(
    tx: Prisma.TransactionClient, source: ManualReplySource, proof: Evidence, reader: MailboxReader | undefined,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const current = await this.verify(tx, proof, reader, source);
    if ('reason' in current) return { ok: false, reason: current.reason };
    if (JSON.stringify(current) !== JSON.stringify(source)) return { ok: false, reason: 'SOURCE_CHANGED' };
    return { ok: true };
  }

  private async lockSource(tx: Prisma.TransactionClient, source: ManualReplySource, proof: Evidence) {
    const { workspaceId, id, replyId, mailboxId } = proof.identity;
    // The application cannot UPDATE followup_thread, so FOR SHARE on t would fail.
    // Deleting the thread cascades to m, whose row lock protects the binding through commit.
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT m.id FROM followup_message m
      JOIN outreach_reply r ON r.workspace_id=m.workspace_id AND r.id=m.reply_id
      JOIN followup_thread t ON t.workspace_id=m.workspace_id AND t.id=m.thread_id
      JOIN outreach_mailbox b ON b.workspace_id=m.workspace_id AND b.id=m.mailbox_id
      JOIN outreach_send s ON s.workspace_id=m.workspace_id AND s.id=${source.sendId}::uuid
      JOIN outreach_draft d ON d.workspace_id=s.workspace_id AND d.id=s.draft_id
      WHERE m.workspace_id=${workspaceId}::uuid AND m.id=${id}::uuid
        AND r.id=${replyId}::uuid AND b.id=${mailboxId}::uuid
      FOR SHARE OF m,r,b,s,d`;
    return rows.length === 1;
  }

  private async diagnoseUnavailable(workspaceId: string, replyId: string, reader: MailboxReader | undefined): Promise<string> {
    try {
      return await this.prisma.withWorkspace(workspaceId, async (tx) => {
        const origin = mailboxOwnershipEnabled(this.config)
          ? await requireManualReplyOrigin(tx, workspaceId, replyId, reader)
          : undefined;
        const where: Prisma.OutreachReplyWhereInput = { workspaceId, id: replyId };
        if (origin) where.followupMessage = { is: { id: origin.messageId, mailboxId: origin.mailboxId } };
        if (origin === null) {
          where.sourceMailbox = null;
          where.OR = [
            { followupMessage: { is: null } },
            { followupMessage: { is: { mailboxId: null, mailboxScope: 'manual' } } },
          ];
        }
        const reply = await tx.outreachReply.findFirst({
          where,
          select: {
            kind: true, commandId: true, bounceType: true, classification: true,
            followupMessage: { select: {
              erasedAt: true, erasureHoldAt: true, retentionUntil: true, threadId: true,
              thread: { select: { claimState: true } },
              mailbox: { select: { state: true, imapHost: true, credentialsCiphertext: true } },
            } },
          },
        });
        if (!reply) return 'PARENT_MESSAGE_MISSING';
        const kindReason = classifyReplyMetadata(reply);
        if (kindReason) return kindReason;
        const m = reply.followupMessage;
        if (!m) return 'PARENT_MESSAGE_MISSING';
        if (m.erasedAt || m.erasureHoldAt || (m.retentionUntil && m.retentionUntil.getTime() <= Date.now())) {
          return 'SOURCE_CHANGED';
        }
        if (m.mailbox && m.mailbox.state !== 'ACTIVE') return 'MAILBOX_MISMATCH';
        if (!this.reader && m.mailbox && (!m.mailbox.imapHost || !m.mailbox.credentialsCiphertext)) {
          return 'MAILBOX_UNAVAILABLE';
        }
        if (m.threadId === null || (m.thread && !['linked', 'legacy_matched'].includes(m.thread.claimState))) {
          return 'THREAD_MISMATCH';
        }
        return 'PARENT_MESSAGE_MISSING';
      });
    } catch {
      return 'PARENT_MESSAGE_MISSING';
    }
  }

  private async verify(tx: Prisma.TransactionClient, proof: Evidence, reader: MailboxReader | undefined, sourceToLock?: ManualReplySource):
    Promise<ManualReplySource | { reason: string }> {
    const { identity, headers, from } = proof;
    const { workspaceId, replyId, mailboxId } = identity;
    // Recheck the same IMAP read after network I/O and again at retention.
    // Lock the person before lockSource takes a share lock on the mailbox.
    if (mailboxOwnershipEnabled(this.config)) {
      if (proof.ownershipVersion === undefined) return { reason: 'SOURCE_UNVERIFIED' };
      try {
        await requireMailboxRead(tx, workspaceId, mailboxId, reader, proof.ownershipVersion);
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        return { reason: 'SOURCE_CHANGED' };
      }
    }
    if (sourceToLock && !(await this.lockSource(tx, sourceToLock, proof))) return { reason: 'SOURCE_CHANGED' };
    const mailboxScope = 'mailbox:' + mailboxId;
    const reply = await tx.outreachReply.findFirst({
      where: { workspaceId, id: replyId },
      select: {
        contactRef: true, classification: true, kind: true, sourceMailbox: true, recipientEmail: true,
        commandId: true, bounceType: true,
        followupMessage: { select: {
          id: true, workspaceId: true, replyId: true, direction: true, mailboxScope: true, mailboxId: true,
          messageKey: true, inReplyToKey: true, referenceKeys: true, folderKey: true, uid: true, uidValidity: true, erasedAt: true, erasureHoldAt: true,
          retentionUntil: true, threadId: true, thread: { select: {
            id: true, workspaceId: true, mailboxId: true, mailboxScope: true, claimState: true,
          } }, mailbox: { select: { id: true, state: true, address: true, imapMailbox: true } },
        } },
      },
    });
    if (!reply) return { reason: 'PARENT_MESSAGE_MISSING' };
    const kindReason = classifyReplyMetadata(reply);
    if (kindReason) return { reason: kindReason };
    const m = reply.followupMessage;
    if (!m || m.id !== identity.id || m.workspaceId !== workspaceId || m.replyId !== replyId ||
        m.direction !== 'inbound' || m.mailboxId !== mailboxId || m.mailboxScope !== mailboxScope ||
        m.messageKey !== identity.messageKey || m.folderKey !== identity.folderKey ||
        m.uid !== identity.uid || m.uidValidity !== identity.uidValidity || m.erasedAt || m.erasureHoldAt ||
        (m.retentionUntil && m.retentionUntil.getTime() <= Date.now())) return { reason: 'SOURCE_CHANGED' };
    if (m.threadId !== proof.threadId || m.thread?.id !== m.threadId || m.thread.workspaceId !== workspaceId ||
        m.thread.mailboxId !== mailboxId || m.thread.mailboxScope !== mailboxScope ||
        !['linked', 'legacy_matched'].includes(m.thread.claimState)) return { reason: 'THREAD_MISMATCH' };
    if (m.mailbox?.id !== mailboxId || m.mailbox.state !== 'ACTIVE' || m.mailbox.imapMailbox !== proof.imapMailbox || singleAddress(m.mailbox.address) !== from ||
        (reply.sourceMailbox !== null && singleAddress(reply.sourceMailbox) !== from)) return { reason: 'MAILBOX_MISMATCH' };
    // B-F03：使用有界 RFC 5322 结构化地址解析，拒绝多 To 冲突头、非法/伪造头及任何包含本空间另一发信箱（含同时包含绑定地址与 peer 地址）的原信；
    // 忽略展示名与注释中的干扰地址，保留仅绑定地址及合法外部转发别名。
    if (proof.toHeaders.length > 1) return { reason: 'MAILBOX_MISMATCH' };
    const toAddresses =
      proof.toHeaders.length === 1 ? parseStructuredToAddresses(proof.toHeaders[0]!) : [];
    if (toAddresses === null) return { reason: 'MAILBOX_MISMATCH' };
    if (toAddresses.length > 0) {
      const peerBoxes = await tx.outreachMailbox.findMany({
        where: { workspaceId, id: { not: mailboxId } },
        select: { address: true },
      });
      const peerAddresses = new Set(
        peerBoxes
          .map((box) => singleAddress(box.address))
          .filter((addr): addr is string => addr !== null),
      );
      if (toAddresses.some((addr) => peerAddresses.has(addr))) {
        return { reason: 'MAILBOX_MISMATCH' };
      }
    }

    // 与 FollowupMailLinksService.keys 的出站引用顺序一致，允许密钥轮转前的盲索引。
    const matchesKey = (id: string, key: string) => computeAllPiiBlindIndexes(
      this.crypto.requireKeyring(), workspaceId, 'outbound:' + id, 'followup.message_id',
    ).includes(key);
    const expectedRefs = headers.candidates.slice(0, 40);
    if ((headers.direct ? !m.inReplyToKey || !matchesKey(headers.direct, m.inReplyToKey) : m.inReplyToKey !== null) ||
        m.referenceKeys.length !== expectedRefs.length ||
        m.referenceKeys.some((key, index) => !matchesKey(expectedRefs[index], key))) return { reason: 'REFERENCE_MISMATCH' };

    // 从原件确定父信。优先 In-Reply-To，否则用 References 的末项。
    // 近端记录可能被行级权限隐藏，不能改用更早的可见发件。
    const nearest = expectedRefs[0];
    if (!nearest) return { reason: 'PARENT_UNVERIFIABLE' };
    const rows = await tx.outreachSend.findMany({
      where: { workspaceId, messageId: { in: [nearest] } },
      take: 2,
      select: { id: true, draftId: true, batchId: true, messageId: true, recipientEmail: true,
        mailboxAddress: true, deliveryState: true, status: true },
    });
    const matches = rows.filter(row => row.messageId === nearest);
    if (matches.length === 0) return { reason: 'PARENT_UNVERIFIABLE' };
    if (matches.length !== 1) return { reason: 'SEND_AMBIGUOUS' };
    const send = matches[0];
    if (singleAddress(send.mailboxAddress) !== from) return { reason: 'MAILBOX_MISMATCH' };
    if (!(send.deliveryState === 'ACCEPTED' ||
        (send.deliveryState === null && send.status === 'SENT') ||
        (send.deliveryState === 'UNCONFIRMED' && nearest === headers.direct))) return { reason: 'SEND_UNVERIFIED' };
    const draft = await tx.outreachDraft.findFirst({
      where: { workspaceId, id: send.draftId, batchId: send.batchId },
      select: { id: true, contactRef: true, contactPointId: true, countryCode: true, recipientEmail: true },
    });
    const address = (stored: string, field: string) => {
      try {
        return singleAddress(this.crypto.decryptField(workspaceId, stored, field));
      } catch {
        return null;
      }
    };
    if (!draft || draft.contactRef !== reply.contactRef ||
        address(send.recipientEmail, purpose.SEND_RECIPIENT_EMAIL) !== headers.to ||
        address(draft.recipientEmail, purpose.DRAFT_RECIPIENT_EMAIL) !== headers.to ||
        (reply.recipientEmail !== null && address(reply.recipientEmail, purpose.REPLY_RECIPIENT_EMAIL) !== headers.to)) {
      return { reason: 'RECIPIENT_MISMATCH' };
    }
    if (sourceToLock) await tx.$queryRaw`
      SELECT id FROM followup_message WHERE workspace_id=${workspaceId}::uuid AND send_id=${send.id}::uuid FOR SHARE`;
    const archive = await tx.followupMessage.findFirst({
      where: { workspaceId, sendId: send.id },
      select: { direction: true, messageKey: true, threadId: true, mailboxId: true, mailboxScope: true,
        erasedAt: true, erasureHoldAt: true, retentionUntil: true },
    });
    if ((!archive && m.thread.claimState === 'linked') ||
        (archive && (archive.direction !== 'outbound' || !matchesKey(nearest, archive.messageKey) || archive.threadId !== m.threadId ||
        archive.mailboxId !== mailboxId || archive.mailboxScope !== mailboxScope ||
        archive.erasedAt || archive.erasureHoldAt || (archive.retentionUntil && archive.retentionUntil.getTime() <= Date.now())))) {
      return { reason: 'ARCHIVE_MISMATCH' };
    }
    return {
      replyId, messageId: m.id, threadId: m.threadId, mailboxId, sendId: send.id, draftId: draft.id,
      contactRef: draft.contactRef, contactPointId: draft.contactPointId, countryCode: draft.countryCode,
      from, to: headers.to, subject: headers.subject, parentMessageId: headers.parentMessageId,
      references: [...headers.references], text: headers.text,
      ...(headers.requestedQuote && requiresVerifiedMarketingConsent(draft.countryCode) ? { requestedQuote: true as const } : {}),
    };
  }
}
