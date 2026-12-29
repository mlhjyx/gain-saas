import type { Prisma } from '@prisma/client';
import { requireServiceActor, type FollowupServiceActor } from '../followup/service-principals.service.js';
import type { FollowupMailLinksService } from '../followup/mail-links.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { requireMailboxRead } from './mailbox-content.js';
import { requireMailboxRuntime } from './mailbox-ownership.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { mailCheckFailure } from './outreach-host-guard.js';
import type { OutreachImapClient, OutreachImapCredentials } from './outreach-imap.poller.js';
import { runWithHardTimeout } from './outreach-worker-pool.js';
import type { importSentMessage } from './sent-import.js';

/** Captured once per claim. A manual request also retains its initiating session. */
export interface ImapMailboxLease {
  readonly workspaceId: string;
  readonly mailboxId: string;
  readonly address: string;
  readonly token: string;
  readonly ownershipVersion: number;
  readonly inboxFolder: string;
  readonly issuedAt: Date;
  readonly requestedBy?: OutreachTenant;
}

/** Authorize and lock the same mailbox before ingest, Sent import or checkpointing. */
export async function requireImapLease(
  tx: Prisma.TransactionClient, workspaceId: string, mailboxId: string | null | undefined,
  address: string, lease: ImapMailboxLease | undefined, lockForWrite = false,
) {
  if (!mailboxId || !lease?.token || lease.workspaceId !== workspaceId || lease.mailboxId !== mailboxId ||
      lease.address !== address || !Number.isSafeInteger(lease.ownershipVersion) || lease.ownershipVersion < 1) {
    throw new Error('IMAP_LEASE_LOST');
  }
  const box = lease.requestedBy
    ? await requireMailboxRead(tx, workspaceId, mailboxId, lease.requestedBy, lease.ownershipVersion, lockForWrite, lease.issuedAt)
    : await requireMailboxRuntime(tx, workspaceId, mailboxId, lease.ownershipVersion, lockForWrite);
  if (box.address !== address || box.imapLeaseToken !== lease.token || box.imapMailbox !== lease.inboxFolder ||
      !box.imapHost || !box.credentialsCiphertext) {
    throw new Error('IMAP_LEASE_LOST');
  }
  const [row] = await tx.$queryRaw<{ owned: boolean }[]>`
    SELECT public.app_check_byo_imap_lease(${mailboxId}::uuid, ${lease.token}::uuid, clock_timestamp()) AS owned
  `;
  if (row?.owned !== true) throw new Error('IMAP_LEASE_LOST');
  return box;
}

export const SENT_HEADER_FIELDS = [
  'From', 'Sender', 'To', 'Cc', 'Bcc', 'Message-ID', 'In-Reply-To', 'References',
  'Date', 'Subject', 'Auto-Submitted', 'Precedence', 'List-Id', 'X-Autoreply', 'Resent-From', 'Resent-To',
];

interface SentPollInput {
  prisma: PrismaService;
  actor: FollowupServiceActor<'imap_ingest'>;
  mailboxId: string;
  address: string;
  leaseToken: string;
  lease?: ImapMailboxLease;
  deadline: number;
  timeoutMs: number;
  credentials: OutreachImapCredentials;
  crypto: PiiCryptoService;
  mailLinks: FollowupMailLinksService;
  importMessage: typeof importSentMessage;
  fetch: NonNullable<OutreachImapClient['fetchIncremental']>;
}

/** The claim function intentionally does not expose the Sent opt-in across workspaces. */
export async function pollSentFolder(input: SentPollInput): Promise<void> {
  const { prisma, actor, mailboxId, address, leaseToken, deadline, credentials } = input;
  const { workspaceId } = actor;
  const lease = { id: mailboxId, workspaceId, address, state: 'ACTIVE', imapLeaseToken: leaseToken };
  const readState = () => prisma.withWorkspace(workspaceId, async tx => {
    if (input.lease) {
      await requireServiceActor(tx, actor, 'imap_ingest');
      await requireImapLease(tx, workspaceId, mailboxId, address, input.lease);
    }
    const box = await tx.outreachMailbox.findFirst({
      where: { ...lease, imapLeaseUntil: { gt: new Date() }, sentFolder: { not: null } },
      select: {
        sentFolder: true, sentScope: true,
        sentUidValidity: true, sentLastUid: true, sentCursorSince: true,
        sentRepairAt: true, sentRepairUid: true, sentRepairValidity: true,
        sentRepairSince: true, sentRepairThroughUid: true,
      },
    });
    if (box && !input.lease) await requireServiceActor(tx, actor, 'imap_ingest');
    return box;
  });
  // At most one page per lane. A repair never rewinds the live cursor, even on failure.
  let state = await readState();
  for (const repair of [false, true]) {
    if (repair) {
      if (!state?.sentRepairAt || Date.now() >= deadline) return;
      state = await readState();
      if (!state?.sentRepairAt) return;
    }
    if (!state?.sentFolder) return;
    const { sentFolder: folder, sentScope: scope } = state;
    const where = { ...lease, sentFolder: folder, sentScope: scope, sentRepairAt: state.sentRepairAt };
    const save = async (tx: Prisma.TransactionClient, data: Prisma.OutreachMailboxUpdateManyMutationInput) => {
      if (input.lease) await requireImapLease(tx, workspaceId, mailboxId, address, input.lease, true);
      const { count } = await tx.outreachMailbox.updateMany({
        where: { ...where, imapLeaseUntil: { gt: new Date() } }, data,
      });
      if (count !== 1) throw new Error('IMAP_SENT_LEASE_LOST');
    };
    const checkpoint = (data: Prisma.OutreachMailboxUpdateManyMutationInput) =>
      prisma.withWorkspace(workspaceId, async tx => {
        await requireServiceActor(tx, actor, 'imap_ingest');
        await save(tx, { ...data, sentLastPolledAt: new Date() });
      });

    let errorCode = 'IMAP_SENT_CONFIG';
    try {
      if (!['threads', 'contacts'].includes(scope) || !folder.trim() || folder.trim() !== folder ||
          folder.toUpperCase() === 'INBOX' || folder.toLowerCase() === credentials.mailbox.trim().toLowerCase() || /[\x00-\x1f\x7f]/.test(folder)) {
        throw new Error(errorCode);
      }
      const timeoutMs = Math.min(input.timeoutMs, deadline - Date.now());
      errorCode = 'IMAP_SENT_TIMEOUT';
      if (timeoutMs < 10) throw new Error(errorCode);
      const cursor = repair
        ? { folder, uidValidity: state.sentRepairValidity, lastUid: state.sentRepairUid, cursorSince: state.sentRepairSince }
        : { folder, uidValidity: state.sentUidValidity, lastUid: state.sentLastUid, cursorSince: state.sentCursorSince };
      const throughUid = repair ? state.sentRepairThroughUid ?? undefined : undefined;
      const result = await runWithHardTimeout(timeoutMs, signal => input.fetch(
        { ...credentials, mailbox: folder }, cursor,
        { signal, timeoutMs, readOnly: true, expectedFolder: folder, sentHeadersOnly: true, sentThroughUid: throughUid },
      ), { label: 'IMAP Sent' }).catch(err => {
        errorCode = 'IMAP_SENT_' + mailCheckFailure(err);
        throw err;
      });
      errorCode = 'IMAP_SENT_FOLDER_MISMATCH';
      if (result.folder !== folder || result.uidValidity <= 0n) throw new Error(errorCode);
      const { uidValidity, retryAnchorUid, failedUids } = result;
      const since = result.activeCursorSince ?? result.retryCursorSince ?? null;
      const progress = (uid: bigint) => repair ? {
        sentRepairUid: uid, sentRepairValidity: uidValidity, sentRepairSince: since,
        sentRepairThroughUid: result.sentThroughUid ?? throughUid ?? null,
      } : {
        sentLastUid: uid, sentUidValidity: uidValidity, sentCursorSince: since, sentHasMore: true,
      };

      errorCode = 'IMAP_SENT_CHECKPOINT';
      // Freeze the bounded window before the first import, including retries after crashes.
      if (retryAnchorUid !== null) await checkpoint(progress(retryAnchorUid));
      const firstGap = failedUids.length ? Math.min(...failedUids) : Infinity;
      for (const message of result.messages) {
        if (message.uid >= firstGap) break;
        errorCode = 'IMAP_SENT_TIMEOUT';
        if (Date.now() >= deadline) throw new Error(errorCode);
        errorCode = 'IMAP_SENT_IMPORT';
        if (message.folder !== folder || message.uidValidity !== uidValidity) throw new Error(errorCode);
        await prisma.withWorkspace(workspaceId, async tx => {
          await requireServiceActor(tx, actor, 'imap_ingest');
          await lockOutreachReplyStop(tx, workspaceId);
          if (input.lease) await requireImapLease(tx, workspaceId, mailboxId, address, input.lease, true);
          const [owned] = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM public.outreach_mailbox
            WHERE workspace_id = ${workspaceId}::uuid AND id = ${mailboxId}::uuid
              AND address = ${address} AND state = 'ACTIVE'
              AND imap_lease_token = ${leaseToken}::uuid AND imap_lease_until > clock_timestamp()
              AND sent_folder = ${folder} AND sent_scope = ${scope}
            FOR NO KEY UPDATE
          `;
          if (!owned || Date.now() >= deadline) throw new Error('IMAP_SENT_LEASE_LOST');
          const outcome = await input.importMessage(tx, {
            workspaceId, mailboxId, address, scope, folder, uidValidity, message,
            crypto: input.crypto, mailLinks: input.mailLinks,
          });
          const counter = outcome === 'imported' ? 'sentImported' : outcome === 'duplicate' ? 'sentDuplicates' : 'sentSkipped';
          await save(tx, { ...progress(BigInt(message.uid)), [counter]: { increment: 1 } });
        });
      }
      if (failedUids.length) {
        errorCode = 'IMAP_SENT_HEADERS_UNAVAILABLE';
        throw new Error(errorCode);
      }
      errorCode = 'IMAP_SENT_CHECKPOINT';
      if (repair && !result.hasMore) {
        await checkpoint({
          sentRepairAt: null, sentLastRepairAt: new Date(), sentRepairThroughUid: null,
          sentRepairUid: null, sentRepairValidity: null, sentRepairSince: null, sentLastError: null,
        });
      } else {
        await checkpoint({
          ...progress(result.scanHighUid), sentLastError: null,
          ...(!repair && { sentHasMore: result.hasMore, sentCursorSince: result.activeCursorSince }),
        });
      }
    } catch (error) {
      await checkpoint({ sentLastError: errorCode, ...(!repair && { sentHasMore: true }) });
      throw error;
    }
  }
}
