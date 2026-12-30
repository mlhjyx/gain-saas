import * as z from 'zod/mini';
import { httpGet, httpPatch, httpPost } from '../http';
import { listMailboxes } from './settings';

const nullableText = z.nullable(z.string());
const activity = z.object({
  id: z.uuid(),
  kind: z.enum(['reply', 'outbound']),
  at: z.string(),
  account: z.string(),
  customer: nullableText,
  subject: nullableText,
  sourceAt: nullableText,
  inboundAt: nullableText,
});

export async function listSentHistory(before: string | undefined, signal: AbortSignal) {
  const result = await httpGet<unknown>('/outreach/replies/sent-history', {
    params: { before }, noStore: true, signal,
  });
  return z.array(activity).parse(result);
}

const progress = {
  lastPolledAt: nullableText,
  lastUid: nullableText,
  error: nullableText,
};

// Keep only the fields needed for the dialog. A missing binding timestamp
// must not be treated as an explicit null supplied by the mailbox service.
const mailbox = z.object({
  id: z.uuid(),
  address: z.string(),
  state: z.string(),
  hasCredentials: z.boolean(),
  credentialsUpdatedAt: nullableText,
  imapHost: nullableText,
  imapMailbox: z.string(),
  inboxSync: z.object({ ...progress, backoffUntil: nullableText }),
  sentSync: z.object({
    ...progress,
    folder: nullableText,
    scope: z.enum(['threads', 'contacts']),
    repairAt: nullableText,
    lastRepairAt: nullableText,
    hasMore: z.boolean(),
    imported: z.number(),
    skipped: z.number(),
    duplicates: z.number(),
  }),
});

export type SyncMailbox = z.infer<typeof mailbox>;
export type SentSyncSettings = Pick<SyncMailbox['sentSync'], 'folder' | 'scope'>;

export async function getSyncMailbox(id: string, signal: AbortSignal) {
  const rows = await listMailboxes(signal);
  return mailbox.parse(rows.find(row => row.id === id));
}

export async function configureSentSync(box: SyncMailbox, settings: SentSyncSettings) {
  const result = await httpPatch<unknown>(`/outreach/mailboxes/${encodeURIComponent(box.id)}/sent-sync`, {
    folder: settings.folder, scope: settings.scope, credentialsUpdatedAt: box.credentialsUpdatedAt,
  }, { noStore: true });
  const updated = mailbox.parse(result);
  if (updated.id !== box.id || updated.sentSync.folder !== settings.folder || updated.sentSync.scope !== settings.scope) {
    throw new Error('Unexpected sync settings receipt');
  }
  return updated;
}

export async function repairSentSync(box: SyncMailbox) {
  const result = await httpPost<unknown>(`/outreach/mailboxes/${encodeURIComponent(box.id)}/sent-repair`, {
    credentialsUpdatedAt: box.credentialsUpdatedAt,
  }, { noStore: true });
  const updated = mailbox.parse(result);
  if (updated.id !== box.id || !updated.sentSync.repairAt || updated.sentSync.folder !== box.sentSync.folder
    || updated.sentSync.scope !== box.sentSync.scope) {
    throw new Error('Unexpected sync repair receipt');
  }
  return updated;
}
