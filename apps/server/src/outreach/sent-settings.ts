import type { OutreachMailbox } from '@prisma/client';

export const resetSentSync = {
  sentFolder: null, sentScope: 'threads', sentUidValidity: null, sentLastUid: null,
  sentCursorSince: null, sentLastPolledAt: null, sentLastError: null, sentHasMore: false,
  sentRepairAt: null, sentLastRepairAt: null, sentRepairUid: null, sentRepairValidity: null,
  sentRepairThroughUid: null, sentRepairSince: null, sentImported: 0, sentSkipped: 0, sentDuplicates: 0,
};

function safeCode(value?: string | null) {
  return value ? (/^(?:IMAP|SENT)_[A-Z_]{1,80}$/.test(value) ? value : 'IMAP_FAILED') : null;
}

export function mailboxProgress(row: Partial<OutreachMailbox>) {
  return {
    sentSync: {
      folder: row.sentFolder ?? null, scope: row.sentScope === 'contacts' ? 'contacts' : 'threads',
      lastPolledAt: row.sentLastPolledAt ?? null, error: safeCode(row.sentLastError), hasMore: !!row.sentHasMore,
      repairAt: row.sentRepairAt ?? null, lastRepairAt: row.sentLastRepairAt ?? null,
      imported: row.sentImported ?? 0, skipped: row.sentSkipped ?? 0, duplicates: row.sentDuplicates ?? 0,
      lastUid: row.sentLastUid?.toString() ?? null,
    },
    inboxSync: {
      lastPolledAt: row.imapLastPolledAt ?? null, error: safeCode(row.imapLastError),
      lastUid: row.imapLastUid?.toString() ?? null, backoffUntil: row.imapBackoffUntil ?? null,
    },
  };
}
