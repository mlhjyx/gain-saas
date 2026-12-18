import { timingSafeEqual } from 'node:crypto';
import { commitmentsEnabled, commitmentVersion, eligibleCommitment } from './commitment-source.js';
import type { PurchaseReminderService } from '../../purchases/purchase-reminder.service.js';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { z } from 'zod';
import { CommunicationClient, assertCommunicationEnabled, communicationEnabled } from '../../communication/communication-client.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { PrismaService } from '../../shared/prisma.service.js';
import type { TenantRequestContext as Tenant } from '../../tenant/tenant.guard.js';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { ChatReadRepository, type ChatMessageRow } from './chat-read.repository.js';
import {
  CHAT_COMMUNICATION_SOURCE,
  collectPages,
  textVersion,
  type SyntheticSource,
} from './chat-communication-source.js';
import { TranslationCache, combine, type Part } from './chat-translation-cache.js';
import {
  chatTranslationCacheDigest,
  createChatMasker,
  fitMaskedSuffix,
  maskedCharLength,
  sameChatPlaceholders,
  sanitizeChatForModel,
  sizingMaskedText,
  splitChatForTranslate,
} from './chat-communication-mask.js';

const language = z
  .string()
  .max(35)
  .refine((value) => {
    if (value === 'und') return false;
    try {
      return Intl.getCanonicalLocales(value)[0] === value;
    } catch {
      return false;
    }
  });
const common = {
  requestId: z.uuidv4().transform((x) => x.toLowerCase()),
  startedAt: z.iso
    .datetime({ precision: 3 })
    .refine((x) => {
      const age = Date.now() - Date.parse(x);
      return age >= -60000 && age < 86400000;
    })
    .optional(),
};
const bindingFields = {
  requestId: common.requestId,
  messageId: z.uuid().transform((s) => s.toLowerCase()),
  version: z.string().regex(/^[a-f0-9]{64}$/),
};
const candidateSchema = z.strictObject({ ...bindingFields, startedAt: common.startedAt.unwrap() });
const confirmSchema = z.strictObject({
  ...bindingFields, confirmed: z.literal(true), proof: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.iso.datetime({ precision: 3 }), dueAt: z.iso.datetime(), timeZone: z.string().min(1).max(80),
  note: z.string().trim().min(1).max(400),
});
const translations = z.strictObject({
  ...common,
  targetLanguage: language,
  retryFailed: z.boolean().optional(),
  items: z
    .array(
      z.strictObject({
        messageId: z.uuid().transform((x) => x.toLowerCase()),
        textVersion: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .min(1)
    .max(10)
    .refine((items) => new Set(items.map((i) => i.messageId)).size === items.length),
});
const suggestion = z.strictObject({
  ...common,
  targetLanguage: language.optional(),
  userIntent: z
    .string()
    .trim()
    .min(1)
    .refine(
      (x) =>
        Array.from(x).length <= 2000 &&
        !/[\uD800-\uDFFF]/u.test(x) &&
        !/\p{Cc}/u.test(x.replace(/[\r\n\t]/gu, '')),
    )
    .optional(),
});
const eligible = (r: ChatMessageRow) => r.direction === 'incoming' && r.origin === 'inbound_peer';
const actor = ({ workspaceId, userId, role }: Tenant) => ({ workspaceId, userId, role });
const isolated = () => process.env.NODE_ENV === 'test' && process.env.COMMUNICATION_MODE === 'stub';

@Injectable()
export class ChatCommunicationService {
  private readonly cache: TranslationCache;
  private timer?: NodeJS.Timeout;
  // Cleanup-only scopes survive revocation. They never grant reading or inference.
  private readonly cleanupScopes = new Set<string>();

  constructor(
    @Inject(ChatReadRepository) private readonly repo: ChatReadRepository,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CommunicationClient) private readonly client: CommunicationClient,
    @Inject(ChannelDatabase) db: ChannelDatabase,
    @Inject(PiiCryptoService) crypto: PiiCryptoService,
    @Optional() @Inject(CHAT_COMMUNICATION_SOURCE) private readonly source?: SyntheticSource,
  ) {
    this.cache = new TranslationCache(db, crypto);
  }

  onModuleInit() {
    if (!isolated() || this.source?.mode !== 'stub') return;
    const sweep = () => {
      const spaces = new Set((process.env.COMMUNICATION_AI_WHATSAPP_WORKSPACES ?? '').split(',').map(id => id.trim()));
      if (!isolated()) return;
      for (const id of spaces) if (communicationEnabled('whatsapp', id)) this.cleanupScopes.add(id);
      for (const id of (process.env.COMMUNICATION_CLEANUP_WORKSPACES ?? '').split(',')) {
        if (z.uuid().safeParse(id.trim()).success) this.cleanupScopes.add(id.trim());
      }
      for (const id of this.cleanupScopes) {
        void this.cache.clean(id).catch(() => process.emitWarning('CHAT_TRANSLATION_CLEANUP_FAILED'));
      }
    };
    sweep();
    this.timer = setInterval(sweep, 60000);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async authorize(t: Tenant, conversation: string) {
    const { workspaceId, userId, role } = t;
    assertCommunicationEnabled('whatsapp', workspaceId);
    this.cleanupScopes.add(workspaceId);
    if (
      !isolated() ||
      this.source?.mode !== 'stub' ||
      !z.uuid().safeParse(conversation).success ||
      !(t.exp * 1000 > Date.now())
    )
      throw new NotFoundException();
    const session = await this.prisma.session.findFirst({
      where: {
        jti: t.jti,
        realm: 'tenant',
        subjectType: 'user',
        subjectId: userId,
        workspaceId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { jti: true },
    });
    if (!session) throw new NotFoundException();
    const member = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.membership.findFirst({
        where: {
          workspaceId,
          userId,
          role,
          status: 'active',
          user: { status: 'active' },
          workspace: { status: 'ACTIVE' },
        },
        select: { id: true },
      }),
    );
    if (!member) throw new NotFoundException();
    const conv = await this.repo.getConversation(workspaceId, conversation, userId);
    const binding = conv && (await this.repo.communicationBinding(workspaceId, conversation));
    if (
      !binding ||
      conv.channel_account_id !== binding.channel ||
      conv.chatwoot_conversation_id !== binding.upstream ||
      ![binding.account, binding.inbox, binding.upstream].every((id) => Number.isSafeInteger(+id) && +id > 0)
    )
      throw new NotFoundException();
    return binding;
  }

  private async snapshot(t: Tenant, conversation: string, budget: { ms: number }, ids?: string[], forCommitment = false) {
    const b = await this.authorize(t, conversation);
    const rows = ids
      ? await this.repo.communicationMessages(t.workspaceId, conversation, ids)
      : await this.repo.listMessages(t.workspaceId, conversation, 100, null);
    if (ids && (rows.length !== ids.length || ids.some((id) => !rows.some((r) => r.id === id))))
      throw new NotFoundException();
    if (forCommitment && rows.some(row => !b.fingerprint || row.account_fingerprint !== b.fingerprint ||
        !b.generation || row.connection_generation !== b.generation)) throw new ConflictException('SOURCE_CHANGED');
    const wanted = new Set(
      rows
        .filter(
          (r) =>
            (forCommitment && eligibleCommitment(r)) || eligible(r) || (!ids && r.direction === 'outgoing' && ['saas_web', 'other_device'].includes(r.origin)),
        )
        .map((r) => Number(r.chatwoot_message_id))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    );
    // Reserve pages for the same verified read before and after processing.
    let available = ids ? 3 : 4;
    const deadline = Date.now() + budget.ms;
    const pages = await collectPages(wanted, async (before) => {
      const ms = deadline - Date.now();
      if (ms <= 0 || available-- <= 0) return [];
      let timer: NodeJS.Timeout | undefined;
      try {
        const page = await Promise.race([
          this.source!.page(+b.account, +b.upstream, before),
          new Promise<never>((_, reject) => {
            timer = setTimeout(reject, ms);
          }),
        ]);
        return page.filter(
          (m) =>
            m &&
            String(m.conversation_id) === b.upstream &&
            String(m.account_id) === b.account &&
            String(m.inbox_id) === b.inbox &&
            typeof m.id === 'number' &&
            Number.isSafeInteger(m.id) &&
            m.id > 0 &&
            (!before || m.id < before),
        );
      } catch {
        return [];
      } finally {
        clearTimeout(timer);
      }
    });
    budget.ms = Math.max(0, deadline - Date.now());
    const invalid: string[] = [];
    const texts = new Map<string, string>();
    for (const row of rows) {
      const m = pages.get(Number(row.chatwoot_message_id));
      if (!m) continue;
      if (
        m.private !== false ||
        m.deleted_at ||
        m.deleted ||
        m.content_type !== 'text' ||
        (m.content_attributes as { deleted?: boolean } | null)?.deleted ||
        ![row.direction, row.direction === 'incoming' ? 0 : 1].includes(m.message_type as string) ||
        typeof m.content !== 'string'
      ) {
        invalid.push(row.id);
        continue;
      }
      if (!m.content.trim()) invalid.push(row.id);
      texts.set(row.id, m.content);
    }
    if (invalid.length) await this.cache.invalidate(t.workspaceId, conversation, invalid);
    const signature = JSON.stringify([
      b,
      rows
        .map((r) => [r.id, r.chatwoot_message_id, r.resource_version, r.direction, r.origin, texts.get(r.id)])
        .sort((a, b) => (ids ? String(a[0]).localeCompare(String(b[0])) : 0)),
    ]);
    return { rows, texts, signature };
  }

  async translate(t: Tenant, c: string, body: unknown) {
    const parsed = translations.safeParse(body);
    if (!parsed.success) throw new BadRequestException('INPUT_INVALID');
    const { items, targetLanguage, requestId, startedAt, retryFailed } = parsed.data;
    const ids = items.map((i) => i.messageId);
    const budget = { ms: 10000 };
    const snapshot = await this.snapshot(t, c, budget, ids);
    const parts: Part[] = [];
    const rawChunks = new Map<string, string>();
    const partKey = (p: Part) => JSON.stringify([p.id, p.digest, p.index]);
    const statuses = items.map((item) => {
      const row = snapshot.rows.find((r) => r.id === item.messageId)!;
      const text = snapshot.texts.get(row.id);
      if (!eligible(row) || (text !== undefined && !text.trim())) return 'ineligible';
      const digest = textVersion(t.workspaceId, row, text);
      if (!digest || !text) return 'unavailable';
      if (digest !== item.textVersion) return 'source_changed';
      const clean = sanitizeChatForModel(text);
      if (!clean.trim()) return 'ineligible';
      const cacheDigest = chatTranslationCacheDigest(digest);
      const chunks = splitChatForTranslate(clean, 4000);
      if (!chunks.length) return 'ineligible';
      chunks.forEach((chunk, index) => {
        const part: Part = { id: row.id, digest: cacheDigest, index, text: sizingMaskedText(chunk) };
        parts.push(part);
        rawChunks.set(partKey(part), chunk);
      });
      return null;
    });
    const check = async () => {
      if ((await this.snapshot(t, c, budget, ids)).signature !== snapshot.signature)
        throw new ConflictException('SOURCE_CHANGED');
      await this.authorize(t, c);
    };
    const s = { workspace: t.workspaceId, conversation: c, actor: t.userId, language: targetLanguage };
    let outcomes = new Map<string, string>();
    if (parts.length) {
      await this.authorize(t, c);
      const claim = await this.cache.claim(s, parts, {
        requestId,
        startedAt,
        retry: !!retryFailed,
        fingerprint: this.client.version(actor(t), ['translate', c, parsed.data]),
      });
      outcomes = claim.outcomes;
      if (claim.batch.length) {
        await check();
        const batchRaw = claim.batch.map((p) => rawChunks.get(partKey(p)) ?? p.text);
        const maskSeed = this.client.version(actor(t), ['chat-mask-ref/v1', c, targetLanguage, claim.requestId]);
        const masker = createChatMasker(maskSeed, batchRaw);
        const wireItems = batchRaw.map((chunk, key) => ({ key, text: masker.mask(chunk) }));
        const result = await this.client.invoke(actor(t), {
          task: 'communication.whatsapp_translate',
          requestId: claim.requestId,
          startedAt: claim.startedAt,
          input: { targetLanguage, items: wireItems },
        });
        await check();
        const restoredItems = Array.isArray(result.items)
          ? result.items.map((item) => {
              if (!item || typeof item !== 'object' || item.status !== 'translated') return item;
              const original = wireItems[item.key];
              if (!original || typeof item.translation !== 'string' ||
                  !sameChatPlaceholders(original.text, item.translation)) {
                return { key: item.key, status: 'failed' };
              }
              return { ...item, translation: masker.restore(item.translation) };
            })
          : result.items;
        await this.cache.finish(s, claim, restoredItems);
      }
      await check();
    }
    if (!parts.length) await this.authorize(t, c);
    return {
      items: items.map((item, i) => ({
        ...item,
        ...(statuses[i]
          ? { status: statuses[i] }
          : combine(
              parts.filter((p) => p.id === item.messageId),
              outcomes,
            )),
      })),
    };
  }

  private async commitmentSource(t: Tenant, c: string, item: { messageId: string; version: string }) {
    if (!commitmentsEnabled(t.workspaceId)) throw new NotFoundException();
    const snap = await this.snapshot(t, c, { ms: 10000 }, [item.messageId], true);
    const row = snap.rows[0];
    const text = snap.texts.get(item.messageId);
    if (!row || !text || row.conversation_id !== c ||
        commitmentVersion(t.workspaceId, row, text) !== item.version) {
      throw new ConflictException('SOURCE_CHANGED');
    }
    await this.authorize(t, c);
    if (!commitmentsEnabled(t.workspaceId)) throw new NotFoundException();
    return { text, signature: snap.signature };
  }

  private proof(t: Tenant, c: string, item: { messageId: string; version: string; requestId: string },
    signature: string, expiresAt: string) {
    return this.client.version(actor(t), ['commitment-proof/v1', t.role, c, item.messageId, item.version,
      item.requestId, signature, expiresAt]);
  }

  async commitment(t: Tenant, c: string, raw: unknown) {
    const parsed = candidateSchema.safeParse(raw);
    if (!parsed.success) throw new BadRequestException('INPUT_INVALID');
    const input = parsed.data;
    const source = await this.commitmentSource(t, c, input);
    const expiresAt = new Date(Date.parse(input.startedAt) + 10 * 60_000).toISOString();
    if (Date.parse(expiresAt) <= Date.now()) throw new ConflictException('SOURCE_CHANGED');
    // Keep character offsets so that a masked span can never invent a quote or a date.
    const text = source.text.replace(
      /<[^>]*>|(?:https?:\/\/|www\.)[!-~]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\+?\d[\d ()\u00a0.-]{7,}\d/giu,
      match => /^\d{4}-\d{2}-\d{2}$/u.test(match) ? match : ' '.repeat(match.length),
    );
    if (!text.trim()) return { kind: 'none' };
    const receipt = await this.cache.claim(
      { workspace: t.workspaceId, conversation: c, actor: t.userId, language: 'und' }, [],
      { requestId: input.requestId, startedAt: input.startedAt, retry: false,
        fingerprint: this.client.version(actor(t), ['commitment/v1', c, input, source.signature]) },
    );
    if ((await this.commitmentSource(t, c, input)).signature !== source.signature) throw new ConflictException('SOURCE_CHANGED');
    const result = await this.client.invoke(actor(t), {
      task: 'communication.whatsapp_commitment', requestId: input.requestId, startedAt: receipt.startedAt, input: { text },
    });
    const current = await this.commitmentSource(t, c, input);
    if (source.signature !== current.signature || Date.parse(expiresAt) <= Date.now()) {
      throw new ConflictException('SOURCE_CHANGED');
    }
    if (result.kind === 'none') return { kind: 'none' };
    const { quote, dateHint } = result;
    if (result.kind !== 'candidate' || typeof quote !== 'string' || !quote.trim() || Array.from(quote).length > 400 ||
        !text.includes(quote) || source.text.slice(text.indexOf(quote), text.indexOf(quote) + quote.length) !== quote ||
        (dateHint !== null && (typeof dateHint !== 'string' || !dateHint.trim() || !quote.includes(dateHint)))) {
      throw new ConflictException('SOURCE_CHANGED');
    }
    return { kind: 'candidate', quote, note: quote, dateHint, expiresAt,
      proof: this.proof(t, c, input, source.signature, expiresAt) };
  }

  async confirmCommitment(t: Tenant, c: string, raw: unknown, reminders: Pick<PurchaseReminderService, 'create'>) {
    const parsed = confirmSchema.safeParse(raw);
    if (!parsed.success) throw new BadRequestException('INPUT_INVALID');
    const item = parsed.data;
    const current = await this.commitmentSource(t, c, item);
    if (Date.parse(item.expiresAt) <= Date.now() ||
        !timingSafeEqual(Buffer.from(item.proof, 'hex'),
          Buffer.from(this.proof(t, c, item, current.signature, item.expiresAt), 'hex'))) {
      throw new ConflictException('SOURCE_CHANGED');
    }
    const commandId = this.client.version(actor(t), ['commitment-reminder/v1', c, item.messageId, item.requestId])
      .slice(0, 32).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-8$4-$5');
    const reminder = await reminders.create(t, {
      commandId, conversationId: c, messageId: item.messageId,
      dueAt: item.dueAt, timeZone: item.timeZone, note: item.note,
    }, { expiresAt: item.expiresAt, enabled: () => commitmentsEnabled(t.workspaceId) });
    return { id: reminder.id };
  }

  async suggest(t: Tenant, c: string, body: unknown, locale = 'zh-CN') {
    const parsed = suggestion.safeParse(body);
    if (!parsed.success || !['zh-CN', 'en-US'].includes(locale)) throw new BadRequestException('INPUT_INVALID');
    const { requestId, startedAt, ...options } = parsed.data;
    const sanitizedIntent =
      options.userIntent !== undefined ? sanitizeChatForModel(options.userIntent).trim() : undefined;
    if (options.userIntent !== undefined && (!sanitizedIntent || maskedCharLength(sanitizedIntent) > 2000)) {
      throw new BadRequestException('INPUT_INVALID');
    }
    const budget = { ms: 10000 };
    const snapshot = await this.snapshot(t, c, budget);
    let partial = snapshot.rows.length === 100;
    const readableRows: { direction: 'inbound' | 'outbound'; text: string }[] = [];
    for (const row of snapshot.rows) {
      const raw = snapshot.texts.get(row.id);
      if (!raw) continue;
      const text = sanitizeChatForModel(raw).trim();
      if (text) {
        readableRows.push({ direction: eligible(row) ? 'inbound' : 'outbound', text });
      } else if (raw.trim()) {
        partial = true;
      }
    }
    const newestInboundIndex = readableRows.findIndex((entry) => entry.direction === 'inbound');
    if (newestInboundIndex === -1) throw new BadRequestException('NO_READABLE_INBOUND');
    const reservedInbound = Math.min(maskedCharLength(readableRows[newestInboundIndex]!.text), 4000);
    const messages: { direction: 'inbound' | 'outbound'; text: string }[] = [];
    let remaining = 8000;
    let hasInbound = false;
    for (let idx = 0; idx < readableRows.length; idx++) {
      const entry = readableRows[idx]!;
      const entryMaskedLen = maskedCharLength(entry.text);
      if (!hasInbound && entry.direction === 'outbound') {
        const maxOutbound = remaining - reservedInbound;
        if (messages.length >= 19 || maxOutbound <= 0) {
          partial = true;
          continue;
        }
        if (entryMaskedLen > maxOutbound) {
          partial = true;
          const fitted = fitMaskedSuffix(entry.text, maxOutbound);
          if (fitted.text) {
            messages.unshift({ direction: 'outbound', text: fitted.text });
            remaining -= maskedCharLength(fitted.text);
          }
          continue;
        }
      }
      if (messages.length === 20 || (entryMaskedLen > remaining && (hasInbound || entry.direction !== 'inbound'))) {
        partial = true;
        if (messages.length) break;
      }
      const fitted =
        entryMaskedLen > remaining ? fitMaskedSuffix(entry.text, remaining) : { text: entry.text, truncated: false };
      if (fitted.truncated) partial = true;
      if (!fitted.text) continue;
      messages.unshift({ direction: entry.direction, text: fitted.text });
      if (entry.direction === 'inbound') hasInbound = true;
      remaining -= maskedCharLength(fitted.text);
      if (remaining <= 0) {
        partial ||= idx < readableRows.length - 1;
        break;
      }
    }
    if (!messages.some((m) => m.direction === 'inbound')) throw new BadRequestException('NO_READABLE_INBOUND');
    await this.authorize(t, c);
    const receipt = await this.cache.claim(
      {
        workspace: t.workspaceId,
        conversation: c,
        actor: t.userId,
        language: locale,
      },
      [],
      {
        requestId,
        startedAt,
        retry: false,
        fingerprint: this.client.version(actor(t), ['suggest', c, parsed.data, locale, snapshot.signature]),
      },
    );
    if ((await this.snapshot(t, c, budget)).signature !== snapshot.signature)
      throw new ConflictException('SOURCE_CHANGED');
    await this.authorize(t, c);
    const maskSeed = this.client.version(actor(t), ['chat-mask-ref/v1', c, locale, requestId]);
    const masker = createChatMasker(maskSeed, [
      ...messages.map((m) => m.text),
      ...(sanitizedIntent !== undefined ? [sanitizedIntent] : []),
    ]);
    const result = await this.client.invoke(actor(t), {
      requestId,
      startedAt: receipt.startedAt,
      task: 'communication.whatsapp_suggest',
      input: {
        ...(options.targetLanguage ? { targetLanguage: options.targetLanguage } : {}),
        ...(sanitizedIntent !== undefined ? { userIntent: masker.mask(sanitizedIntent) } : {}),
        messages: messages.map((m) => ({ direction: m.direction, text: masker.mask(m.text) })),
        displayLanguage: locale,
      },
    });
    if ((await this.snapshot(t, c, budget)).signature !== snapshot.signature)
      throw new ConflictException('SOURCE_CHANGED');
    await this.authorize(t, c);
    if (
      (result.kind !== 'needs_language' && result.kind !== 'suggestion') ||
      (options.targetLanguage && (result.kind !== 'suggestion' || result.language !== options.targetLanguage)) ||
      (result.kind === 'suggestion' &&
        (typeof result.reply !== 'string' ||
          !result.reply.trim() ||
          typeof result.displayReply !== 'string' ||
          !result.displayReply.trim() ||
          typeof result.language !== 'string' ||
          result.language === 'und'))
    ) {
      throw new UnprocessableEntityException({ error: { code: 'OUTPUT_INVALID', message: 'OUTPUT_INVALID' } });
    }
    const restored =
      result.kind === 'suggestion'
        ? {
            ...result,
            reply: masker.restore(result.reply as string),
            displayReply: masker.restore(result.displayReply as string),
          }
        : result;
    return partial ? { ...restored, coverage: 'partial' } : restored;
  }
}
