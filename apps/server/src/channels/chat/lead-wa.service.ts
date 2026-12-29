import { HttpException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { companyContactKey, normalizeIcebreakerSuggestions, publishedNumberActionValue, whatsappContactKey, WHATSAPP_OPTOUT_FOOTER, type PublishedNumberActionInput } from '@gain-saas/shared';
import { analyzeWhatsappText } from '../../content-evidence/whatsapp-content-guard.js';
import { EngineHttp } from '../../bff/engine-http.js';
import { followupRecord as obj, followupUuid as uuid } from '../../followup/delivery-projection.js';
import { localCompanyCheck } from '../../followup/lead-handoff-verify.js';
import { filterCompliantCompanyChannels } from '../../followup/member-lead-access.js';
import { OutreachT0Service } from '../../outreach/outreach-t0.service.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { PrismaService } from '../../shared/prisma.service.js';
import type { TenantRequestContext as Actor } from '../../tenant/tenant.guard.js';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { ChatCommandService } from './chat-command.service.js';
import { computePhoneFingerprint } from './chat-peer-identity.js';
import { LeadWaConversationService } from './lead-wa-conversation.service.js';
import { LeadWaProgressService } from './lead-wa-progress.service.js';
import { isWaStopped } from './lead-wa-progress-stop.js';

type Row = Record<string, unknown>;
type Target = {
  role?: string; unverified?: boolean;
  id: string; label: string; phone: string; kind: 'phone' | 'whatsapp' | 'published';
  sourceUrl: string | null; contactId: string | null; contactPointId: string | null;
  published?: PublishedNumberActionInput;
};
type Start = { accountId: string; targetId: string; generation: number; requestId: string }
  & ({ text: string; syncOnly?: never } | { syncOnly: true; text?: never });
function fail(code: string, status = 409): never {
  throw new HttpException({ error: { code, message: '请刷新线索，重新核对联系人、联系许可和业务账号。' } }, status);
}
const rows = (v: unknown) => Array.isArray(v) ? v.map(obj).filter((x): x is Row => !!x) : [];
const str = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const digest = (...v: unknown[]) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function source(value: unknown) {
  try {
    const url = new URL(str(value));
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* provenance unavailable */ }
  return null;
}

export function leadWaTargets(pkg: Row, snapshot: Row, detail: Row | null, revision: string) {
  const result: Target[] = [];
  const held = new Set<string>();
  const add = (row: Row, raw: unknown, name: string, contactId: string | null = null,
    pointId: string | null = null, published?: PublishedNumberActionInput) => {
    const phone = whatsappContactKey(str(raw));
    if (!phone || !/^\+[1-9]\d{6,14}$/.test(phone)) return;
    if (obj(row.suppression)?.suppressed || ['INVALID', 'BLOCKED'].includes(str(row.status)) ||
        ['BLOCKED', 'PROFILE_VIEW_ONLY'].includes(str(row.outreach_mode ?? row.outreachMode))) {
      held.add(phone);
      return;
    }
    if (row.review === 'PENDING' || row.verificationState === 'INVALID' || row.status === 'RISKY' ||
        (row.pageLocation === 'image_ocr' && (row.verificationState && row.verificationState !== 'UNKNOWN' ? row.verificationState : row.status) !== 'VALID')) { held.add(phone); return; }
    if (row.phoneExt || row.phone_ext) return;
    const kind = published ? 'published' : (row.type ?? row.channel) === 'whatsapp' ? 'whatsapp' : 'phone';
    const sourceUrl = source(row.sourceUrl ?? row.source_url);
    const id = digest(revision, kind, phone, contactId, pointId, published?.id, sourceUrl, name);
    if (!result.some(t => t.id === id)) result.push({ id, phone, kind, label: name, role: str(row.role).slice(0, 100) || undefined,
      unverified: published ? row.publishedCategory === 'UNVERIFIED' : row.status !== 'VALID', contactId, contactPointId: pointId, sourceUrl, published });
  };
  const company = obj(pkg.company);
  const name = str(company?.name);
  // A blocked channel or a pending number must not reappear as an ordinary telephone fallback.
  for (const row of [...rows(pkg.company_channels), ...rows(pkg.social_profiles)]) {
    if ((row.channel ?? row.platform) !== 'whatsapp') continue;
    const number = whatsappContactKey(str(row.value ?? row.url));
    if (number && (obj(row.suppression)?.suppressed || row.review === 'PENDING' ||
        (row.status != null && row.status !== 'VALID') || row.outreach_mode === 'PROFILE_VIEW_ONLY' || row.outreach_mode === 'BLOCKED')) held.add(number);
  }
  const live = filterCompliantCompanyChannels(pkg);
  const delivered = rows(snapshot.company_channels);
  for (const ch of live.companyChannels) {
    if (!['phone', 'whatsapp'].includes(ch.channel) || ch.status !== 'VALID') continue;
    if (Array.isArray(snapshot.company_channels) && !delivered.some(d =>
      companyContactKey(str(d.channel), str(d.value)) === companyContactKey(ch.channel, ch.value)
      && !obj(d.suppression)?.suppressed && d.status === 'VALID')) continue;
    add({ ...ch }, ch.value, name);
  }
  for (const person of rows(obj(detail?.company)?.contacts)) {
    const id = uuid(person.id);
    if (!id || person.companyId && person.companyId !== company?.canonical_company_id) continue;
    for (const pt of rows(person.contactPoints)) {
      if (obj(person.suppression)?.suppressed || person.nameDerivedPendingReview) {
        const phone = whatsappContactKey(str(pt.value));
        if (phone) held.add(phone);
        continue;
      }
      const point = uuid(pt.id);
      if (point && ['phone', 'whatsapp'].includes(str(pt.type))) add({ ...pt, role: person.title }, pt.value, str(person.fullName) || name, id, point);
    }
  }
  for (const n of rows(detail?.publishedNumbers)) {
    if (!uuid(n.id) || n.companyId !== company?.canonical_company_id || n.scope !== 'PUBLISHED_NUMBER'
      || n.outreachMode !== 'MANUAL_DIRECT' || n.channel !== 'whatsapp' || n.review || obj(n.suppression)?.suppressed !== false) continue;
    const target = publishedNumberActionValue({ channel: 'whatsapp', actionHref: str(n.actionHref), copyValue: null,
      outreachPhoneE164: str(n.outreachPhoneE164), phoneExt: null }, 'open');
    if (!target || (n.publishedCategory === 'UNVERIFIED' && !source(n.sourceUrl))) continue;
    add(n, n.outreachPhoneE164, name, null, null, {
      id: str(n.id), action: 'open', target, confirmedSourceUrl: str(n.sourceUrl) || undefined,
    });
  }
  return result.filter(t => !held.has(t.phone) && (t.contactId || t.kind !== 'phone' ||
    !result.some(other => other.kind !== 'phone' && other.phone === t.phone)));
}

@Injectable()
export class LeadWaService {
  constructor(
    private readonly prisma: PrismaService, private readonly db: ChannelDatabase,
    private readonly engine: EngineHttp, private readonly crypto: PiiCryptoService,
    private readonly policy: OutreachT0Service, private readonly progress: LeadWaProgressService,
    private readonly conversations: LeadWaConversationService, private readonly commands: ChatCommandService,
  ) {}

  private async accounts(ws: string) {
    const { rows } = await this.db.query<{ id: string; label: string; generation: number }>(`
      SELECT a.id, a.display_name AS label, a.connection_generation::int AS generation
        FROM channels.channel_accounts a JOIN channels.workspace_bindings w ON w.workspace_id=a.workspace_id
        JOIN channels.channel_device_sessions s ON s.workspace_id=a.workspace_id AND s.channel_account_id=a.id
          AND s.generation=a.connection_generation AND s.status='connected' AND s.revoked_at IS NULL
       WHERE a.workspace_id=$1 AND w.status='active' AND w.personal_whatsapp_enabled
         AND w.chat_provisioning_state='active' AND a.provider='whatsapp' AND a.status='connected'
         AND a.unbound_at IS NULL AND a.unbind_requested_at IS NULL AND a.chatwoot_inbox_id IS NOT NULL
       ORDER BY a.display_name,a.id`, [ws]);
    return rows;
  }

  private async read(actor: Actor, path: string) {
    const result = await this.engine.call(actor, 'GET', path, { timeoutMs: 8000, redirect: 'error' });
    const data = obj(obj(result.body)?.data);
    if (result.status !== 200 || !data) fail('LEAD_READ_UNAVAILABLE', 503);
    return data;
  }

  private async context(actor: Actor, leadId: string) {
    const ws = actor.workspaceId;
    const progress = await this.progress.history(ws, [leadId], actor);
    if (!progress.allowedLeadIds.includes(leadId)) fail('LEAD_NOT_ASSIGNED', 403);
    const qualified = await this.prisma.withWorkspace(ws, tx => tx.qualifiedLead.findFirst({
      where: { workspaceId: ws, leadId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, snapshot: true },
    }));
    const snap = obj(qualified?.snapshot);
    const companyId = uuid(obj(snap?.company_ref)?.canonical_company_id);
    if (!qualified || !snap || !companyId || snap.redacted || snap.suppressed) fail('LEAD_CHANGED');
    const pkg = await this.read(actor, '/leads/' + leadId + '/package');
    const company = obj(pkg.company);
    const country = str(company?.country);
    if (uuid(pkg.lead_id) !== leadId || uuid(company?.canonical_company_id) !== companyId ||
        !['QUALIFIED','CONTACTED','CONVERTED'].includes(str(pkg.status)) ||
        !['clear','cleared_false_positive','not_screened'].includes(str(obj(pkg.sanctions)?.status))) fail('LEAD_SUPPRESSED');
    const fit = obj(pkg.fit);
    const streaming = fit && ['buyerRunId','buyerVerification','buyerContactEligible'].some(k => Object.hasOwn(fit,k));
    if (!fit || fit.verdict !== 'match' || (streaming &&
        (fit.buyerContactEligible !== true || obj(fit.buyerVerification)?.status !== 'verified'))) fail('BUYER_NOT_ELIGIBLE');
    const name = str(company?.name);
    const local = await localCompanyCheck(this.prisma, actor, leadId, companyId, name, str(company?.domain), this.crypto);
    if (local.suppressed) fail('LEAD_SUPPRESSED');
    const detail = actor.role === 'admin' ? await this.read(actor, '/canonical-companies/' + companyId) : null;
    if (detail && (uuid(obj(detail.company)?.id) !== companyId || obj(detail.company)?.status === 'SUPPRESSED')) fail('COMPANY_SUPPRESSED');
    const targets = leadWaTargets(pkg, snap, detail, qualified.id);
    const accounts = await this.accounts(ws);
    const suggestion = normalizeIcebreakerSuggestions(pkg)[0];
    const opener = suggestion && { en: suggestion.openerEn, zh: suggestion.openerZh };
    return { leadId, companyId, name, country, accounts, targets, opener, history: progress.items, qualifiedLeadId: qualified.id };
  }

  private async restriction(actor: Actor, leadId: string, country: string, target: Target) {
    const ws = actor.workspaceId;
    if (await isWaStopped(this.db, ws, target.phone)) return 'WHATSAPP_SUPPRESSED';
    const input = { leadId, countryCode: country, phone: target.phone, whatsappUrl: target.phone, contactRef: target.contactId };
    const result = await this.policy.check(actor, input);
    const channel = result.channels.whatsapp;
    if (result.blockedAll || !channel.allowed || channel.replyOnly || channel.normalizedPhone !== target.phone.slice(1)) {
      return result.blockCode ?? channel.reasonCode ?? 'REPLY_ONLY';
    }
    if (target.published) {
      const checked = await this.policy.check(actor, { ...input, publishedNumber: target.published });
      if (!checked.publishedNumberAction?.allowed) return 'PUBLISHED_NUMBER_BLOCKED';
    }
    return null;
  }

  async options(actor: Actor, leadId: string) {
    const ctx = await this.context(actor, leadId);
    const targets = [];
    for (const t of ctx.targets) {
      const reason = await this.restriction(actor, leadId, ctx.country, t);
      targets.push({ id: t.id, phone: t.phone, label: t.label, role: t.role, unverified: t.unverified, kind: t.kind, sourceUrl: t.sourceUrl, reason, allowed: !reason });
    }
    return { accounts: ctx.accounts, targets, opener: ctx.opener, company: ctx.name, country: ctx.country, history: ctx.history };
  }

  async start(actor: Actor, leadId: string, input: Start) {
    const { accountId, generation, requestId, targetId } = input;
    const workspaceId = actor.workspaceId;
    const ctx = await this.context(actor, leadId);
    const target = ctx.targets.find(t => t.id === targetId);
    if (!target) fail('CONTACT_CHANGED');
    if (!ctx.accounts.some(a => a.id === accountId && a.generation === generation)) fail('CHANNEL_ACCOUNT_CHANGED');
    const reason = await this.restriction(actor, leadId, ctx.country, target);
    if (reason) fail(reason, 403);
    const text = input.syncOnly ? '' : input.text.trim();
    const content = text.toLowerCase().includes(WHATSAPP_OPTOUT_FOOTER.toLowerCase()) ? text : text + '\n\n' + WHATSAPP_OPTOUT_FOOTER;
    // First-contact text cannot use an attachment, quote, or product evidence binding.
    const analysis = analyzeWhatsappText(content, { attachmentCount: 0 });
    if (analysis.requiresEvidenceOrQuote || analysis.mentionsAttachment) fail('WHATSAPP_FIRST_CONTENT_REQUIRES_REVIEW', 422);
    const customerId = await this.prisma.withWorkspace(workspaceId, async tx => {
      const rows = await tx.followupEngagement.findMany({
        where: { workspaceId, buyerCompanyId: ctx.companyId,
          deliveries: { some: { workspaceId, leadId, qualifiedLeadId: ctx.qualifiedLeadId } } },
        select: { id: true, ownerMembershipId: true }, take: 2,
      });
      if (rows.length !== 1) return;
      const row = rows[0]!;
      if (actor.role === 'admin') return row.id;
      const member = await tx.membership.findFirst({
        where: { workspaceId, userId: actor.userId, status: 'active' }, select: { id: true },
      });
      return member && member.id === row.ownerMembershipId ? row.id : undefined;
    });
    const { conversationId, created, replayed } = await this.conversations.open({
      workspaceId, leadId, customerId, userId: actor.userId, qualifiedLeadId: ctx.qualifiedLeadId, targetId,
      channelAccountId: accountId, generation, requestId, phoneE164: target.phone,
      contactId: target.contactId, contactPointId: target.contactPointId,
      digest: digest(leadId, ctx.qualifiedLeadId, accountId, generation, targetId, input.syncOnly ? null : content),
    });
    if (!created && !replayed) {
      const visible = await this.progress.history(workspaceId, [leadId], actor);
      if (!visible.items.some(c => c.conversationId === conversationId)) fail('CHAT_LEAD_CONFLICT');
      return { conversationId, existing: true, commandId: null };
    }
    await this.recheckOrigin(actor, conversationId, requestId);
    if (input.syncOnly) return { conversationId, existing: false, commandId: null };
    const receipt = await this.commands.submit(actor, conversationId, { content }, 'lead-wa:' + requestId);
    return { conversationId, existing: false, commandId: receipt.commandId };
  }

  async recheckOrigin(actor: Actor, conversationId: string, expectedRequest?: string) {
    const ws = actor.workspaceId;
    const { rows: [origin] } = await this.db.query<{
      lead_id: string; target_id: string; request_id: string; channel_account_id: string;
      contact_id: string | null; contact_point_id: string | null; current_account: string;
      generation: number; phone_fingerprint: string; qualified_lead_id: string; inbound: boolean;
    }>(`SELECT o.*, c.channel_account_id AS current_account, c.last_inbound_at IS NOT NULL AS inbound FROM channels.lead_whatsapp_origins o
       JOIN channels.chat_conversations c ON c.workspace_id=o.workspace_id AND c.id=o.conversation_id
       WHERE o.workspace_id=$1 AND o.conversation_id=$2`, [ws, conversationId]);
    if (expectedRequest && origin?.request_id !== expectedRequest) fail('CHAT_LEAD_CONFLICT');
    if (!origin || (origin.inbound && !expectedRequest)) return;
    const ctx = await this.context(actor, origin.lead_id);
    // History verifies the current account or a proven same-fingerprint rebind. Never
    // transfer an old first-send approval to a new connection or a revised destination.
    const strict = Boolean(expectedRequest);
    const account = ctx.accounts.find(a => a.id === origin.current_account);
    if (!account || !ctx.history.some(c => c.accountId === account.id && c.conversationId === conversationId) ||
        (strict && (ctx.qualifiedLeadId !== origin.qualified_lead_id ||
          account.id !== origin.channel_account_id || account.generation !== origin.generation))) fail('CHAT_LEAD_CONFLICT');
    const candidates = ctx.targets.filter(t => computePhoneFingerprint(ws, t.phone.slice(1)) === origin.phone_fingerprint);
    let target = candidates.find(t => t.id === origin.target_id);
    if (!target && !strict) {
      const prior = await this.prisma.withWorkspace(ws, tx => tx.qualifiedLead.findFirst({
        where: { workspaceId: ws, id: origin.qualified_lead_id, leadId: origin.lead_id }, select: { snapshot: true },
      }));
      if (uuid(obj(obj(prior?.snapshot)?.company_ref)?.canonical_company_id) !== ctx.companyId) fail('CHAT_LEAD_CONFLICT');
      const sameParty = candidates.filter(t => t.contactId === origin.contact_id && t.contactPointId === origin.contact_point_id);
      if (sameParty.length === 1) target = sameParty[0];
      // A member can only use a number independently confirmed by their current public company channels.
      if (!target && actor.role !== 'admin' && candidates.length === 1 && !candidates[0]!.contactId) target = candidates[0];
    }
    if (!target || await this.conversations.find(ws, account.id, target.phone) !== conversationId) fail('CHAT_LEAD_CONFLICT');
    const reason = await this.restriction(actor, ctx.leadId, ctx.country, target);
    if (reason) fail(reason, 403);
  }
}
