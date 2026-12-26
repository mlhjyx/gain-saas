import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import {
  inspectAttachmentBytes, MAX_CHAT_ATTACHMENT_BYTES, MAX_CHAT_ATTACHMENTS, MAX_CHAT_TOTAL_ATTACHMENT_BYTES,
  mediaCategoryForMimeType, normalizeChatAttachmentMimeType,
} from '../channels/chat/chat-attachment-policy.js';
import { containsInternalInfo, digest } from '../content-evidence/content-evidence.service.js';
import { containsInternalAttachmentInfo } from '../content-evidence/whatsapp-content-guard.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { organizationId } from './employee-organization-access.js';
import { rejectResource, type ResourceGrant } from './employee-resource-access.js';

type Tx = Prisma.TransactionClient;
// Both parts come from the same resourceAccess result, never from the client.
type Grant = ResourceGrant & { membershipId: string };
type QuoteGrant = Extract<Grant, { action: 'quote.read' | 'attachment.read' }>;

export interface EmployeeQuote {
  quoteVersionId: string;
  revision: number;
  status: 'confirmed' | 'approved';
  currency: string;
  unitPrice: string;
  totalPrice: string | null;
  validUntil: string;
}

const sha256 = /^[0-9a-f]{64}$/u;
const text = (max: number) => z.string().min(1).max(max)
  .refine(value => value.trim() !== '' && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value) && !containsInternalInfo(value));
const amount = z.string().regex(/^\d+(?:\.\d{1,6})?$/u).regex(/[1-9]/u);
// Match the closed persisted PurchaseQuoteService terms. The approval digest
// covers fields that must never be included in the employee projection.
const commercial = z.strictObject({
  modelOrOfferingRefs: z.array(text(160)).min(1).max(20),
  quantityTerms: z.strictObject({
    min: amount, max: amount.optional(), unit: text(32), note: text(200).optional(),
  }).refine(({ min, max }) => max === undefined || new Prisma.Decimal(max).gte(min)),
  currency: z.string().regex(/^[A-Z]{3}$/u),
  priceTerms: z.strictObject({
    unitPrice: amount, totalPrice: amount.optional(), basis: text(120).optional(), note: text(300).optional(),
  }),
  incoterm: text(40), namedPlace: text(160),
  leadTimeTerms: z.strictObject({
    value: z.int().positive().max(3650), unit: z.enum(['days', 'business_days', 'weeks']), startEvent: text(120),
  }),
  paymentTerms: text(300), specialDiscount: z.boolean(), pendingFields: z.array(z.never()).length(0),
  renderedSummary: z.string().refine(value => !containsInternalInfo(value)),
});

function currentTime(grant: Grant) {
  const now = Date.now();
  return grant.validFrom instanceof Date && grant.validFrom.getTime() <= now &&
    grant.expiresAt instanceof Date && grant.expiresAt.getTime() > now;
}

// Use the same live approval, on the same recipient, for both the initial
// read and the ciphertext fetch. A sibling approval cannot renew a stale one.
function currentQuote(workspaceId: string, grant: QuoteGrant) {
  return Prisma.sql`
    FROM public.app_employee_resources(${grant.membershipId}::uuid) r
    JOIN public.workspace w ON w.id=public.current_workspace_id()
      AND w.id=${workspaceId}::uuid AND w.status='ACTIVE' AND w.onboarding_completed_at IS NOT NULL
    JOIN public.enterprise e ON e.workspace_id=w.id AND e.verification_status='verified'
    JOIN public.purchase_mode mode ON mode.workspace_id=w.id AND mode.mode='active'
      AND mode.seller_company_id=w.onboarding_company_id
    JOIN public.purchase_project p ON p.workspace_id=w.id AND p.id=r.resource_id
      AND p.owner_membership_id=r.owner_id AND p.seller_company_id=mode.seller_company_id
    JOIN public.membership m ON m.workspace_id=w.id AND m.id=p.owner_membership_id AND m.status='active'
    JOIN public.users u ON u.id=m.user_id AND u.status='active'
    JOIN public.purchase_quote_version q ON q.workspace_id=p.workspace_id AND q.project_id=p.id
      AND q.seller_company_id=p.seller_company_id AND q.buyer_id=p.buyer_id AND q.id=r.quote_version_id
    JOIN public.purchase_buyer b ON b.workspace_id=q.workspace_id AND b.id=q.buyer_id
      AND b.seller_company_id=q.seller_company_id
    WHERE public.app_employee_undisputed() AND r.grant_id=${grant.grantId}::uuid
      AND r.action=${grant.action} AND r.scope=${grant.scope} AND r.field_scope=${grant.fieldScope}
      AND r.purpose='project' AND r.revision=${grant.revision}
      AND r.resource_id=${grant.resourceId}::uuid AND r.owner_id=${grant.ownerMembershipId}::uuid
      AND r.quote_version_id=${grant.quoteVersionId}::uuid
      AND r.attachment_id IS NOT DISTINCT FROM ${grant.attachmentId}::uuid
      AND r.content_hash IS NOT DISTINCT FROM ${grant.contentHash}::text
      AND r.valid_from<=clock_timestamp() AND r.expires_at>clock_timestamp()
      AND q.superseded_by_id IS NULL AND q.revoked_by_membership_id IS NULL AND q.revoked_at IS NULL
      AND q.revoke_reason IS NULL AND q.revision>0 AND isfinite(q.valid_until) AND q.valid_until>clock_timestamp()
      AND ((q.status='confirmed' AND NOT q.special_discount AND q.confirmed_by_membership_id IS NOT NULL
        AND isfinite(q.confirmed_at) AND q.confirmed_at<=clock_timestamp())
      OR (q.status='approved' AND isfinite(q.approved_at) AND q.approved_at<=clock_timestamp() AND EXISTS (
        SELECT FROM public.membership approver JOIN public.users au ON au.id=approver.user_id
        WHERE approver.workspace_id=w.id AND approver.id=q.approved_by_membership_id
          AND approver.role='admin' AND approver.status='active' AND au.status='active'
      )))
      AND NOT EXISTS (
        SELECT FROM public.purchase_quote_version newer
        WHERE newer.workspace_id=q.workspace_id AND newer.quote_id=q.quote_id
          AND newer.revision>q.revision AND newer.status IN ('confirmed','approved')
      )
      AND EXISTS (
        SELECT FROM public.purchase_link l
        JOIN public.purchase_source s ON s.workspace_id=l.workspace_id AND s.id=l.source_id
        WHERE l.workspace_id=p.workspace_id AND l.project_id=p.id AND l.active
          AND s.seller_company_id=p.seller_company_id AND s.origin='chat' AND s.thread_id=q.conversation_id
      )`;
}

async function verified(tx: Tx, workspaceId: string, grant: QuoteGrant) {
  if (!currentTime(grant) || grant.purpose !== 'project' ||
      ![workspaceId, grant.membershipId, grant.ownerMembershipId, grant.grantId, grant.resourceId, grant.quoteVersionId]
        .every(id => organizationId.safeParse(id).success)) return null;
  const rows = await tx.$queryRaw<Array<{
    id: string; revision: number; status: EmployeeQuote['status']; validUntil: Date;
    terms: unknown; termsDigest: string; manifest: string;
  }>>`
    SELECT q.id,q.revision,q.status,q.valid_until AS "validUntil",q.terms_digest AS "termsDigest",
      q.attachment_manifest_digest AS manifest,
      jsonb_build_object('modelOrOfferingRefs',q.model_or_offering_refs,'quantityTerms',q.quantity_terms,
        'currency',q.currency,'priceTerms',q.price_terms,'incoterm',q.incoterm,'namedPlace',q.named_place,
        'leadTimeTerms',q.lead_time_terms,'paymentTerms',q.payment_terms,'specialDiscount',q.special_discount,
        'pendingFields',q.pending_fields,'renderedSummary',q.rendered_summary) AS terms
    ${currentQuote(workspaceId, grant)}
    ${grant.action === 'attachment.read' ? Prisma.sql`AND EXISTS (
      SELECT FROM public.purchase_quote_attachment a
      WHERE a.workspace_id=q.workspace_id AND a.quote_version_id=q.id AND a.id=r.attachment_id AND a.sha256=r.content_hash
    )` : Prisma.empty}`;
  if (rows.length !== 1) return null;
  const row = rows[0];
  const terms = commercial.safeParse(row.terms);
  const validUntil = row.validUntil.toISOString();
  if (!terms.success || digest({ ...terms.data, validUntil }) !== row.termsDigest ||
      row.validUntil.getTime() <= Date.now() || !currentTime(grant)) return null;
  const { currency, priceTerms } = terms.data;
  const summary: EmployeeQuote = {
    quoteVersionId: row.id, revision: row.revision, status: row.status, currency,
    unitPrice: priceTerms.unitPrice, totalPrice: priceTerms.totalPrice ?? null, validUntil,
  };
  return { summary, manifest: row.manifest, deadline: row.validUntil.getTime() };
}

export async function readEmployeeQuote(tx: Tx, workspaceId: string, grant: Grant): Promise<EmployeeQuote | null> {
  if (grant.action !== 'quote.read' || grant.fieldScope !== 'quote.summary' ||
      grant.attachmentId !== null || grant.contentHash !== null) return null;
  return (await verified(tx, workspaceId, grant))?.summary ?? null;
}

export async function readEmployeeQuoteAttachment(
  tx: Tx, workspaceId: string, grant: Grant, crypto: Pick<PiiCryptoService, 'decryptSecret'>,
): Promise<{ bytes: Buffer; mimeType: string } | null> {
  if (grant.action !== 'attachment.read' || grant.fieldScope !== 'attachment.file' ||
      !organizationId.safeParse(grant.attachmentId).success || !sha256.test(grant.contentHash)) return null;
  const quote = await verified(tx, workspaceId, grant);
  if (!quote) return null;

  // Validate the version's ordered manifest without fetching any sibling file.
  const files = await tx.purchaseQuoteAttachment.findMany({
    where: { workspaceId, quoteVersionId: grant.quoteVersionId }, orderBy: { ordinal: 'asc' },
    take: MAX_CHAT_ATTACHMENTS + 1,
    select: { id: true, ordinal: true, originalFilename: true, verifiedMimeType: true, byteLength: true, sha256: true },
  });
  if (!files.length || files.length > MAX_CHAT_ATTACHMENTS ||
      files.some((file, i) => file.ordinal !== i || file.byteLength <= 0 || file.byteLength > MAX_CHAT_ATTACHMENT_BYTES) ||
      files.reduce((n, file) => n + file.byteLength, 0) > MAX_CHAT_TOTAL_ATTACHMENT_BYTES ||
      digest(files.map(file => ({
        ordinal: file.ordinal, filename: file.originalFilename, mime: file.verifiedMimeType, sha256: file.sha256,
      }))) !== quote.manifest) return null;
  const selected = files.find(file => file.id === grant.attachmentId);
  if (!selected || selected.sha256 !== grant.contentHash || containsInternalInfo(selected.originalFilename)) return null;
  const mimeType = normalizeChatAttachmentMimeType(selected.verifiedMimeType);
  // The quote writer permits the chat document and image formats except ZIP.
  if (!mimeType || mimeType !== selected.verifiedMimeType || mimeType === 'application/zip' ||
      !['document', 'image'].includes(mediaCategoryForMimeType(mimeType))) return null;

  // Quote attachments are immutable. Recheck the live grant and series just
  // before reading the approved ciphertext, with an explicit size ceiling.
  const encodedLength = 4 * Math.ceil(selected.byteLength / 3);
  const [file] = await tx.$queryRaw<Array<{ ciphertext: string }>>`
    SELECT a.content_ciphertext AS ciphertext FROM public.purchase_quote_attachment a
    WHERE a.workspace_id=${workspaceId}::uuid AND a.id=${grant.attachmentId}::uuid
      AND a.quote_version_id=${grant.quoteVersionId}::uuid AND a.sha256=${grant.contentHash}
      AND a.byte_length=${selected.byteLength} AND a.ordinal=${selected.ordinal}
      AND octet_length(a.content_ciphertext)<=${4 * Math.ceil(encodedLength / 3) + 128}
      AND EXISTS (SELECT 1 ${currentQuote(workspaceId, grant)}
        AND q.id=a.quote_version_id AND q.attachment_manifest_digest=${quote.manifest}
        AND (SELECT count(*) FROM public.purchase_quote_attachment f
          WHERE f.workspace_id=q.workspace_id AND f.quote_version_id=q.id)=${files.length})`;
  if (!file || !currentTime(grant) || quote.deadline <= Date.now()) return null;
  let encoded: string;
  try {
    encoded = crypto.decryptSecret(workspaceId, file.ciphertext, 'purchase_quote_attachment');
  } catch {
    rejectResource('EMPLOYEE_RESOURCE_UNAVAILABLE');
  }
  if (encoded.length !== encodedLength) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== selected.byteLength || bytes.toString('base64') !== encoded ||
      createHash('sha256').update(bytes).digest('hex') !== grant.contentHash) return null;
  const inspected = inspectAttachmentBytes(bytes, mimeType, selected.originalFilename);
  if (!inspected.ok || inspected.mimeType !== mimeType || inspected.filename !== selected.originalFilename ||
      containsInternalAttachmentInfo({ filename: inspected.filename, mimeType, bytes }) ||
      !currentTime(grant) || quote.deadline <= Date.now()) return null;
  return { bytes, mimeType };
}
