import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { z } from "zod";
import { htmlMailReplyParts, isMailSignoffLine, stripQuotedReplyText } from "../outreach/outreach-email-ingest.js";
import type { OutreachImapPoller } from "../outreach/outreach-imap.poller.js";
import { PrismaService } from "../shared/prisma.service.js";
import {
  type Actor,
  CommunicationClient,
  assertCommunicationEnabled,
} from "./communication-client.js";

// Bind explicitly to an isolated reader. Never fall back to the live mailbox provider.
export const MAIL_AI_READER = Symbol("MAIL_AI_READER");
type Reader = Pick<OutreachImapPoller, "readReplyBody">;
type Piece = { index: number; kind: "subject" | "body"; text: string };
type Task =
  | "communication.mail_localize"
  | "communication.mail_analyze"
  | "communication.mail_reply";

const request = {
  requestId: z.string().regex(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i),
  startedAt: z
    .string()
    .datetime({ precision: 3 })
    .refine((value) => {
      const age = Date.now() - Date.parse(value);
      return age >= -60000 && age < 86400000 && new Date(value).toISOString() === value;
    }),
};
const anyLanguage = z
  .string()
  .max(64)
  .refine((value) => {
    try {
      return Intl.getCanonicalLocales(value)[0] === value;
    } catch {
      return false;
    }
  });
const language = anyLanguage.refine((value) => value !== "und");
const text = (limit: number) =>
  z
    .string()
    .refine(
      (value) =>
        !!value.trim() &&
        [...value].length <= limit &&
        !/[\uD800-\uDFFF]/u.test(value) &&
        !/[\p{Cc}]/u.test(value.replace(/[\r\n\t]/gu, "")),
    );
const header = () => text(300).refine((s) => !/[\r\n\u2028\u2029]/u.test(s));
const localize = z
  .object({
    ...request,
    mode: z.enum(["draft", "points"]),
    targetLanguage: language,
    region: text(120).optional(),
    purpose: text(8000).optional(),
    subject: header().optional(),
    text: text(8000),
  })
  .strict()
  .refine(
    (v) =>
      (v.mode !== "points" || !!v.purpose) &&
      [...[v.region, v.purpose, v.subject, v.text].join("")].length <= 8000,
  );
const checksOut = z.array(text(2000)).max(5);
const localizeOut = z.strictObject({ subject: header(), body: text(20000), questions: checksOut });
const translateOut = z.strictObject({ translation: text(20000) });
const overviewOut = z.strictObject({
  summary: text(600),
  intent: z.enum(["inquiry", "interested", "declined", "unclear"]),
  evidence: z.array(text(8000)).max(3),
  sourceLanguage: anyLanguage,
  languageState: z.enum(["single", "mixed", "unknown"]),
});
const draftOut = z.union([
  z.strictObject({ kind: z.literal("needs_language") }),
  z.strictObject({
    kind: z.literal("draft"),
    body: text(20000),
    displayBody: text(20000),
    checks: checksOut,
    language,
  }),
]);
function parseOutput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw new UnprocessableEntityException({
      error: { code: "OUTPUT_INVALID", message: "OUTPUT_INVALID" },
    });
  return parsed.data;
}
const sourceVersion = z.string().regex(/^[a-f0-9]{64}$/);
const analysis = z
  .object({
    ...request,
    sourceVersion,
    targetLanguage: language,
    action: z.enum(["overview", "translate"]),
    pieceIndex: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((v) => (v.action === "translate") === (v.pieceIndex !== undefined));
const draft = z
  .object({
    ...request,
    sourceVersion,
    userPoints: text(2000),
    targetLanguage: language.optional(),
  })
  .strict();

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw new BadRequestException({
      error: { code: "INPUT_INVALID", message: "请检查邮件输入和语言" },
    });
  return parsed.data;
}
function changed(): never {
  throw new ConflictException({
    error: { code: "SOURCE_CHANGED", message: "原文已变化，请重新打开来信" },
  });
}
function unavailable(): never {
  throw new UnprocessableEntityException({
    error: { code: "SOURCE_UNAVAILABLE", message: "无法确认本次正文，请重新读取原文" },
  });
}

const MASK_RE =
  /(?:[\w.+-]{1,64}@[\w.-]{1,255}\.[a-z]{2,}|\+\d[\d ()-]{6,}\d|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b)/gi;

const SINGLE_LINE_SENDER_HEADER_RE =
  /^\s*[*_]{0,2}(?:From|Von|发件人|寄件者|差出人|보낸\s*사람|От|Kimden|Od)\s*[:：][*_]{0,2}/iu;
const ANY_MAIL_HEADER_RE =
  /^\s*[*_]{0,2}(?:From|Von|To|Cc|Sent|Subject|Date|De|Envoyé|Objet|Gesendet|An|Betreff|Asunto|Enviado|Enviada\s+em|Para|Assunto|Oggetto|Inviato|Da|Van|发件人|寄件者|差出人|보낸\s*사람|收件人|主题|日期|时间|发送时间|送信日時|宛先|件名|보낸\s*날짜|받는\s*사람|제목|От|Кому|Тема|Дата|Kimden|Kime|Konu|Tarih|Od|Do|Temat|Data|من|إلى|التاريخ|الموضوع)\s*[:：][*_]{0,2}/iu;
const SHORT_SENDER_EMAIL_HEADER_RE =
  /^\s*[*_]{0,2}(?:De|Da|Van)\s*[:：][*_]{0,2}\s*[^\n]*[^\s<>]+@[^\s<>]+/iu;
const QUOTE_CUT_RE =
  /^\s*(?:-{2,}\s*(?:Original|Forwarded|Urspr[üu]ngliche|Weitergeleitete|Message\s+(?:d['’]origine|original|transf[ée]r[ée])|Mensaje\s+(?:original|reenviado)|Messaggio\s+(?:originale|inoltrato)|Mensagem\s+(?:original|encaminhada)|Oorspronkelijk\s+bericht|原始|转发|轉發|元のメッセージ|転送されたメッセージ|원본\s*메시지|Пересланное\s+сообщение|Исходное\s+сообщение)|_{5,}\s*$|Begin forwarded message\s*:|--\s*$|On\s+[^\n]{3,160}(?:\s+|\n(?:[^\n]{0,120}\s+)?|\n[^\n]{0,120}\n(?:[^\n]{0,120}\s+)?)wrote\s*:|Am\s+[^\n]{3,160}(?:\s+|\n(?:[^\n]{0,120}\s+)?|\n[^\n]{0,120}\n(?:[^\n]{0,120}\s+)?)schrieb\s+[^\n]{1,120}(?:\n[^\n]{0,120}){0,2}\s*:|Le\s+[^\n]{3,160}(?:\s+|\n(?:[^\n]{0,120}\s+)?|\n[^\n]{0,120}\n(?:[^\n]{0,120}\s+)?)a\s+[ée]crit\s*:|El\s+[^\n]{3,160}(?:\s+|\n(?:[^\n]{0,120}\s+)?|\n[^\n]{0,120}\n(?:[^\n]{0,120}\s+)?)escribi[óo]\s*:|Il(?:\s+giorno)?\s+[^\n]{3,160}(?:\s+|\n(?:[^\n]{0,120}\s+)?|\n[^\n]{0,120}\n(?:[^\n]{0,120}\s+)?)ha\s+scritto\s*:|Em\s+[^\n]{3,160}(?:\s+|\n(?:[^\n]{0,120}\s+)?|\n[^\n]{0,120}\n(?:[^\n]{0,120}\s+)?)escreveu\s*:|Op\s+[^\n]{3,160}(?:\s+|\n(?:[^\n]{0,120}\s+)?|\n[^\n]{0,120}\n(?:[^\n]{0,120}\s+)?)schreef\s+[^\n]{1,120}(?:\n[^\n]{0,120}){0,2}\s*:|在\s*[^\n]{3,160}(?:\s*|\n[^\n]{0,120}\s*|\n[^\n]{0,120}\n[^\n]{0,120}\s*)[写寫]道\s*[:：]|\d{4}(?:年\d{1,2}月\d{1,2}日|[/-]\d{1,2}[/-]\d{1,2})[^\n]{0,120}(?:\n[^\n]{0,80}){0,2}(?:[写寫]道|<[^<>\s]+@[^<>\s]+>|様|さん|のメッセージ|書きました)\s*[:：]|\d{4}년\s*\d{1,2}월\s*\d{1,2}일[^\n]{0,120}(?:\n[^\n]{0,80}){0,2}작성\s*[:：]|Dnia\s+[^\n]{3,160}(?:\n[^\n]{0,120}){0,2}napisał(?:\(a\))?\s*:|Vào\s+[^\n]{3,160}(?:\n[^\n]{0,120}){0,2}đã\s+viết\s*:|[^\n]{3,160}tarihinde[^\n]{1,120}(?:\n[^\n]{0,120})?şunu\s+yazdı\s*:|[^\n]{3,160}(?:г\.|@)[^\n]{0,120}(?:\n[^\n]{0,120})?написал(?:\(а\))?\s*:)/imu;
const TOP_ATTR_RE =
  /^(?:On\s+.+wrote\s*:|Am\s+.+schrieb\s+.+:|Le\s+.+a\s+[ée]crit\s*:|El\s+.+escribi[óo]\s*:|Il(?:\s+giorno)?\s+.+ha\s+scritto\s*:|Em\s+.+escreveu\s*:|Op\s+.+schreef\s+.+:|在\s*.+[写寫]道\s*[:：]|\d{4}(?:年\d{1,2}月\d{1,2}日|[/-]\d{1,2}[/-]\d{1,2}).+(?:[写寫]道|<[^<>\s]+@[^<>\s]+>|様|さん|のメッセージ|書きました)\s*[:：]|\d{4}년\s*\d{1,2}월\s*\d{1,2}일.+작성\s*[:：]|Dnia\s+.+napisał(?:\(a\))?\s*:|Vào\s+.+đã\s+viết\s*:|.+tarihinde.+şunu\s+yazdı\s*:|.+написал(?:\(а\))?\s*:)$/iu;

const SWEDISH_ATTR_RE = /^[ \t]*Den[ \t]+\d{1,2}[ \t]+[^\n]{1,120}\bskrev[ \t]+[^\n]{1,120}:[ \t]*$/imu;

function maskedSize(value: string, visibleHtml = false) {
  return [...sanitizeForModel(value, visibleHtml).replace(MASK_RE, "[P0000000000000000]")].length;
}

function fitPrefix(chars: string[], start: number, maxLimit: number, visibleHtml = false): number {
  let lo = start + 1;
  let hi = Math.min(start + maxLimit, chars.length);
  const fitsAll = maskedSize(chars.slice(start, hi).join(""), visibleHtml) <= maxLimit;
  if (hi === chars.length && fitsAll) return hi;
  if (fitsAll) {
    lo = hi;
  } else {
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (maskedSize(chars.slice(start, mid).join(""), visibleHtml) <= maxLimit) lo = mid;
      else hi = mid - 1;
    }
  }
  const slice = chars.slice(start, lo);
  const nl = slice.lastIndexOf("\n");
  if (nl > 0) {
    const candidate = slice.slice(0, nl + 1).join("");
    if (sanitizeForModel(candidate, visibleHtml).trim() && maskedSize(candidate, visibleHtml) <= maxLimit)
      return start + nl + 1;
  }
  let ws = -1;
  for (let i = slice.length - 1; i > 0; i--) {
    if (/\s/u.test(slice[i]!)) {
      ws = i;
      break;
    }
  }
  if (ws > 0) {
    const candidate = slice.slice(0, ws + 1).join("");
    if (sanitizeForModel(candidate, visibleHtml).trim() && maskedSize(candidate, visibleHtml) <= maxLimit)
      return start + ws + 1;
  }
  return lo;
}

function sanitizeHeader(raw: string) {
  const cleaned = raw
    .replace(/[\uD800-\uDFFF]/gu, " ")
    .replace(/[\r\n\u2028\u2029\p{Cc}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";
  const chars = [...cleaned];
  return chars.slice(0, fitPrefix(chars, 0, 300)).join("").trim();
}

function split(subject: string, body: string, visibleHtml: boolean) {
  const pieces: Piece[] =
    subject && sanitizeForModel(subject).trim() ? [{ index: 0, kind: "subject", text: subject }] : [];
  let index = 1;
  const chars = [...body];
  for (let start = 0; start < chars.length;) {
    const end = fitPrefix(chars, start, 4000, visibleHtml);
    const part = chars.slice(start, end).join("");
    if (sanitizeForModel(part, visibleHtml).trim()) pieces.push({ index: index++, kind: "body", text: part });
    start = end;
  }
  return pieces;
}

function stripLeadingQuotedBlock(input: string) {
  const lines = input.split("\n");
  let firstNonBlank = 0;
  while (firstNonBlank < lines.length && !lines[firstNonBlank]!.trim()) firstNonBlank++;
  const firstQuote = lines.findIndex((line, i) => i > firstNonBlank && line.trim().startsWith(">"));
  if (firstQuote > firstNonBlank) {
    const attrLines = lines
      .slice(firstNonBlank, firstQuote)
      .map((l) => l.trim())
      .filter(Boolean);
    if (attrLines.length > 0 && attrLines.length <= 3) {
      const attr = attrLines.join(" ");
      if (TOP_ATTR_RE.test(attr) || SWEDISH_ATTR_RE.test(attr)) {
        let end = firstQuote;
        while (end < lines.length && lines[end]!.trim().startsWith(">")) end++;
        if (end < lines.length && !lines[end]!.trim()) {
          const rest = lines.slice(end + 1).join("\n").trim();
          if (rest) return rest;
        }
      }
    }
  }
  return input;
}

function cutHeaderQuotes(input: string) {
  const lines = input.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (SINGLE_LINE_SENDER_HEADER_RE.test(line) || SHORT_SENDER_EMAIL_HEADER_RE.test(line)) {
      return lines.slice(0, i).join("\n");
    }
    if (ANY_MAIL_HEADER_RE.test(line)) {
      let next = i + 1;
      while (next < lines.length && !lines[next]!.trim() && next - i <= 2) next++;
      if (next < lines.length && ANY_MAIL_HEADER_RE.test(lines[next]!)) {
        return lines.slice(0, i).join("\n");
      }
    }
  }
  return input;
}

function readable(format: string, raw: string) {
  const { body, current: own } =
    format === "html" ? htmlMailReplyParts(raw) : { body: raw, current: raw };
  const normalizedOwn = own
    .replace(/\r\n?/g, "\n")
    .replace(/^([ \t\u00A0]*)(?:[＞|»│][ \t\u00A0]*)+/gm, "$1> ")
    .replace(/^[ \t\u00A0]+>/gm, ">");
  const stripped = stripQuotedReplyText(stripLeadingQuotedBlock(normalizedOwn));
  const current = cutHeaderQuotes(stripped).split(QUOTE_CUT_RE, 1)[0]!
    .split(SWEDISH_ATTR_RE, 1)[0]!.trim();
  return { body: body.trim(), current };
}

function sanitizeForModel(value: string, visibleHtml = false) {
  return value
    .replace(
      /<(script|style|head|title|iframe|object|noscript|svg|math)\b[\s\S]*?(?:<\/\1\s*>|$)/gi,
      " ",
    )
    .replace(/<([\w.+-]{1,64}@[\w.-]{1,255})>/gi, "$1")
    .replace(/<\/?[a-z][^<>]*>/gi, (tag) =>
      // Visible HTML can spell a specification as &lt;DN50&gt;.
      visibleHtml && /^<[A-Z][A-Z0-9-]*\d[A-Z0-9.-]*>$/u.test(tag) ? tag : " ",
    )
    .replace(/(?:https?:\/\/|www\.|ftp:\/\/|data:|cid:)[^\s<>]+/gi, " ")
    .replace(/-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,48}PRIVATE KEY-----|$)/g, " ")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, " ")
    .replace(
      /\b(?:(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g,
      " ",
    )
    .replace(/[\uD800-\uDFFF]/gu, " ")
    .replace(/(?!\r|\n|\t)\p{Cc}/gu, " ");
}

const normalize = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();
const SALUTATION_OPENING_RE =
  /^(?:hi|hello|dear|greetings|good (?:morning|afternoon|evening)|bonjour|bonsoir|salut|hallo|guten (?:morgen|tag|abend)|sehr geehrte[nr]?|hola|estimad[oa]s?|buenos días|buongiorno|buonasera|ciao|hej|olá)(?: (.+))?$/iu;
const CHINESE_SALUTATION_RE =
  /^(?:(?:(?:\p{Script=Han}{1,4}(?:经理|总|先生|女士|老师)?|\p{Script=Latin}[\p{Script=Latin}\p{M}'’-]*)[,， ]*)?(?:您|你)好|(?:大家|各位|诸位)好)$/u;
const NAME_WORD_RE = /^\p{Lu}[\p{L}\p{M}]*(?:['’.-]\p{L}[\p{L}\p{M}]*)*\.?$/u;
const ADDRESS_WORD_RE = /^(?:all|everyone|there|sales|team|sir|madam|tous|toutes)$/iu;
const ADDRESS_JOINER_RE = /^(?:or|and|und|et|à|y)$/iu;
const CLAUSE_WORD_RE =
  /^(?:i|we|you|he|she|they|it|not|no|never|hardly|neither|nor|don't|doesn't|can't|cannot|won't|wouldn't|if|unless|until|only|except|without|maybe|perhaps|nous|vous|ne|pas|jamais|wir|ich|nicht|kein\p{L}*|non|nessun\p{L}*|nunca|ningún\p{L}*)$/iu;
const SHORT_COURTESY_RE = /^(?:(?:thanks|谢谢)[,!，！.。]?|best[,，])$/iu;

function isSalutationLine(line: string): boolean {
  const folded = normalize(line);
  const bare = folded.replace(/\s*[,，!！:：]$/u, "");
  if (CHINESE_SALUTATION_RE.test(bare)) {
    return !/^(?:如果|只要|假如|除非|即使|倘若)/u.test(bare);
  }
  const greeting = SALUTATION_OPENING_RE.exec(bare);
  if (!greeting) return false;
  if (!greeting[1]) return true;
  const addressee = greeting[1].replaceAll("’", "'");
  const words = addressee.split(/[ /]+/u);
  if (words.length > 6 || words.some((word) => CLAUSE_WORD_RE.test(word))) return false;
  // An explicitly punctuated vocative can use a lowercase name.
  if (words.length === 1 && bare !== folded && /^\p{L}[\p{L}\p{M}'-]{2,}$/u.test(addressee)) return true;
  return words.every((word, i) =>
    NAME_WORD_RE.test(word) || ADDRESS_WORD_RE.test(word) ||
    (i < words.length - 1 && ADDRESS_JOINER_RE.test(word)),
  );
}

function collectSentences(text: string, sentences: Set<string>, segmenter: Intl.Segmenter) {
  for (const [index, paragraph] of text.trim().split(/\n\s*\n/u).entries()) {
    const lines = paragraph.split("\n");
    const start = lines.length > 1 && isSalutationLine(lines[0]!) ? 1 : 0;
    // A sign-off ends this paragraph's evidence. Later paragraphs can contain a postscript.
    const signoff = lines.findIndex((line, i) =>
      i >= start && (index > 0 || i > 0) && isMailSignoffLine(line),
    );
    const evidenceLines = lines.slice(start, signoff < 0 ? undefined : signoff);
    // Keep every line around a short courtesy. A leading or sentence-ending
    // courtesy can introduce an answer. In closing position, keep its name
    // or other continuation attached to the courtesy.
    const unwrapped = evidenceLines.map((line, i) => {
      const trimmed = line.trim();
      if (i === evidenceLines.length - 1 || !SHORT_COURTESY_RE.test(trimmed)) return line;
      return i === 0 || /[.!。！]$/u.test(trimmed) ? `${line}\n` : `\n${line}`;
    }).join(" ");
    for (const { segment } of segmenter.segment(unwrapped)) {
      const clean = normalize(segment);
      if (clean) sentences.add(clean);
    }
  }
}
function overviewResult(result: z.output<typeof overviewOut>, current: string, visibleHtml: boolean) {
  const normalized =
    result.languageState === "single" && result.sourceLanguage === "und"
      ? { ...result, languageState: "unknown" }
      : result;
  const evidence = normalized.evidence;
  // A physical line can start mid-sentence, including after a wrapped negation.
  const sentences = new Set<string>();
  const segmenter = new Intl.Segmenter("und", { granularity: "sentence" });
  collectSentences(current, sentences, segmenter);
  collectSentences(sanitizeForModel(current, visibleHtml), sentences, segmenter);
  if (!evidence.length || evidence.some((sentence) => !sentences.has(normalize(sentence)))) {
    // Earlier transport receipts may already have dropped evidence while keeping the old summary.
    return { ...normalized, summary: "", intent: "unclear" as const, evidence: [] };
  }
  const seen = new Set<string>();
  const unique = evidence.filter((sentence) => {
    const key = normalize(sentence);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ...normalized, evidence: unique };
}

@Injectable()
export class MailCommunicationService {
  constructor(
    @Inject(CommunicationClient) private readonly client: CommunicationClient,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MAIL_AI_READER) private readonly reader: Reader,
  ) {}

  private async authorize(actor: Actor, admin: boolean) {
    if (!actor?.workspaceId || !actor.userId || !["admin", "member"].includes(actor.role))
      throw new UnauthorizedException();
    const sessionActor = actor as Actor & { jti?: unknown; exp?: unknown };
    if (typeof sessionActor.exp === "number" && !(sessionActor.exp * 1000 > Date.now()))
      throw new UnauthorizedException();
    assertCommunicationEnabled("mail", actor.workspaceId);
    if (admin && actor.role !== "admin") throw new ForbiddenException();
    if (
      typeof sessionActor.jti === "string" &&
      sessionActor.jti &&
      typeof this.prisma.session?.findFirst === "function"
    ) {
      const session = await this.prisma.session.findFirst({
        where: {
          jti: sessionActor.jti,
          realm: "tenant",
          subjectType: "user",
          subjectId: actor.userId,
          workspaceId: actor.workspaceId,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { jti: true },
      });
      if (!session) throw new UnauthorizedException();
    }
    const member = await this.prisma.withWorkspace(actor.workspaceId, (tx) =>
      tx.membership.findFirst({
        where: {
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          status: "active",
          user: { status: "active" },
          workspace: { status: "ACTIVE" },
        },
        select: { role: true },
      }),
    );
    if (member?.role !== actor.role) throw new ForbiddenException();
  }

  private async identity(actor: Actor, id: string) {
    const workspaceId = actor.workspaceId;
    const row = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.outreachReply.findFirst({
        where: { workspaceId, id },
        select: {
          subject: true,
          snippet: true,
          followupMessage: {
            select: {
              id: true,
              mailboxId: true,
              mailboxScope: true,
              direction: true,
              messageKey: true,
              uid: true,
              uidValidity: true,
              folderKey: true,
              erasedAt: true,
              erasureHoldAt: true,
            },
          },
        },
      }),
    );
    if (!row) throw new NotFoundException();
    const msg = row.followupMessage;
    return {
      erased: !!(msg?.erasedAt || msg?.erasureHoldAt),
      subject: row.subject?.trim() ?? "",
      key: this.client.version(actor, [
        "mail-source/v1",
        id,
        row.subject,
        row.snippet,
        msg?.id ?? null,
        msg?.mailboxId ?? null,
        msg?.mailboxScope ?? null,
        msg?.direction ?? null,
        msg?.messageKey ?? null,
        msg?.uid?.toString() ?? null,
        msg?.uidValidity?.toString() ?? null,
        msg?.folderKey ?? null,
      ]),
    };
  }

  private async read(actor: Actor, id: string, admin: boolean, expected?: string) {
    await this.authorize(actor, admin);
    const before = await this.identity(actor, id);
    const original = before.erased
      ? null
      : await this.reader.readReplyBody(actor.workspaceId, id, { full: true });
    const after = await this.identity(actor, id);
    await this.authorize(actor, admin);
    if (before.key !== after.key || before.erased !== after.erased) changed();
    const usable = original && original.format !== "unavailable" && original.body?.trim();
    const { body, current } = usable
      ? readable(original.format, original.body!)
      : { body: "", current: "" };
    const format =
      !usable || !body
        ? "unavailable"
        : original.truncated || original.format === "excerpt"
          ? "excerpt"
          : "full";
    const visibleHtml = original?.format === "html";
    const version = this.client.version(actor, [
      after.key,
      format,
      // An earlier HTML extraction may have assigned different text to the same piece index.
      visibleHtml ? "html/v4" : original?.format ?? null,
      original?.body ?? null,
    ]);
    if (expected && version !== expected) changed();
    const subject = format === "unavailable" ? "" : sanitizeHeader(after.subject);
    const pieces = format === "unavailable" ? [] : split(subject, body, visibleHtml);
    const effectiveFormat = format !== "unavailable" && !pieces.length ? "unavailable" : format;
    const chars = effectiveFormat === "full" ? [...current] : [];
    const currentEnd = chars.length ? fitPrefix(chars, 0, 8000, visibleHtml) : 0;
    const candidateCurrent = chars.slice(0, currentEnd).join("");
    const currentText = sanitizeForModel(candidateCurrent, visibleHtml).trim() ? candidateCurrent : "";
    return {
      sourceVersion: version,
      visibleHtml,
      format: effectiveFormat,
      pieces,
      subject,
      currentText,
      coverage: currentEnd < chars.length ? "partial" : "complete",
    };
  }

  async source(actor: Actor, id: string) {
    const { sourceVersion, format, pieces, currentText } = await this.read(actor, id, false);
    return {
      sourceVersion,
      format,
      pieces: pieces.map(({ index, kind }) => ({ index, kind })),
      overviewAvailable: !!currentText,
    };
  }

  private async invoke(
    actor: Actor,
    task: Task,
    request: { requestId: string; startedAt: string },
    input: Record<string, string>,
    visibleHtml = false,
  ) {
    // Request-local references only. Bind aliases to values so changed data cannot replay an old result.
    const aliases = new Map<string, string>();
    const maskedFields = new Set(["text", "currentText", "subject", "purpose", "region", "userPoints"]);
    const mask = (value: string, preserveSpecs: boolean) =>
      sanitizeForModel(value, preserveSpecs).replace(MASK_RE, (value) => {
        const alias =
          "[P" +
          this.client.version(actor, ["mail-ref", request.requestId, value]).slice(0, 16) +
          "]";
        aliases.set(alias, value);
        return alias;
      });
    const clean = Object.fromEntries(
      Object.entries(input).map(([k, v]) => [
        k,
        maskedFields.has(k)
          ? mask(v, visibleHtml && (k === "currentText" || (k === "text" && input.kind === "body")))
          : v,
      ]),
    );
    for (const field of ["text", "currentText", "userPoints", "purpose"]) {
      if (field in clean && !clean[field].trim()) unavailable();
    }
    assertCommunicationEnabled("mail", actor.workspaceId);
    const result = await this.client.invoke(actor, {
      task,
      requestId: request.requestId,
      startedAt: request.startedAt,
      input: clean,
    });
    const restore = (value: unknown) =>
      typeof value === "string"
        ? value.replace(/\[P[\da-f]{16}\]/gi, (key) => {
            const normalized = "[P" + key.slice(2, -1).toLowerCase() + "]";
            return aliases.get(normalized) ?? key;
          })
        : value;
    return Object.fromEntries(
      Object.entries(result).map(([k, v]) => [k, Array.isArray(v) ? v.map(restore) : restore(v)]),
    );
  }

  async localize(actor: Actor, raw: unknown) {
    await this.authorize(actor, true);
    const { requestId, startedAt, ...parsedInput } = parse(localize, raw);
    const input: Record<string, string> = {
      mode: parsedInput.mode,
      targetLanguage: parsedInput.targetLanguage,
      text: parsedInput.text,
      ...(parsedInput.purpose !== undefined ? { purpose: parsedInput.purpose } : {}),
      ...(parsedInput.subject !== undefined && sanitizeForModel(parsedInput.subject).trim()
        ? { subject: parsedInput.subject }
        : {}),
      ...(parsedInput.region !== undefined && sanitizeForModel(parsedInput.region).trim()
        ? { region: parsedInput.region }
        : {}),
    };
    const totalMasked =
      maskedSize(input.text!) +
      (input.purpose ? maskedSize(input.purpose) : 0) +
      (input.subject ? maskedSize(input.subject) : 0) +
      (input.region ? maskedSize(input.region) : 0);
    if (
      totalMasked > 8000 ||
      (input.subject && maskedSize(input.subject) > 300) ||
      (input.region && maskedSize(input.region) > 120)
    ) {
      throw new BadRequestException({
        error: { code: "INPUT_INVALID", message: "请检查邮件输入和语言" },
      });
    }
    const result = parseOutput(
      localizeOut,
      await this.invoke(
        actor,
        "communication.mail_localize",
        { requestId, startedAt },
        input,
      ),
    );
    await this.authorize(actor, true);
    return result;
  }

  async analysis(actor: Actor, id: string, raw: unknown) {
    const req = parse(analysis, raw);
    const source = await this.read(actor, id, false, req.sourceVersion);
    const { currentText, subject, coverage, visibleHtml } = source;
    const { targetLanguage, action: mode } = req;
    let input: Record<string, string>;
    if (mode === "translate") {
      const piece = source.pieces.find((p) => p.index === req.pieceIndex);
      if (!piece) unavailable();
      input = { mode, targetLanguage, kind: piece.kind, text: piece.text };
    } else {
      if (!currentText) unavailable();
      input = { mode, targetLanguage, currentText, subject, coverage };
    }
    const result = await this.invoke(actor, "communication.mail_analyze", req, input, visibleHtml);
    await this.read(actor, id, false, req.sourceVersion);
    return mode === "translate"
      ? parseOutput(translateOut, result)
      : { ...overviewResult(parseOutput(overviewOut, result), currentText, visibleHtml), coverage };
  }

  async draft(actor: Actor, id: string, raw: unknown, locale = "zh-CN") {
    const req = parse(draft, raw);
    const displayLanguage = parse(z.enum(["zh-CN", "en-US"]), locale);
    if (maskedSize(req.userPoints) > 2000) {
      throw new BadRequestException({
        error: { code: "INPUT_INVALID", message: "请检查邮件输入和语言" },
      });
    }
    const { currentText, subject, coverage, visibleHtml } = await this.read(
      actor, id, true, req.sourceVersion,
    );
    if (!currentText) unavailable();
    const rawResult = await this.invoke(
      actor,
      "communication.mail_reply",
      req,
      {
        currentText,
        subject,
        displayLanguage,
        userPoints: req.userPoints,
        ...(req.targetLanguage ? { targetLanguage: req.targetLanguage } : {}),
      },
      visibleHtml,
    );
    const result = parseOutput(draftOut, rawResult);
    if (req.targetLanguage && (result.kind !== "draft" || result.language !== req.targetLanguage)) {
      throw new UnprocessableEntityException({
        error: { code: "OUTPUT_INVALID", message: "OUTPUT_INVALID" },
      });
    }
    await this.read(actor, id, true, req.sourceVersion);
    return { ...result, coverage };
  }
}
