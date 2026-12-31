/**
 * 入站邮件解析（P4-06 ingest 核心，纯函数、无 IO）：
 * - 普通回复：In-Reply-To / References → 归因到 outreach_send.messageId；
 * - DSN 退信（multipart/report; report-type=delivery-status）：解析 Status/Action/收件人/原邮件 id，
 *   5.x.x=硬退（永久压制），4.x.x=软退（计数，不压制）；
 * - ARF 投诉（report-type=feedback-report）：Feedback-Type + 原收件人/原邮件 id。
 * - 文本按 Content-Type 声明的 charset 解码（UTF-8 / GBK·GB2312·GB18030 / Big5 等），
 *   头部按 RFC 2047 声明的 charset 解码；全程保留原始字节，不再一律按 UTF-8 解码。
 * 入站使用 postal-mime；IMAP 预览与已发件归档仍需同步接口。
 */

import type { EmailTruncationReason } from '@gain-saas/shared';
import PostalMime from 'postal-mime';

const MIME_LIMIT_REASONS = {
  EMAXNESTINGDEPTH: 'mime_depth',
  EMAXPARTCOUNT: 'mime_parts',
  EMAXHEADERSIZE: 'mime_headers',
  EMAXFORWARDEDADDRESSES: 'mime_forwarded_addresses',
} as const satisfies Record<Extract<PostalMime.ErrorCode, `EMAX${string}`>, EmailTruncationReason>;

const MAX_FALLBACK_MIME_PARTS = 1000;
const MAX_HEADER_LINES = 1000;
const MAX_HEADER_BYTES = 64 * 1024;

export interface EmailHeaders {
  [name: string]: string[];
}

export interface EmailPart {
  contentType: string;
  reportType: string | null;
  headers: EmailHeaders;
  body: string;
}

export interface ParsedEmail {
  headers: EmailHeaders;
  subject: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: string | null;
  contentType: string;
  reportType: string | null;
  parts: EmailPart[];
  textBody: string;
  htmlBody?: string;
  /** S-98：达到字节或 MIME 解析上限时置 true，提示可触发受控完整复核。 */
  truncated?: boolean;
  truncationReasons?: EmailTruncationReason[];
}

function splitHeaderBlock(block: string, reasons?: Set<EmailTruncationReason>): EmailHeaders {
  const headers: EmailHeaders = Object.create(null) as EmailHeaders;
  let lastName: string | null = null;
  // Input is latin1, so each character accounts for one byte. Never parse a cut field.
  if (reasons && block.length > MAX_HEADER_BYTES) {
    reasons.add('mime_headers');
    block = block.slice(0, Math.max(0, block.lastIndexOf('\n', MAX_HEADER_BYTES)));
  }
  const lines = block.split('\n', reasons ? MAX_HEADER_LINES + 1 : undefined);
  if (reasons && lines.length > MAX_HEADER_LINES) {
    reasons.add('mime_headers');
    lines.pop();
  }
  for (const line of lines) {
    if (!line.trim()) continue;
    if (/^[ \t]/.test(line) && lastName) {
      const values = headers[lastName];
      const prev = values[values.length - 1];
      const next = line.trim();
      values[values.length - 1] = prev ? `${prev} ${next}` : next;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[name] = headers[name] ?? [];
    headers[name].push(value);
    lastName = name;
  }
  return headers;
}

function splitHeadersAndBody(raw: string, reasons?: Set<EmailTruncationReason>): { headers: EmailHeaders; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n');
  // An empty header section ends with a single blank line, including in a MIME part.
  if (normalized.startsWith('\n')) return { headers: splitHeaderBlock(''), body: normalized.slice(1) };
  const boundaryIndex = normalized.indexOf('\n\n');
  if (boundaryIndex === -1) return { headers: splitHeaderBlock(normalized, reasons), body: '' };
  return {
    headers: splitHeaderBlock(normalized.slice(0, boundaryIndex), reasons),
    body: normalized.slice(boundaryIndex + 2),
  };
}

export function headerValues(headers: EmailHeaders, name: string): string[] {
  return headers[name.toLowerCase()] ?? [];
}

export function headerValue(headers: EmailHeaders, name: string): string | null {
  return headerValues(headers, name)[0] ?? null;
}

function parseContentType(value: string | null): {
  mediaType: string;
  params: Record<string, string>;
} {
  if (!value) return { mediaType: 'text/plain', params: {} };
  const [typePart, ...paramParts] = value.split(';');
  const params: Record<string, string> = {};
  for (const part of paramParts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim().toLowerCase();
    let val = part.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    params[name] = val;
  }
  return { mediaType: typePart.trim().toLowerCase(), params };
}

function decodeQuotedPrintable(input: string): Buffer {
  const withoutSoftBreaks = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let index = 0; index < withoutSoftBreaks.length; index += 1) {
    const char = withoutSoftBreaks[index];
    if (char === '=' && index + 2 < withoutSoftBreaks.length) {
      const hex = withoutSoftBreaks.slice(index + 1, index + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        index += 2;
        continue;
      }
    }
    bytes.push(char.charCodeAt(0) & 0xff);
  }
  return Buffer.from(bytes);
}

/**
 * 传输编码 → 原始字节。入参是 latin1 保字节字符串（每字符对应 1 字节），
 * base64 / quoted-printable 先还原字节，7bit/8bit/binary 直接按字节还原；
 * 文本 charset 解码在拿到 Content-Type 的 charset 之后进行。
 */
function decodeTransferEncoding(body: string, encoding: string | null): Buffer {
  const cte = (encoding ?? '').trim().toLowerCase();
  if (cte === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64');
  if (cte === 'quoted-printable') return decodeQuotedPrintable(body);
  return Buffer.from(body, 'latin1');
}

const CHARSET_ALIASES: Readonly<Record<string, string>> = {
  utf8: 'utf-8',
  'utf-8': 'utf-8',
  gb2312: 'gb18030',
  gb2312_80: 'gb18030',
  gbk: 'gb18030',
  'x-gbk': 'gb18030',
  gb18030: 'gb18030',
  big5: 'big5',
  'big5-hkscs': 'big5',
  shift_jis: 'shift_jis',
  'shift-jis': 'shift_jis',
  sjis: 'shift_jis',
  'windows-31j': 'shift_jis',
  'euc-jp': 'euc-jp',
  euc_jp: 'euc-jp',
  'iso-2022-jp': 'iso-2022-jp',
  'euc-kr': 'euc-kr',
  euc_kr: 'euc-kr',
  'windows-1252': 'latin1',
  latin1: 'latin1',
  'iso-8859-1': 'latin1',
};

function normalizeCharset(raw: string | null | undefined): string | null {
  const charset = raw?.trim().toLowerCase().replace(/^["']|["']$/g, '') ?? '';
  if (!charset) return null;
  return CHARSET_ALIASES[charset] ?? charset;
}

function tryDecodeStrict(bytes: Buffer, encoding: string, preserveBom = false): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true, ignoreBOM: preserveBom }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * 按声明 charset 解码文本；未声明或声明不可用时依次尝试 UTF-8、GB18030（兼容 GBK/GB2312），
 * 仍失败则 UTF-8 宽松解码。修复中文/日文/繁体邮件乱码（旧实现一律按 UTF-8 解码）。
 */
function decodeTextBytes(bytes: Buffer, charset?: string | null): string {
  const declared = normalizeCharset(charset);
  // latin1 系与旧实现保持一致（逐字节映射），不做 windows-1252 曲线转换。
  if (declared === 'latin1') return bytes.toString('latin1');
  const candidates = new Set<string>();
  if (declared) candidates.add(declared);
  candidates.add('utf-8');
  candidates.add('gb18030');
  for (const encoding of candidates) {
    if (encoding === 'latin1') continue;
    const decoded = tryDecodeStrict(bytes, encoding);
    if (decoded !== null) return decoded;
  }
  return bytes.toString('utf8');
}

function* splitMultipart(body: string, boundary: string): Generator<string> {
  const delimiter = `--${boundary}`;
  // Synchronous preview/import compatibility. RFC 2046 §5.1.1 allows only
  // SP/HTAB padding after a whole delimiter or closing delimiter line.
  let start = -1;
  for (const line of body.matchAll(/^--[^\n]*/gm)) {
    if (!line[0].startsWith(delimiter)) continue;
    const suffix = line[0].slice(delimiter.length);
    if (!/^(?:--)?[ \t]*$/u.test(suffix)) continue;
    if (start >= 0) yield body.slice(start, line.index);
    if (suffix.startsWith('--')) return;
    start = line.index + line[0].length + 1;
  }
  if (start >= 0) yield body.slice(start);
}

export function normalizeMessageId(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /<([^<>\s]+)>/.exec(value);
  const id = (match ? match[1] : value.trim().split(/\s+/)[0] ?? '').trim();
  return id || null;
}

export const MAX_RAW_EMAIL_BYTES = 256 * 1024;
export const MAX_FULL_REVIEW_EMAIL_BYTES = 2 * 1024 * 1024;
const MAX_MIME_DEPTH = 6;
export const MAX_FULL_REVIEW_MIME_DEPTH = 12;

function decodeRfc2047Word(charset: string, encoding: string, encoded: string, continuation: boolean): string {
  const enc = encoding.toUpperCase();
  let bytes: Buffer;
  if (enc === 'B') {
    bytes = Buffer.from(encoded, 'base64');
  } else if (enc === 'Q') {
    const out: number[] = [];
    const normalized = encoded.replace(/_/g, ' ');
    for (let i = 0; i < normalized.length; i += 1) {
      if (normalized[i] === '=' && i + 2 < normalized.length && /^[0-9A-Fa-f]{2}$/.test(normalized.slice(i + 1, i + 3))) {
        out.push(parseInt(normalized.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        out.push(normalized.charCodeAt(i) & 0xff);
      }
    }
    bytes = Buffer.from(out);
  } else {
    return encoded;
  }
  const lower = normalizeCharset(charset);
  // An adjacent UTF-8 word can start mid-string. Its leading U+FEFF is text.
  if (continuation && lower === 'utf-8') {
    const decoded = tryDecodeStrict(bytes, lower, true);
    if (decoded !== null) return decoded;
  }
  if (lower === 'latin1') {
    return bytes.toString('latin1');
  }
  return decodeTextBytes(bytes, charset);
}

/** 解码 RFC 2047 邮件头（=?UTF-8?B?...?= / =?GBK?Q?...?= 等，按声明 charset 解码）。 */
export function decodeRfc2047Header(value: string | null): string | null {
  if (!value) return null;
  // RFC 2047 §6.2：相邻编码词之间的空白应折叠消除。
  const collapsed = value.replace(/\?=\s+=\?/g, '?==?');
  let decodedWord = false;
  let previousUtf8End = -1;
  const decoded = collapsed.replace(
    /=\?([^?\s]+)\?([bBqQ])\?([^?\s]+)\?=/g,
    (full: string, charset: string, enc: string, payload: string, offset: number) => {
      decodedWord = true;
      const continuation = previousUtf8End === offset;
      previousUtf8End = normalizeCharset(charset) === 'utf-8' ? offset + full.length : -1;
      return decodeRfc2047Word(charset, enc, payload, continuation);
    },
  );
  // 少数老客户端直接发 8bit 头字节（非 RFC2047）：整段按字节做 UTF-8/GB18030 兜底。
  if (!decodedWord && /[\u0080-\u00ff]/u.test(decoded)) {
    return decodeTextBytes(Buffer.from(decoded, 'latin1'), null);
  }
  return decoded;
}

function collectMultipartParts(
  body: string,
  boundary: string,
  depth: number,
  maxDepth: number,
  acc: EmailPart[],
  state: { remaining: number; reasons: Set<EmailTruncationReason> },
): void {
  if (depth >= maxDepth) {
    state.reasons.add('mime_depth');
    return;
  }
  for (const segment of splitMultipart(body, boundary)) {
    // Count containers and empty parts too, with one budget for the entire tree.
    if (state.remaining === 0) {
      state.reasons.add('mime_parts');
      return;
    }
    state.remaining--;
    const parsed = splitHeadersAndBody(segment, state.reasons);
    const partType = parseContentType(headerValue(parsed.headers, 'content-type'));
    if (partType.mediaType.startsWith('multipart/') && partType.params.boundary) {
      collectMultipartParts(parsed.body, partType.params.boundary, depth + 1, maxDepth, acc, state);
      continue;
    }
    const bytes = decodeTransferEncoding(
      parsed.body,
      headerValue(parsed.headers, 'content-transfer-encoding'),
    );
    acc.push({
      contentType: partType.mediaType,
      reportType: partType.params['report-type']?.toLowerCase() ?? null,
      headers: parsed.headers,
      body: decodeTextBytes(bytes, partType.params.charset ?? null),
    });
  }
}

export interface ParseEmailOptions {
  maxBytes?: number;
  maxMimeDepth?: number;
}

function boundedEmail(raw: string | Buffer, options: ParseEmailOptions) {
  const maxBytes = options.maxBytes ?? MAX_RAW_EMAIL_BYTES;
  const maxMimeDepth = options.maxMimeDepth ?? MAX_MIME_DEPTH;
  const input = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
  const safeBytes = input.subarray(0, maxBytes);
  // Preserve header bytes and duplicate fields for identity and RFC 2047 checks.
  const reasons = new Set<EmailTruncationReason>();
  if (input.length > maxBytes) reasons.add('bytes');
  const top = splitHeadersAndBody(safeBytes.toString('latin1'), reasons);
  return { safeBytes, top, maxMimeDepth, reasons };
}

export function parseEmail(raw: string | Buffer, options: ParseEmailOptions = {}): ParsedEmail {
  return parseBoundedEmail(boundedEmail(raw, options));
}

function parseBoundedEmail({ top, maxMimeDepth, reasons }: ReturnType<typeof boundedEmail>): ParsedEmail {
  const contentType = parseContentType(headerValue(top.headers, 'content-type'));
  const parts: EmailPart[] = [];
  const mimeState = { remaining: MAX_FALLBACK_MIME_PARTS, reasons };
  if (contentType.mediaType.startsWith('multipart/') && contentType.params.boundary) {
    collectMultipartParts(top.body, contentType.params.boundary, 0, maxMimeDepth, parts, mimeState);
  }
  const directBody = contentType.mediaType === 'text/plain' || contentType.mediaType === 'text/html'
    ? decodeTextBytes(
        decodeTransferEncoding(top.body, headerValue(top.headers, 'content-transfer-encoding')),
        contentType.params.charset ?? null,
      )
    : undefined;
  return assembleEmail(top.headers, contentType, parts, directBody, reasons);
}

// postal-mime 4.3.1's public text/html are rendered alternatives. They can
// contain generated text and omit the original per-part headers. Keep this
// adapter to the pinned parser's decoded tree local to the evidence boundary.
interface PostalPart {
  childNodes: PostalPart[];
  headers: PostalMime.Header[];
  content: ArrayBuffer | null;
  contentType: {
    multipart: string | false;
    parsed: { value: string; params: Record<string, string> };
  };
}

function decodedBody(node: PostalPart): string {
  return node.content ? decodeTextBytes(Buffer.from(node.content), node.contentType.parsed.params.charset)
    .replace(/\r\n/g, '\n') : '';
}

export async function parseInboundEmail(raw: string | Buffer, options: ParseEmailOptions = {}): Promise<ParsedEmail> {
  const bounded = boundedEmail(raw, options);
  const { safeBytes, top, maxMimeDepth, reasons } = bounded;
  const parser = new PostalMime({ maxNestingDepth: maxMimeDepth, forceRfc822Attachments: true });
  try {
    await parser.parse(safeBytes);
  } catch (error) {
    const code = (error as PostalMime.PostalMimeError | null)?.code;
    if (!code || !Object.hasOwn(MIME_LIMIT_REASONS, code)) throw error;
    // The library aborts the entire message. Preserve shallow siblings (e.g.
    // an explicit stop) and always route incomplete evidence through review.
    reasons.add(MIME_LIMIT_REASONS[code as keyof typeof MIME_LIMIT_REASONS]);
    return parseBoundedEmail(bounded);
  }
  const { root } = parser as PostalMime & { root: PostalPart };
  const parts: EmailPart[] = [];
  function collect(node: PostalPart) {
    if (node.contentType.multipart) {
      node.childNodes.forEach(collect);
      return;
    }
    const headers: EmailHeaders = Object.create(null);
    for (const { key, value } of node.headers) (headers[key] ??= []).push(value);
    const { value, params } = node.contentType.parsed;
    parts.push({ contentType: value, reportType: params['report-type']?.toLowerCase() ?? null,
      headers, body: decodedBody(node) });
  }
  root.childNodes.forEach(collect);
  const { value: mediaType, params } = root.contentType.parsed;
  const direct = mediaType === 'text/plain' || mediaType === 'text/html' ? decodedBody(root) : undefined;
  return assembleEmail(top.headers, { mediaType, params }, parts, direct, reasons);
}

function assembleEmail(
  headers: EmailHeaders, contentType: ReturnType<typeof parseContentType>, parts: EmailPart[],
  directBody: string | undefined, reasons: Set<EmailTruncationReason>,
): ParsedEmail {
  const truncationReasons = [...reasons];
  const truncated = truncationReasons.length > 0;
  const displayParts = parts.filter((part) =>
    !/^attachment\b/i.test(headerValue(part.headers, 'content-disposition') ?? ''),
  );
  const textBody = (contentType.mediaType === 'text/plain' ? directBody : undefined)
    ?? displayParts.find((part) => part.contentType === 'text/plain')?.body ?? '';
  const htmlBody = (contentType.mediaType === 'text/html' ? directBody : undefined)
    ?? displayParts.find((part) => part.contentType === 'text/html')?.body;
  const references = (headerValue(headers, 'references') ?? '')
    .split(/\s+/)
    .map((value) => normalizeMessageId(value))
    .filter((value): value is string => Boolean(value));
  return {
    headers,
    subject: decodeRfc2047Header(headerValue(headers, 'subject')),
    messageId: normalizeMessageId(headerValue(headers, 'message-id')),
    inReplyTo: normalizeMessageId(headerValue(headers, 'in-reply-to')),
    references,
    from: decodeRfc2047Header(headerValue(headers, 'from')),
    contentType: contentType.mediaType,
    reportType: contentType.params['report-type']?.toLowerCase() ?? null,
    parts,
    textBody,
    ...(htmlBody !== undefined ? { htmlBody } : {}),
    ...(truncated ? { truncated: true, truncationReasons } : {}),
  };
}

export interface ParsedBounceRecipient {
  hard: boolean;
  status: string | null;
  action: string | null;
  recipient: string | null;
  originalRecipient: string | null;
  diagnostic: string | null;
}

export interface ParsedBounce extends Omit<ParsedBounceRecipient, 'originalRecipient'> {
  // The top-level recipient fields are retained for single-recipient callers.
  recipients: ParsedBounceRecipient[];
  messageId: string | null;
  originalEnvelopeId: string | null;
  reportingMta: string | null;
}

function extractAddress(value: string | null): string | null {
  if (!value) return null;
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(value);
  if (angle) return angle[1].toLowerCase();
  const bare = /[^\s<>;,]+@[^\s<>;,]+/.exec(value);
  return bare ? bare[0].toLowerCase() : null;
}

const BOUNCE_SYSTEM_LOCAL_RE =
  /^(?:mailer-daemon|postmaster|mail-delivery|bounce|daemon|auto-?mailer|no[-_.]?reply|do[-_.]?not[-_.]?reply|abuse)$/i;
const PLAIN_BOUNCE_CONTEXT_RE =
  /(?:delivery|undeliver|return(?:ed)?\s*mail|mail\s+system|user\s+unknown|no\s+such\s+user|unknown\s+user|not\s+found|mailbox|recipient|rejected|permanent\s+error|failed|投递失败|退信|无法投递|邮箱不存在|查无此人)/iu;
const BOUNCE_ORIGINAL_SEPARATOR_RE =
  /^(?:-{2,}\s*(?:original\s+message|ursprüngliche\s+nachricht|messaggio\s+originale|原始邮件|原邮件|forwarded\s+message|转发邮件|below\s+this\s+line\b.*|undelivered\s+message\b.*|message\s+headers\s+follow\b.*)|_{5,})/iu;
const BOUNCE_SENDER_LINE_RE =
  /^\s*(?:from|sender|return-path|发件人|寄件人|原始发件人)\s*[:：]/iu;
const BOUNCE_ASSISTANCE_LINE_RE =
  /(?:for\s+(?:further\s+)?assistance|please\s+send\s+mail\s+to|contact\s+(?:your\s+)?(?:administrator|postmaster|support)|如需帮助|联系管理员)/iu;
const SMTP_ENHANCED_PAIR_RE =
  /(?:^|[\s:：(\[])([45]\d\d)(?:[ -]+#?|\s*\(\s*#?)(\1\.\d{1,3}\.\d{1,3})\)?\b/mu;
const SMTP_STANDALONE_ENHANCED_RE =
  /(?:^|[\s:：(<#])([45]\.\d{1,3}\.\d{1,3})(?=$|[\s):;,\]])/mu;
const SMTP_BARE_REPLY_CODE_RE =
  /(?:^|[\s:：(\[])((?:55[0-6]|521|50[0-4]|421|45[0-5]))(?=[ -]+\S|\s*$)/mu;

function extractBounceDiagnostic(
  text: string,
): { hard: boolean; status: string; diagnostic: string } | null {
  const pair = SMTP_ENHANCED_PAIR_RE.exec(text);
  if (pair) {
    return { hard: pair[1]![0] === '5', status: pair[2]!, diagnostic: pair[0] };
  }
  const enhanced = SMTP_STANDALONE_ENHANCED_RE.exec(text);
  if (enhanced) {
    return { hard: enhanced[1]![0] === '5', status: enhanced[1]!, diagnostic: enhanced[1]! };
  }
  const bare = SMTP_BARE_REPLY_CODE_RE.exec(text);
  if (bare) {
    return { hard: bare[1]![0] === '5', status: bare[1]!, diagnostic: bare[1]! };
  }
  return null;
}

function splitBounceReportSection(rawFullBody: string): string {
  const lines = rawFullBody.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (BOUNCE_ORIGINAL_SEPARATOR_RE.test(trimmed)) break;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

function extractInlineEmails(text: string): string[] {
  return Array.from(text.matchAll(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/giu),
    match => match[0].toLowerCase());
}

function extractBounceRecipient(email: ParsedEmail, reportSection: string): string | null {
  const excluded = new Set(
    [email.messageId, email.inReplyTo, ...email.references].flatMap(id => id ? [id.toLowerCase()] : []),
  );
  for (const raw of [
    email.from,
    ...headerValues(email.headers, 'to'),
    ...headerValues(email.headers, 'delivered-to'),
    ...headerValues(email.headers, 'x-original-to'),
  ]) {
    if (!raw) continue;
    for (const addr of extractInlineEmails(raw)) excluded.add(addr);
  }
  const lines = reportSection.split('\n');
  for (const line of lines) {
    if (BOUNCE_SENDER_LINE_RE.test(line)) {
      for (const addr of extractInlineEmails(line)) excluded.add(addr);
    }
  }
  const isCandidate = (addr: string): boolean => {
    if (excluded.has(addr)) return false;
    const at = addr.indexOf('@');
    if (at <= 0) return false;
    return !BOUNCE_SYSTEM_LOCAL_RE.test(addr.slice(0, at));
  };

  const targets = new Set<string>();
  for (const line of lines) {
    if (BOUNCE_SENDER_LINE_RE.test(line) || BOUNCE_ASSISTANCE_LINE_RE.test(line) ||
      /^[\t >]*(?:(?:original-)?message-id|in-reply-to|references)\s*:/iu.test(line)) continue;
    for (const addr of extractInlineEmails(line)) if (isCandidate(addr)) targets.add(addr);
    if (targets.size > 1) return null;
  }

  return targets.values().next().value ?? null;
}

const DSN_ORIGINAL_PART_TYPES = new Set([
  'message/rfc822', 'text/rfc822-headers', 'message/global', 'message/global-headers',
]);

function extractEmbeddedOriginalMessageId(email: ParsedEmail, rawFullBody: string): string | null {
  const selfId = email.messageId?.toLowerCase() ?? null;
  const accept = (raw: string | null | undefined): string | null => {
    const normalized = normalizeMessageId(raw);
    if (!normalized) return null;
    if (selfId && normalized.toLowerCase() === selfId) return null;
    return normalized;
  };
  for (const part of email.parts) {
    if (DSN_ORIGINAL_PART_TYPES.has(part.contentType)) {
      const headers = splitHeadersAndBody(part.body).headers;
      const found =
        accept(headerValue(headers, 'original-message-id')) ??
        accept(headerValue(headers, 'message-id'));
      if (found) return found;
    }
  }
  const sources = [rawFullBody];
  if (email.htmlBody) {
    sources.push(
      email.htmlBody
        .replace(/<(?:br\s*\/?|\/(?:p|div|li|tr|h[1-6]))>/giu, '\n')
        .replace(/<[^>]*>/gu, ' ')
        .replace(/&lt;/giu, '<')
        .replace(/&gt;/giu, '>')
        .replace(/&amp;/giu, '&'),
    );
  }
  for (const source of sources) {
    const normalizedText = source.replace(/\r\n/g, '\n');
    const origMatch = /^[ \t>]*original-message-id\s*:\s*(<[^<>\s]+>|[^\s<>]+@[^\s<>]+)/imu.exec(normalizedText);
    const origId = accept(origMatch?.[1]);
    if (origId) return origId;
    for (const match of normalizedText.matchAll(/^[ \t>]*message-id\s*:\s*(<[^<>\s]+>|[^\s<>]+@[^\s<>]+)/gimu)) {
      const id = accept(match[1]);
      if (id) return id;
    }
  }
  return null;
}

function dsnRecipientAddress(value: string | null): string | null {
  const address = value?.trim().replace(/^(?:rfc822|utf-8)\s*;\s*/i, '').replace(/^<([^<>]+)>$/, '$1');
  return address && /^[^\s<>@;,]+@[^\s<>@;,]+$/u.test(address) ? address.toLowerCase() : null;
}

const DSN_RECIPIENT_FIELDS = ['action', 'status', 'final-recipient', 'original-recipient'];
const UNATTRIBUTED_BOUNCE = { recipient: null, action: null, status: null, hard: false, diagnostic: null };

/** 识别投递状态通知；无可用收件人时仍保留通知分类，交由入站待核。 */
export function parseDsn(email: ParsedEmail): ParsedBounce | null {
  const dsnParts = email.parts.filter((part) =>
    part.contentType === 'message/delivery-status' || part.contentType === 'message/global-delivery-status',
  );
  const rawFullBody = email.textBody.trim() ? email.textBody : htmlReplyToText(email.htmlBody ?? '');
  if (!dsnParts.length && email.reportType !== 'delivery-status') {
    if (!BOUNCE_FROM_RE.test(email.from ?? '')) return null;
    const reportSection = splitBounceReportSection(rawFullBody);
    const diagnostic = extractBounceDiagnostic(reportSection);
    if (!diagnostic || !PLAIN_BOUNCE_CONTEXT_RE.test(`${email.subject ?? ''} ${reportSection}`)) {
      return null;
    }
    const recipient = extractBounceRecipient(email, reportSection);
    const messageId =
      email.inReplyTo ??
      email.references.at(-1) ??
      extractEmbeddedOriginalMessageId(email, rawFullBody);
    const summary = recipient ? { ...diagnostic, action: 'failed', recipient } : UNATTRIBUTED_BOUNCE;
    return {
      ...summary, recipients: recipient ? [{ ...summary, originalRecipient: null }] : [], messageId,
      originalEnvelopeId: null, reportingMta: null,
    };
  }
  const [message = {}, ...recipientBlocks] = (dsnParts.length === 1 ? dsnParts[0]!.body : '')
    .replace(/\r\n/g, '\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd()
    .split(/\n(?:[ \t]*\n)+/).filter(block => block.trim()).map(block => splitHeaderBlock(block));
  if (recipientBlocks.length) {
    // Per-recipient fields in the message block indicate an unsafe multi-block boundary.
    if (DSN_RECIPIENT_FIELDS.some(name => headerValues(message, name).length)) recipientBlocks.length = 0;
  } else if (headerValues(message, 'final-recipient').length || headerValues(message, 'original-recipient').length) {
    // Allow the legacy single block without a separate message block.
    recipientBlocks.push(message);
  }
  const recipients: ParsedBounceRecipient[] = [];
  for (const block of recipientBlocks) {
    // Repeated attribution fields can be an unseparated recipient block.
    if (DSN_RECIPIENT_FIELDS.some(name => headerValues(block, name).length > 1)) {
      recipients.length = 0;
      break;
    }
    const status = /^([245](?:\.\d{1,3}\.\d{1,3}|\d{2}))(?=$|\s|\()/u
      .exec(headerValue(block, 'status') ?? '')?.[1] ?? null;
    const final = headerValues(block, 'final-recipient');
    const originalRecipient = dsnRecipientAddress(headerValue(block, 'original-recipient'));
    recipients.push({
      recipient: final.length ? dsnRecipientAddress(final[0]!) : originalRecipient,
      originalRecipient,
      action: headerValue(block, 'action')?.toLowerCase() ?? null,
      status,
      hard: status?.startsWith('5') ?? false,
      diagnostic: headerValue(block, 'diagnostic-code'),
    });
  }
  const originalRfc822 = email.parts.find(
    (part) => DSN_ORIGINAL_PART_TYPES.has(part.contentType),
  );
  const originalHeaders = originalRfc822
    ? splitHeadersAndBody(originalRfc822.body).headers
    : {};
  const messageId =
    normalizeMessageId(headerValue(message, 'original-message-id')) ??
    normalizeMessageId(headerValue(originalHeaders, 'message-id')) ??
    email.inReplyTo ??
    email.references[0] ??
    extractEmbeddedOriginalMessageId(email, rawFullBody);
  const { originalRecipient: _originalRecipient, ...summary } = recipients.length === 1 && recipients[0]!.recipient
    ? recipients[0]! : { ...UNATTRIBUTED_BOUNCE, originalRecipient: null };
  return {
    ...summary,
    recipients,
    messageId,
    originalEnvelopeId: headerValue(message, 'original-envelope-id'),
    reportingMta: headerValue(message, 'reporting-mta'),
  };
}

export interface ParsedComplaint {
  feedbackType: string | null;
  recipient: string | null;
  messageId: string | null;
}

/** 解析 ARF 投诉报告；非投诉返回 null。 */
export function parseArf(email: ParsedEmail): ParsedComplaint | null {
  const arfPart = email.parts.find((part) => part.contentType === 'message/feedback-report');
  if (!arfPart && email.reportType !== 'feedback-report') return null;
  // RFC 5965：feedback-report 部件的「正文」本身就是一组头字段。
  const arfHeaders = splitHeaderBlock(arfPart?.body ?? '');
  // Some feedback providers return only the original header block.
  const originalRfc822 = email.parts.find((part) => part.contentType === 'message/rfc822')
    ?? email.parts.find((part) => part.contentType === 'text/rfc822-headers');
  const originalHeaders = originalRfc822
    ? splitHeadersAndBody(originalRfc822.body).headers
    : {};
  return {
    feedbackType: headerValue(arfHeaders, 'feedback-type'),
    recipient: extractAddress(headerValue(arfHeaders, 'original-rcpt-to')),
    messageId:
      normalizeMessageId(headerValue(arfHeaders, 'original-message-id')) ??
      normalizeMessageId(headerValue(originalHeaders, 'message-id')) ??
      email.inReplyTo ??
      email.references[0] ??
      null,
  };
}

const QUOTE_SEPARATOR_PATTERNS: readonly RegExp[] = [
  /^-{2,}\s*(?:原始邮件|原邮件|转发邮件|轉發郵件|Forwarded message|Original Message|Urspr[üu]ngliche Nachricht|Weitergeleitete Nachricht|Mensaje (?:original|reenviado)|Message (?:original|transf[ée]r[ée])|Messaggio (?:originale|inoltrato)|Mensagem (?:original|encaminhada)|Oorspronkelijk bericht|Doorgestuurd bericht|元のメッセージ|転送されたメッセージ)\s*-{2,}/iu,
  /^(?:发件人|寄件者|差出人)[:：]\s*.+@.+$/u,
  /^在.+写道[:：]$/u,
  /^\d{4}年\d{1,2}月\d{1,2}日.{0,65}(?:<[^<>\s]+@[^<>\s]+>|様|さん)\s*[:：]\s*$/u,
  /^\d{4}[/-]\d{1,2}[/-]\d{1,2}\s+\d{1,2}:\d{2}.{0,80}<[^<>\s]+@[^<>\s]+>\s*[:：]\s*$/u,
  /^(?:begin forwarded message|forwarded message|original message|weitergeleitete nachricht|urspr[üu]ngliche nachricht|message (?:original|transf[ée]r[ée])|mensaje (?:original|reenviado)|messaggio (?:originale|inoltrato)|mensagem (?:original|encaminhada)|oorspronkelijk bericht|doorgestuurd bericht|转发邮件|轉發郵件|原始邮件|元のメッセージ|転送されたメッセージ)\s*[:：]$/iu,
  /^On .+ wrote:\s*$/iu,
  /^Am .+ schrieb .+:\s*$/iu,
  /^Le .+ a [ée]crit\s*:\s*$/iu,
  /^Il giorno .+ ha scritto:\s*$/iu,
  /^El .+ escribi[óo]:\s*$/iu,
  /^Em .+ escreveu:\s*$/iu,
  /^Op .+ schreef .+:\s*$/iu,
  /^From:\s+.+@.+$/iu,
  /^Von:\s+.+@.+$/iu,
  /^_{5,}$/u,
];

/**
 * 剥离回信末尾引用的原外联邮件正文（防止我方页脚自带的 Unsubscribe/Abmelden 令正常买家回复全部误判退订拉黑）。
 */
export function stripQuotedReplyText(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  // A top attribution followed by an explicitly quoted block can have a
  // bottom reply. Require a blank separator before treating it as new text.
  const start = lines.findIndex(line => line.trim().startsWith('>'));
  if (start === 1 || start === 2) {
    const attribution = lines.slice(0, start).join(' ').trim();
    if (/^(?:On .+ wrote|Am .+ schrieb .+):$/iu.test(attribution) && /@|\d{4}/u.test(attribution)) {
      let end = start;
      while (lines[end]?.trim().startsWith('>')) end++;
      if (lines[end]?.trim() === '') lines.splice(0, end + 1);
    }
  }
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('>')) continue;
    if (QUOTE_SEPARATOR_PATTERNS.some((pattern) => pattern.test(trimmed))) {
      break;
    }
    kept.push(line);
  }
  return kept.join('\n').trim();
}

const OOO_SUBJECT_RE =
  /\b(?:out of office|auto(?:matic)?\s*reply|autoreply|abwesenheitsnotiz|automatische\s+antwort|fuori\s+ufficio|respuesta\s+autom[áa]tica|r[ée]ponse\s+automatique)\b/i;

/** 识别自动回复 / 外出休假（OOO），避免把休假自动回复误判为有效回复或退订。 */
export function isAutoReplyOrOoo(email: ParsedEmail): boolean {
  const autoSubmitted = (headerValue(email.headers, 'auto-submitted') ?? '').trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') return true;
  const xAutoreply = (headerValue(email.headers, 'x-autoreply') ?? '').trim().toLowerCase();
  if (xAutoreply === 'yes' || xAutoreply === 'true') return true;
  // X-Auto-Response-Suppress requests suppression of a response, it does not identify the sender as a robot.
  const precedence = (headerValue(email.headers, 'precedence') ?? '').trim().toLowerCase();
  if (precedence === 'auto_reply') return true;
  const own = cutLooseQuotesAndSignatures(stripQuotedReplyText(email.textBody.trim() || htmlReplyToText(email.htmlBody ?? '')));
  const away = OOO_SUBJECT_RE.test(email.subject ?? '') || /^(?:自动回复|外出自动回复|休假通知)/u.test(email.subject ?? '') ||
    /^(?:je suis (?:actuellement )?en cong[ée]|estoy de vacaciones|sono in ferie|i am away on (?:holiday|vacation)|(?:automatische antwort[:：]\s*)?ich bin (?:derzeit |bis .{1,42} )?nicht im b[üu]ro|i(?: am|['’]m) (?:currently )?out of (?:the )?office|我(?:目前|正在)?(?:休假中?|外出办公))/iu.test(own.trim());
  // Recognize the sender's absence in the body even after a salutation.
  // Keep the existing veto for independent business and opt-out requests.
  const absent = /(?:^|[.!。！\n,，]\s*)(?:i(?: am|'m) (?:currently )?(?:on (?:annual |medical |parental )?leave|on vacation|out of (?:the )?office)|ich bin (?:derzeit |aktuell )?im urlaub|(?:estou|estamos) (?:fora do escritorio|de ferias)|(?:estoy|estamos) (?:fuera de la oficina|de vacaciones)|je suis (?:actuellement )?(?:absent[e]? du bureau|en conge)|sono (?:attualmente )?(?:assente|in ferie)|ik ben (?:momenteel )?(?:afwezig|met vakantie))\b|(?:^|[。！\n，])(?:只今|ただいま|現在)?(?:休暇中|不在にしており|休暇をいただいて)/u.test(foldMatchText(own.trim()));
  const absenceNotice = /\b(?:out of (?:the )?office|away from (?:my|the) office|annual leave|on (?:vacation|holiday)|nicht im (?:haus|buro)|abwesend|en conges?|de vacaciones|de ferias|in ferie|met vakantie|afwezig)\b|休暇|不在|休假|外出/u;
  const message = foldMatchText(own);
  const datedAbsence = TEMPORAL_PAUSE_RE.test(message) && absenceNotice.test(message) &&
    !REPORTED_SPEECH_RE.test(message) && !/[?？]/u.test(message) &&
    /\b(?:i|my|ich|mein\w*|je|mon|estoy|estou|sono|ik|mijn)\b|本人|我|(?:いたします|しております|です|ます)/u.test(message);
  if (!away && !absent && !datedAbsence) return false;
  // A vacation sentence alone cannot silence a human request elsewhere in the message.
  // Ignore only absence-scoped instructions and automatic unsubscribe footer controls.
  const rest = own.replace(/(?:please )?(?:do not|don't) (?:contact|email) me (?:during my (?:leave|absence)|while i am away)|期间请勿联系|回复\s*stop\s*退订|reply stop to unsubscribe/giu, ' ');
  const clauses = complianceClauses({ ...email, subject: null, textBody: rest, htmlBody: undefined });
  return !hasPreferenceCue(rest) && !hasBuyerRequest(rest) &&
    !clauses.some(line => explicitStop(line) || deletionInstruction(line));
}

// 仅识别本人对本次来信的断言或举报动作。单独的 spam、投诉、产品质量异议均不足以停联。
const COMPLAINT_STATEMENTS = [
  /^(?:this|that|(?:this|your) (?:message|email|e-mail)) is (?:unsolicited )?(?:spam|junk mail|unsolicited (?:commercial |marketing )?e-?mail)$/,
  /^i(?: have|'ve| will|'ll| am|'m)? (?:already )?(?:report(?:ed|ing)?|mark(?:ed|ing)?) (?:this|you|(?:this|your) (?:message|e-?mails?)) (?:as|for) spam(?: to (?:(?:my|our|your) )?(?:isp|e-?mail provider|gmail|outlook|yahoo|postmaster))?$/,
  /^(?:please |kindly )?(?:stop sending|do not send|don't send)(?: me| us)? (?:your )?(?:spam|junk(?: mail| e-?mails?)?|unsolicited (?:marketing |commercial )?e-?mails?)$/,
  /^(?:请)?(?:不要再|别再|停止)(?:给我(?:们)?)?发送(?:垃圾|骚扰)邮件(?:了)?$/,
  /^(?:bitte )?hören sie auf, (?:mir|uns) spam zu schicken$/,
  /^je signale (?:ce|votre) (?:message|courriel|e-?mail) comme spam$/,
  /^(?:voy a denunciar|denuncio) (?:este|su) (?:correo|mensaje) como spam$/,
  /^(?:これは)?迷惑メールです$/,
  /^your (?:e-?mails|messages) are spam$/,
  /^i (?:am filing|will file|have filed) a spam complaint(?: against you)?$/,
  /^i(?: will|'ll| have) report(?:ed)? you for spamming (?:me|us)$/,
  /^(?:这(?:封邮件)?(?:是|就是)|你们?的邮件是)(?:封|一封)?垃圾邮件(?:,我已举报)?$/,
  /^(?:我(?:要|将|已|已经|会|正在)?|已)(?:举报|投诉)你们?(?:发送|发的|的)?(?:垃圾邮件|骚扰邮件)$/,
  /^(?:das ist spam|esto es (?:spam|correo no deseado)|ceci est (?:un )?spam|c'est (?:du|un) spam|questa è spam|isto é spam)$/,
];

// 整句匹配，避免把链接说明、否定、转述、临时暂停或其他业务对象当成营销退订。
const OPT_OUT_REQUESTS = [
  /^(?:please |kindly )?(?:unsubscribe (?:me|us)|stop (?:contacting|emailing|e-mailing) (?:me|us)|do not (?:contact|email) (?:me|us))(?:,? (?:and|but) (?:please )?(?:send|contact|email|write to|forward)\b)/u,
  /^(?:bitte )?keine (?:weiteren? )?(?:werbemails|werbe-e-mails|werbung|e-mails)(?: mehr)?$/u,
  /^(?:por favor,? )?no (?:me|nos) (?:escriban|escriba|contacten|contacte) más$/u,
  /(?:^|[，,])也?请?(?:别再|不要再|勿再)给我(?:们)?发(?:送)?(?:推广|营销)?邮件了?$/u,
  // First-person objection or an imperative directed at the sender. Require a
  // marketing/list object for removal, not just any deletion or legal term.
  /^(?:please |kindly )?(?:unsubscribe (?:my |our |this )(?:e-?mail )?address from (?:your |the )?(?:mailing |distribution )?list|(?:cease|stop) (?:all |any )?(?:further )?(?:marketing|promotional|sales) (?:communications|messages|e-?mails))(?:$| (?:immediately|and do not|to this address)\b)/u,
  /\bi (?:hereby |formally )?object to (?:all |any )?(?:direct )?marketing\b/u,
  /^(?:bitte )?(?:kontaktieren|schreiben|mailen) sie (?:mich|uns|mir) (?:bitte )?nicht mehr$/u,
  /^(?:bitte )?(?:streichen|entfernen|tragen) sie (?:mich|uns|meine e-mail-adresse) (?:umgehend |sofort )?aus ihr(?:em|er) (?:verteiler(?:liste)?|mailingliste)(?: aus)?(?:$| und )/u,
  /\b(?:hiermit )?widerspreche ich\b.{0,110}\b(?:werblichen?|werbung|direktmarketing)\b/u,
  /^(?:stop, |merci de |veuillez )?(?:ne plus (?:me|nous) (?:contacter|solliciter|relancer)|(?:désabonnez|désinscrivez)-(?:moi|nous)(?: définitivement)?(?: de vos? (?:courriels commerciaux|listes?))?)$/u,
  /^(?:merci de |veuillez )(?:supprimer|retirer) (?:immédiatement )?(?:mon|notre) adresse de vos listes? de diffusion\b/u,
  /\bje m'oppose (?:formellement )?à (?:toute |la )?(?:prospection commerciale|publicité|commercialisation)\b/u,
  /^(?:por favor,? )?(?:(?:den|da|denme) de baja mi (?:correo|dirección)|no vuelvan a (?:enviarme|enviarnos|enviar) (?:publicidad|correos)|(?:quíten|borren|elimínen)(?:me|nos) de (?:su|la) lista)(?:$| (?:inmediatamente|ya|de distribución|de correo)\b)/u,
  /\bejerzo mi derecho de oposición\b.{0,100}\b(?:comunicaciones comerciales|publicidad|marketing)\b/u,
  /^(?:vi (?:prego|chiedo) di )?(?:non (?:contattate|scrivete)(?:mi|ci) più|(?:cancellare|rimuovere) (?:subito )?il mio indirizzo dalla vostra lista commerciale|(?:rimuover|cancellar)(?:mi|ci) dalla vostra (?:mailing list|lista di distribuzione))(?:$| e )/u,
  /\bmi oppongo al trattamento\b.{0,55}\b(?:marketing|pubblicità)/u,
  /^(?:请)?(?:把|将)我(?:的邮箱|的地址)?从(?:你们|贵公司)?的?(?:邮件|推广)?名单(?:里|中)?(?:删除|移除)$/u,
  /(?:^|[，,])(?:以后|今后)?请?(?:别再|不要再|勿再)联系我(?:们)?了?$/u,
  /^(?:please )?remove me from (?:your|the) (?:mailing )?list and (?:remove|block) our (?:entire|whole) domain(?: as well)?$/u,
  /^(?:请)?(?:别再|不要再|勿再)给我发(?:邮件|消息)?(?:了)?$/u,
  /^(?:bitte )?keine werbung mehr$/u,
  /^non scrivete più$/u,
  /^(?:please )?unsubscribe (?:me|us) from (?:your |this )?mailing list(?: immediately)? and do not (?:e-?mail|contact) (?:me|us)(?: again)?$/u,
  /^i (?:no longer (?:wish|want)|do not (?:wish|want)|don't want) to receive (?:any |any more |your )?(?:marketing |promotional |sales )?(?:e-?mails?|messages?|newsletters?)$/,
  /^(?:bitte )?melden sie (?:mich|uns) ab$/,
  /^(?:please |kindly )?remove (?:me|us)$/,
  /^i (?:want|would like) to (?:unsubscribe|opt out)(?: from (?:all |your )?marketing e-?mails)?$/,
  /^no more (?:marketing |promotional |sales )?e-?mails$/,
  /^(?:请)?(?:将|把)我(?:们)?从(?:你们的)?邮件列表中?(?:移除|删除)$/,
  /^(?:bitte )?nehmen sie (?:mich|uns) aus ihrem verteiler$/,
  /^no (?:me|nos) envíen más correos(?: comerciales)?$/,
  /^(?:please |kindly )?(?:stop|unsubscribe(?: (?:me|us))?|opt out)(?: from (?:all |your |this )?(?:(?:mailing |e-?mail |marketing |distribution )?lists?|marketing emails|newsletter))?(?: please)?$/,
  /^(?:please |kindly )?(?:do not|don't|never) (?:contact|e-?mail|write to)(?: me| us)?(?: again| anymore| any more)?$/,
  /^(?:please |kindly )?stop (?:e-?mailing|contacting|writing(?: to)?)(?: me| us)?$/,
  /^(?:please |kindly )?(?:stop sending|do not send|don't send)(?: me| us)? (?:any |any more |more |your )?(?:marketing |promotional |sales |commercial )?(?:e-?mails?|messages?|newsletters?)(?: again| anymore| any more)?$/,
  /^(?:please |kindly )?(?:take (?:me|us) off|remove (?:me|us|my (?:e-?mail(?: address)?|address)) from) (?:your |the |this |all |all your )?(?:mailing |e-?mail |marketing |contact |distribution )?lists?$/,
  /^(?:请|麻烦)?(?:帮我|给我|立即)?(?:退订|取消订阅)(?:所有)?(?:营销邮件|推广邮件|邮件)?$/,
  /^(?:请)?(?:勿再|不要再|不用再|别再|停止|不要|勿)(?:(?:给|向)我(?:们)?)?(?:联系(?:我(?:们)?)?|(?:发|发送|发来)(?:任何)?(?:营销|推广|广告|促销)?邮件)(?:了)?$/,
  /^(?:bitte )?(?:abmelden|nicht mehr (?:kontaktieren|schreiben)|senden sie (?:mir|uns) keine (?:werbung|e-mails) mehr)$/,
  /^(?:veuillez |merci de )?(?:me désinscrire|désinscription|désinscrivez-moi)(?: de votre liste)?$/,
  /^(?:por favor )?(?:darme|denme|dame) de baja(?: de su lista de correo)?$/,
  /^non inviatemi più e-?mail(?: promozionali)?$/,
  /^não me envie mais e-?mails(?: de marketing)?$/,
  /^(?:bitte )?(?:löschen|entfernen) sie (?:mich|uns) aus ihrem (?:e-?mail-?)?verteiler$/,
  /^(?:veuillez )?ne (?:me|nous) contactez plus$/,
  /^(?:por favor,? )?(?:elimínenme|elimíneme|elimíname|bórrame) de (?:su|tu) lista(?: de (?:correo|distribución))?$/,
  /^(?:por favor,? )?remova-me da sua lista de e-?mails$/,
  /^cancellatemi dalla vostra (?:mailing list|lista di distribuzione)$/,
  /^(?:メールの)?配信を停止してください$/,
  /^配信停止(?:してください)?$/,
];

// One forward pass over anchor tags. A malformed opening tag cannot restart
// the search at each href, and nested anchors never rescan earlier text.
export function complianceHtmlText(html: string): string {
  const chunks: string[] = [];
  let kept = 0;
  let open = -1;
  let content = 0;
  for (const tag of html.matchAll(/<\/?a\b[^<>]*>/giu)) {
    if (tag[0][1] !== '/') {
      open = /\shref\s*=/iu.test(tag[0]) ? tag.index : -1;
      content = tag.index + tag[0].length;
    } else if (open >= 0) {
      const label = htmlReplyToText(html.slice(content, tag.index)).trim();
      if (/^(?:unsubscribe|opt out|退订|abmelden|désabonnement|darse de baja|annulla iscrizione)$/iu.test(label)) {
        chunks.push(html.slice(kept, open), ' ');
        kept = tag.index + tag[0].length;
      }
      open = -1;
    }
  }
  return htmlReplyToText(chunks.join('') + html.slice(kept));
}

const SIGNATURE_LINK_LABEL_RE =
  /^(?:unsubscribe|opt[- ]?out|abmelden|d[ée]sabonnement|d[ée]sinscription|darse de baja|annulla iscrizione|uitschrijven|afmelden|descadastrar|manage (?:your )?preferences|退订|退訂|取消订阅|取消訂閱|配信停止)$/iu;

export function stripSignatureFooterControls(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let sawContent = false;
  let inSignoff = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (sawContent && SIGNOFF_LINE_RE.test(trimmed)) {
      inSignoff = true;
      out.push(line);
      continue;
    }
    if (trimmed) sawContent = true;
    if (inSignoff && trimmed) {
      const folded = foldLine(trimmed);
      if (SIGNATURE_LINK_LABEL_RE.test(trimmed) || OUR_OUTBOUND_FOOTER_RE.test(folded) || DISCLAIMER_LINE_RE.test(folded)) {
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

function complianceClauses(email: ParsedEmail): string[] {
  const subject = email.subject ?? '';
  const ownSubject = REPLY_PREFIX_RE.test(subject.trim()) ? '' : subject;
  // A linked footer control is not a request written by the recipient.
  const rawOwnBody = email.textBody.trim()
    ? cutLooseQuotesAndSignatures(stripQuotedReplyText(email.textBody))
    : cutLooseQuotesAndSignatures(stripQuotedReplyText(complianceHtmlText(email.htmlBody ?? '')));
  const from = extractAddress(email.from);
  const ownBody = stripSignatureFooterControls(rawOwnBody)
    .replace(/\u00ad/gu, '')
    .replace(/\b(no env[ií]en correos a) ([\w.+%-]+@[\w.-]+\.\w+)/giu,
      (whole, verb: string, address: string) => address.toLowerCase() === from ? verb + ' esta dirección' : whole)
    // Rejoin only a broken grammatical unit, after excluding quoted text.
    .replace(/\b(address|adresse|me|us|mich|e-?mail|e-mailadres|moi|mon|meine|withdraw|kontaktieren sie)[ \t]*\r?\n[ \t]*(?=(?:from your |aus (?:dem|ihrem) |de votre |da lista |van uw |adresse\b|our consent\b|mich nicht\b))/giu, '$1 ')
    .replace(/(发送|ご連絡は)[ \t]*\r?\n[ \t]*(?=任何|ご遠慮)/gu, '$1')
    .replace(/\b(vuelvan a|ricevere)[ \t]*\r?\n[ \t]*(?=contactarnos|le vostre)/giu, '$1 ')
    .replace(/[\u0091\u0092]/gu, "'")
    // Replace only the exact sender in a direct list-removal command. A
    // delivery address for a requested quote is not a data deletion request.
    .replace(/\b(remove|unsubscribe|take|drop) ([\w.+%-]+@[\w.-]+\.\w+)(?=\s+(?:from|off)\b)/giu,
      (whole, verb: string, address: string) => address.toLowerCase() === from ? verb + ' me' : whole)
    .replace(/(把|将)([\w.+%-]+@[\w.-]+\.\w+)(?=从(?:邮件|营销)?(?:列表|名单)中?移[出除])/gu,
      (whole, verb: string, address: string) => address.toLowerCase() === from ? verb + '我' : whole);
  return [ownSubject, ownBody].flatMap((text) =>
    text.normalize('NFKC').toLowerCase().replace(/[‘’‚‛`´]/gu, "'")
      // 合并常见软换行，防止否定或页脚说明在断行后变成独立命令。
      .replace(/\b(to|not|never|don't|nicht|pas|no|reply|send|sending|sending me|sending us|please|from)\s*\n[ \t]*/gu, '$1 ')
      // Join a single wrapped line inside a mailing-list name or a negated contact verb.
      .replace(/\b(your|the|our|my|ihr(?:em|er|en)|votre|de votre|ne plus me|ne plus nous|ne pas me|ne pas nous)[ \t]*\r?\n[ \t]*(?=(?:mailing list|distribution list|verteiler|liste de diffusion|contacter|ecrire)\b)/gu, '$1 ')
      .replace(/(不要|不用|不必|无需|不需要|不是)[ \t]*\n[ \t]*/gu, '$1')
      // A quoted footer can span several sentences before its opt-out link.
      .split(/(?:写道|原文|引用|示例|\b(?:wrote|reads|says|example|quoted text|footer))[ \t]*:[ \t]*\r?\n/u, 1)[0]!
      // Protect dots inside URLs, email addresses, abbreviations and numeric/ordinal dates before splitting sentences.
      .replace(/https?:\/\/\S{1,2048}|\bwww\.\S{1,2048}|[^\s@<>]{1,64}@[^\s@.<>]{1,63}(?:\.[^\s@.<>]{1,63}){1,8}/gu, (v) => v.replaceAll('.', '\u00b7'))
      .replace(/\b(art|abs|sec|no|nr|mr|ms|mrs|dr|prof)\.(?=\s*[\p{L}\d])/gu, '$1')
      .replace(/\b(\d{1,2})\.(\d{1,2})\.?/gu, '$1/$2')
      .replace(/\b(\d{1,2})\.(?=\s*(?:,|januar|februar|märz|maerz|april|mai|juni|juli|august|september|oktober|november|dezember)\b)/gu, '$1')
      .split(/(?:[.!。！;；\n]+|(?<=[?？])\s+)/u)
      .flatMap((line) => {
        const parts = /^(this is spam|not interested|stop contacting (?:me|us))(?:,\s*| and )(.+)$/u.exec(line.trim());
        return parts ? [parts[1]!, parts[2]!] : [line];
      })
      .map((line) => line.trim().replace(/\s+/gu, ' ')
        .replace(/^(?:hi|hello|thanks|no thanks|thank you|please|您好|谢谢|你好),\s*/u, '')
        .replace(/,\s*(?:please|thanks|thank you|谢谢)$/u, '')
        .replace(/,\s*(?:i|we) (?:never|didn't|did not) (?:sign(?:ed)? up|subscribed?|opt(?:ed)? in)(?: for (?:this|these e-?mails))?$/u, '')
        .replace(/(?:,? (?:immediately|asap|right now|right away))$/u, ''))
      .filter(Boolean),
  );
}

const TRAD_TO_SIMP_MAP: Readonly<Record<string, string>> = {
  請: '请', 聯: '联', 繫: '系', 絡: '络', 郵: '邮', 發: '发', 刪: '删', 退: '退', 訂: '订', 閱: '阅',
  騷: '骚', 擾: '扰', 單: '单', 資: '资', 訊: '讯', 個: '个', 們: '们', 貴: '贵', 後: '后', 暫: '暂',
  時: '时', 號: '号', 週: '周', 轉: '转', 報: '报', 價: '价', 樣: '样', 購: '购', 採: '采', 經: '经',
  業: '业', 務: '务', 電: '电', 話: '话', 謝: '谢', 煩: '烦', 勞: '劳', 駕: '驾', 關: '关', 係: '系',
  續: '续', 絕: '绝', 訴: '诉', 舉: '举', 騙: '骗', 釣: '钓', 魚: '鱼', 師: '师', 違: '违', 規: '规',
  權: '权', 許: '许', 讓: '让', 給: '给', 與: '与', 對: '对', 從: '从', 裡: '里', 這: '这', 麼: '么',
  還: '还', 沒: '没', 無: '无', 須: '须', 慮: '虑', 興: '兴', 專: '专', 屬: '属', 網: '网', 賬: '账',
  戶: '户', 檔: '档', 錄: '录', 庫: '库', 來: '来', 寫: '写', 說: '说', 問: '问', 題: '题', 認: '认',
  識: '识', 處: '处', 廣: '广', 銷: '销', 營: '营', 遞: '递', 達: '达', 遲: '迟', 貨: '货', 確: '确',
};
const TRAD_RE = new RegExp(`[${Object.keys(TRAD_TO_SIMP_MAP).join('')}]`, 'gu');
const HAS_JAPANESE_KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** 拉丁字母去重音并统一小写、非日语文本繁体常用字归一；保留假名浊点与日语汉字，只用于匹配不用于偏移定位。 */
export function foldMatchText(text: string): string {
  const normalized = text.normalize('NFKC').toLowerCase()
    .replace(/[‘’‚‛`´]/gu, "'")
    .normalize('NFKD').replace(/(?<=[a-z])\p{M}+/gu, '').normalize('NFC');
  const cjkNormalized = HAS_JAPANESE_KANA_RE.test(normalized)
    ? normalized
    : normalized.replace(TRAD_RE, (ch) => TRAD_TO_SIMP_MAP[ch] ?? ch);
  return cjkNormalized.replace(/\s+/gu, ' ').trim();
}

function preferenceText(text: string): string {
  return foldMatchText(text);
}

const BENIGN_STOP_COMPOUND_RE =
  /\b(?:emergency[- ]stop(?:\s+(?:switch|button|circuit|valve|device|relay|control)\w*)?|(?:one|non|full|auto|back|hard|end|door|bus|pit)[- ]stop|not-aus(?:-[\p{L}\d]+)?)\b/giu;
const PAST_NON_RECEIPT_RE =
  /\b(?:(?:never|not|n't|didn't|did not|have not|haven't)\s+(?:yet\s+|ever\s+)?(?:received?|got|gotten)|nicht\s+erhalten|pas\s+(?:encore\s+)?re[cç]u|no\s+(?:hemos\s+|he\s+)?recibido|non\s+(?:abbiamo\s+|ho\s+)?(?:ancora\s+)?ricevuto|n[aã]o\s+(?:(?:me|nos)\s+)?(?:chegou|receb\w+|mandou|enviou)|niet\s+ontvangen)\b|(?:没|未)(?:有)?收到|届いて(?:いない|おりません)/iu;
const CHANNEL_SWITCH_INQUIRY_RE =
  /(?:不要|别|不用)(?:发|用)邮件[，,]\s*(?:请|麻烦|直接)?(?:加(?:我)?微信|用?微信|发微信|whatsapp)/iu;

const ERASE_ACTION =
  /\b(?:delete|erase|purge|remove|erasure|entfern\w*|losch\w*|supprim\w*|effac\w*|elim(?:in|inier)\w*|borr\w*|suprim\w*|cancell\w*|rimuov\w*|apag\w*|exclu\w*|remov\w*|verwijder\w*|wis\w*)\b|删除|删掉|清除|抹去|移除|削除|消去/u;
const PERSONAL_OBJECT =
  /\b(?:my|our|meine\w*|unsere\w*|mes|mon|nos|notre|mi|mis|nuestros?|miei|nostri|mio|nostro|(?:os\s+)?(?:meus?|minhas?|nossos?|nossas?)|(?:al\s+)?(?:mijn|onze))\b.{0,42}\b(?:data|information|details|records|e-?mail|address|(?:kontakt|personen)?daten|adresse|donnees|coordonnees|datos|correo|direccion|dati|recapiti|indirizzo|dados(?:\s+pessoais)?|informacoes|(?:persoons|persoonlijke\s+)?gegevens)\b|(?:我|我们|本人|此|该|这个)(?:在[^，。]{1,15})?的?(?:个人|联系)?(?:信息|资料|数据|联系方式|方式|邮箱|地址|记录)|(?:私|弊社|当社|自分)?の?個人情報/u;
const PRODUCT_LIST = /\b(?:price|product|parts?|packing|shopping|stock|order|material|spare|exclusion|block) lists?\b|价目表|报价单|产品清单|黑名单/u;
const MAILING_LIST = /\b(?:lists?|mailings?|distribution list|verteiler\w*|mailingliste|listes?|listas?|mailinglijst|verzendlijst|lijst)\b|名单|列表|通讯录|配信リスト/u;
const CONTACT_ACTION = /\b(?:contact\w*|recontact\w*|e-?mail\w*|mail(?:en|t)?|writ\w*|send\w*|messag\w*|correspondence|inbox|campaigns?|korrespondenz|schreib\w*|kontakt\w*|anschreib\w*|meld\w*|envoy\w*|recevoir|courriels?|ecri\w*|sollicit\w*|relanc\w*|escrib\w*|envi\w*|mand\w*|correos?|scriv\w*|contatt\w*|ricontatt\w*|invi\w*|messaggi|contat\w*|escrev\w*|receber|mensagens?|benader\w*|stuur\w*|berichten)\b|联系|发信|发邮件|发送|打扰|来信|投递|再发|别发|推送|寄送|連絡|メール/u;
const PROHIBITION = /\b(?:no more(?! than)|no further (?=(?:contact|e-?mails?|mails?|messages?|correspondence|communications?|outreach|marketing|solicitations?|offers?|calls?|follow[- ]?ups?)\b)|never|do not|don't|dont|refrain|avoid|stop|cease|exclude|out of (?:your |future |all )?(?:campaigns?|mailings?|outreach)|unterlassen|nie(?:mals)?|nicht(?: mehr| wieder| erneut| weiter)?|keinen? (?:weiteren? )?(?:kontakt\w*|e-?mails?|werbung|nachrichten)|ne (?:pas|plus|jamais|(?:me |nous |m')\w+ (?:pas|plus|jamais))|(?:nunca mas|ya no)\b|no (?:(?:me |nos |se |te )?(?:vuelv\w*|volver|contact\w*|escrib\w*|envi\w*|pong\w*|comuniqu\w*|mand\w*)|(?:quiero|queremos|deseo|deseamos) (?:mas |recibir)|mas (?:correos?|mensajes?|e-?mails?|contacto\w*|publicidad|comunicaciones))|non (?:(?:mi |ci )?(?:contatt\w*|ricontatt\w*|scriv\w*|invi\w*|mand\w*|desider\w*|voglio|vogliamo)|(?:contatt\w*|scriv\w*|invi\w*|mand\w*)(?:mi|ci)|piu (?:contatt\w*|e-?mails?|messaggi))|nao (?:(?:me |nos )?(?:volte\w*|contac?t\w*|escrev\w*|envi\w*|mand\w*|entr\w*|incomod\w*)|(?:quero|queremos|desejo|desejamos) (?:mais |receber)|entrar (?:mais )?em contac?to|mais (?:receber|contac?t\w*|e-?mails?|mensagens?))|niet meer|nooit meer|geen (?:verdere )?(?:contact|e-?mails?|mails?|berichten) meer)\b|不要|不再|勿|别|停止|拒收|ご遠慮|お控え|控えて|お断り|送らないで|しないで|不要です/u;
const CONDITIONAL_OR_QUOTED = /^(?:if |unless |for example|example:|suppose |what if |wenn |falls |si |se |als |indien |假如|如果|例如)|[“”"？?]/u;

// Shared 9-language temporal/absence pause qualifier: blocks irreversible opt-out while keeping review/reply-stop holds.
export const TEMPORAL_PAUSE_RE = new RegExp(
  [
    /\b(?:until|till)\s+[\p{L}\d]/u.source,
    /\b(?:temporarily|for now|for the time being|during (?:my |our )?(?:leave|absence|vacation|holiday)|while (?:i(?:'m| am)|we are) (?:away|out|on (?:leave|vacation|holiday)))\b/u.source,
    /\b(?:for|in|after)\s+(?:the\s+next\s+|another\s+|a\s+few\s+)?(?:\d+|one|two|three|four|five|six|couple\s+of)\s+(?:days?|weeks?|months?|quarters?|years?)\b/u.source,
    /\b(?:reach out|contact (?:me|us)|check back|follow up|try again|get back)\b.{0,32}\b(?:later|next\s+(?:week|month|quarter|year)|in\s+q[1-4])\b/u.source,
    /\bbis(?:\s+(?:zum|zur|einschliesslich|ende|anfang|mitte|nachste\w*|kommende\w*|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|januar|februar|marz|april|mai|juni|juli|august|september|oktober|november|dezember|\d))/u.source,
    /\b(?:vorerst|vorlaufig|vorubergehend|im moment|fur den moment|wahrend mein\w* (?:urlaub\w*|abwesenheit))\b/u.source,
    /\b(?:fur|in|nach)\s+(?:den\s+nachsten\s+)?(?:\d+|einigen|paar|zwei|drei|vier|funf|sechs)\s+(?:tagen?|wochen|monaten?|quartalen?)\b/u.source,
    /\bhasta\s+(?:el|la|los|las|nuevo aviso|la proxima|que|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|lunes|martes|miercoles|jueves|viernes|sabado|domingo|\d)/u.source,
    /\b(?:por ahora|por el momento|de momento|temporalmente|provisionalmente|mientras est\w+ fuera)\b/u.source,
    /\b(?:por|durante|en|dentro de)\s+(?:los\s+proximos\s+)?(?:\d+|un|dos|tres|cuatro|cinco|seis|algunos|unos)\s+(?:dias|semanas|meses|trimestres)\b/u.source,
    /\bjusqu(?:'|\s+)(?:a|au|aux|en)\b/u.source,
    /\b(?:pour l'instant|pour le moment|temporairement|provisoirement|pendant mon absence|durant mes conges)\b/u.source,
    /\b(?:pendant|durant|dans|d'ici)\s+(?:les\s+prochains\s+)?(?:\d+|un|deux|trois|quatre|cinq|six|quelques)\s+(?:jours|semaines|mois|trimestres)\b/u.source,
    /\bfino\s+a(?:l|lla|llo|i|gli|lle|\s+[\p{L}\d]|\d)/u.source,
    /\b(?:per ora|per il momento|al momento|temporaneamente|provvisoriamente|durante la mia assenza)\b/u.source,
    /\b(?:per|tra|fra)\s+(?:i\s+prossimi\s+)?(?:\d+|un|due|tre|quattro|cinque|sei|alcuni|qualche)\s+(?:giorni|settimane|mesi|trimestri)\b/u.source,
    /\bate\s+(?:segunda|terca|quarta|quinta|sexta|sabado|domingo|o\s+fim|o\s+proximo|a\s+proxima|que|janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|\d)/u.source,
    /\b(?:por enquanto|por ora|no momento|temporariamente|provisoriamente|durante minha ausencia)\b/u.source,
    /\b(?:por|durante|daqui a|em)\s+(?:os\s+proximos\s+)?(?:\d+|um|dois|tres|quatro|cinco|seis|alguns)\s+(?:dias|semanas|meses|trimestres)\b/u.source,
    /\btot(?:dat)?\s+(?:maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag|zondag|volgende|eind|begin|nader|\d)/u.source,
    /\b(?:voorlopig|tijdelijk|voor nu|op dit moment|tijdens mijn (?:vakantie|afwezigheid))\b/u.source,
    /\b(?:voor|gedurende|over|binnen)\s+(?:de\s+komende\s+)?(?:\d+|een|twee|drie|vier|vijf|zes|enkele|paar)\s+(?:dagen|weken|maanden|kwartalen)\b/u.source,
    /(?:暂时(?:不要|别|不用|请勿|先不)|期间(?:请勿|不要|别)?|这(?:几|两|三|四|五|六|\d+)个?(?:天|周|星期|月|季度)|(?:休假|出差)期间|(?:(?:\d+|一|二|两|三|四|五|六|几|半)个?(?:天|周|星期|月|季度|年)|下个?(?:周|星期|月|季度)|明年|过段时间|晚些时候)(?:后|之后|以后)?再(?:联系|发|聊|谈|沟通))/u.source,
    /(?:(?:来週|来月|来年|月末|年末|休み明け|帰社|\d+\s*(?:月|日|週))まで|(?:休暇|不在)中(?:は|につき|のため|ですので|なので)?|当面(?:の間)?は?|(?:\d+|[一二三四五六数])\s*(?:日|週間|ヶ月|か月|カ月|ケ月|四半期)(?:間|後))/u.source,
  ].join('|'),
  'u',
);

export const REPORTED_SPEECH_RE =
  /\b(?:said|told (?:me|us)|sagte|sagten|schrieb|fragte|meinte|dijo|dijeron|escribio|(?:cliente|colega|companero|jefe)\s+(?:dice|pregunto|comento)|a dit|ont dit|disait|a ecrit|a demande|ha detto|hanno detto|diceva|ha scritto|ha chiesto|disse|disseram|escreveu|perguntou|zei|zeiden|schreef|vroeg)\b|(?:同事|客户|经理|老板|别人|对方|有人)(?:说|问|写道|提到)|(?:と(?:言っ|書い|聞い)(?:てい|た)|とのこと)/u;

const TOPIC_SCOPED_REFUSAL_RE =
  /\b(?:about|regarding|concerning|on) this (?:order|shipment|invoice|delivery|ticket|case|quote|project)\b/u;
const SPANISH_PRETERITE_FIRST_PERSON_RE = /\bno\s+(?:contact|escrib|envi|mand|llam)[ée]\b/iu;

function hasPreferenceCue(text: string): boolean {
  // Keep numeric dates in the same clause as the temporary contact restriction.
  return text.replace(/\b(\d{1,2})\.(\d{1,2})\.?/gu, '$1/$2').split(/[.!。！;；\n]+/u).some((sentence) => {
    const folded = preferenceText(sentence);
    if (!folded || TEMPORAL_PAUSE_RE.test(folded)) return false;
    return /\b(?:unsubscribe|opt out|abmelden|desinscri\w*|desabonn\w*|darme de baja|uitschrijv\w*|afmelden)\b|退订|取消订阅|配信停止/u.test(folded) ||
      (ERASE_ACTION.test(folded) && (PERSONAL_OBJECT.test(folded) || MAILING_LIST.test(folded))) ||
      (CONTACT_ACTION.test(folded) && PROHIBITION.test(folded));
  });
}

function splitRefusalSubclauses(text: string): string[] {
  return text.split(
    /[,，、;；。.!！\n]|(?:并且|同时|以及|并|而且)|\s+(?:and|but|if|as|because|since|when|while|though|although|und|aber|wenn|falls|weil|da|sobald|et|mais(?= (?:ne |plus |veuillez |merci |svp |je |nous |d[eé]sabonn|d[eé]sinscri|arr[eê]t|cess|stop|retir|supprim|effac|enlev))|car|parce que|puisque|pero|y|porque|ya que|como|e|ma|perch[eé]|poich[eé]|pois|en(?= (?:neem\w*|stuur\w*|zend\w*|e-?mail\w*|mail\w*|schrijf\w*|meld\w*|verwijder\w*|stop\w*|benader\w*|contacteer\w*|gelieve|graag|alstublieft|wilt|kunt|zou|ik|wij|we|mij|me|ons|geen|niet|nooit)\b)|omdat|want|als|indien)\s+/iu,
  );
}

// A possible communication restriction that falls short of an explicit
// instruction must still reach the existing review queue, even alongside a decline.
export function possibleContactRefusal(text: string): boolean {
  if (CHANNEL_SWITCH_INQUIRY_RE.test(text)) return false;
  const cleaned = text.replace(BENIGN_STOP_COMPOUND_RE, ' ');
  return splitRefusalSubclauses(cleaned).some((part) => {
    if (!part.trim() || SPANISH_PRETERITE_FIRST_PERSON_RE.test(part)) return false;
    const clause = preferenceText(part).replace(PAST_NON_RECEIPT_RE, ' ');
    if (!clause || PRODUCT_LIST.test(clause)) return false;
    if (/\b(?:do not|don't|dont|never) (?:unsubscribe|remove|delete|erase|stop)|(?:不要|不用|别)(?:退订|删除|移除|停止)/u.test(clause)) return false;
    if (isCoreStopClause(part)) return true;
    return (CONTACT_ACTION.test(clause) && PROHIBITION.test(clause) &&
      /\b(?:me|us|my|our|mich|mir|uns|moi|nous|conmigo|nosotr\w*|comigo|conosco|connosco|mi|ci|mij|ons|inbox|correspondence|campaigns?|korrespondenz|again|anymore|further|never|nicht|nie|plus|jamais|mas|nunca|piu|mais|niet meer|nooit meer|geen contact)\b|再|以后|今后|这个地址|此地址|ご?連絡|メール/u.test(clause)) ||
      (MAILING_LIST.test(clause) && /\b(?:off|exclude|strike|take|drop|remove|delete|erase|quiten\w*|retir\w*|elimin\w*|borr\w*|cancell\w*|rimuov\w*|remov\w*|exclu\w*|verwijder\w*)\b|删|移除|去掉|剔除|削除|外して/u.test(clause));
  });
}

export function deletionRequest(line: string): boolean {
  const text = preferenceText(line);
  if (/\b(?:do not|don't|dont|not asking|never|nicht|ne pas|no borrar|non cancellare|nao apagar|niet verwijderen|if|unless)\b|不要|不用|别|无需|示例/u.test(text)) return false;
  if (isCoreStopClause(line)) return false;
  // A right of erasure may be exercised without a possessive before "data".
  // Requiring both an explicit request and a privacy object avoids treating
  // simple references to privacy policies as instructions.
  const right = /\b(?:right to (?:be forgotten|erasure)|recht auf (?:vergessenwerden|loschung)|droit (?:a l'oubli|a l'effacement|d'effacement)|derecho (?:al olvido|de supresion)|diritto (?:all'oblio|alla cancellazione)|direito (?:ao esquecimento|de apagamento)|recht op gegevenswissing)\b|被遗忘权/u;
  const exercise = /\b(?:exercise|invoke|exercising|request|exerce|demande|solicit\w*|ejerzo|esercito|richiedo|verlange|fordere|beantrage|mache|beroep|verzoek)\b|行使|申请/u;
  if (right.test(text) && exercise.test(text)) return true;
  const privacy = /\b(?:gdpr|dsgvo|rgpd|ccpa|avg|lgpd)\b|个人信息保护法/u;
  const data = /\b(?:personal (?:data|information)|personenbezogene\w* daten|donnees personnelles|datos personales|dati personali|dados pessoais|persoonsgegevens)\b|个人(?:资料|数据|信息)|個人(?:情報|データ)/u;
  const personal = PERSONAL_OBJECT.test(text) || (privacy.test(text) && data.test(text)) ||
    /\b(?:personal data|personal information|datos personales|donnees personnelles|dati personali|dados pessoais|persoonsgegevens|personenbezogene[nr]? daten)\b.{0,48}\b(?:about me|on me|sobre (?:mi|mim)|me concernant|che mi riguardano|van mij|uber mich)\b|(?:私|弊社|本人)の個人データ/u.test(text) ||
    /\b(?:my|our) (?:right to (?:erasure|be forgotten)|personal info|customer profile|contact record)\b/u.test(text) ||
    /\b(?:me|us) from (?:your |the )?(?:database|records|crm|system)\b/u.test(text);
  const erase = ERASE_ACTION.test(text) || /\b(?:erasure|effacement|borrado|supresion|cancellazione|apagamento|verwijdering|loschung|right to be forgotten)\b/u.test(text);
  return erase && personal && !MAILING_LIST.test(text);
}

function deletionInstruction(line: string): boolean {
  if (deletionRequest(line)) return true;
  // Split only following an independent contact refusal. This preserves
  // "do not remove or delete my data" and conditional or quoted requests.
  if (CONDITIONAL_OR_QUOTED.test(line) || REPORTED_SPEECH_RE.test(preferenceText(line))) return false;
  const parts = line.split(/[,，、]|\s+(?:and|und|et|y|e|en)\s+|并且|并|同时/iu);
  let refused = false;
  for (const part of parts) {
    if (refused && deletionRequest(part)) return true;
    if (explicitStop(part)) refused = true;
  }
  return false;
}

export function requestsDataDeletion(email: ParsedEmail): boolean {
  return complianceClauses({ ...email, subject: null }).some(deletionInstruction);
}

function unwrapModalRequestQuestion(line: string): string {
  const trimmed = line.trim();
  if (!/[?？]$/u.test(trimmed) || /[“”"]/u.test(trimmed)) return trimmed;
  const folded = preferenceText(trimmed);
  if (/^(?:if|when|unless|what|why|how|where|who|wenn|falls|si|se|als|indien)\b|\bwhat happens\b|如果|假如|什么|为什么/u.test(folded)) {
    return trimmed;
  }
  const enModal = /^(?:(?:could|would|can|will) you(?: (?:please|kindly))?|konnten sie(?: bitte)?|wurden sie(?: bitte)?|pourriez-vous|pouvez-vous|¿?(?:podrian?|puede(?:n)?)(?: por favor)?|potrebbe(?:ro)?|potete|poderia(?:m)?)\s+(.+?)[?？]$/iu.exec(folded);
  if (enModal) return enModal[1]!.trim();
  if (/^(?:wilt|kunt|zou) u\s+.+[?？]$/iu.test(trimmed)) return trimmed.replace(/[?？]+$/u, '').trim();
  return trimmed;
}

function unwrapPoliteFraming(folded: string): string {
  let out = folded.trim();
  // 1. Strip leading greetings, polite markers and 1st-person request/notification wrappers.
  for (let i = 0; i < 4; i += 1) {
    const prev = out;
    out = out
      .replace(/^(?:(?:hi|hello|hallo|guten tag|bonjour|bonsoir|salut|hola|buenos dias|buenas tardes|buongiorno|buonasera|salve|ola|bom dia|boa tarde|goedemorgen|goedemiddag)[,，!！]?\s+|(?:您好|你好|こんにちは|お世話になっております)[,，、!！]?\s*)/u, '')
      .replace(/^(?:(?:please|kindly|also|bitte|por favor|favor|s'il vous plait|svp|merci de(?: bien vouloir)?|veuillez|per favore|per cortesia|cortesemente|alstublieft|graag|gelieve)[,，]?\s+|(?:请|麻烦|劳驾)[,，]?\s*)/u, '')
      .replace(/^今後[、,]\s*/u, '今後')
      .replace(/^(?:(?:i|we) (?:kindly )?(?:ask|request) (?:that )?you (?:to )?|(?:ich bitte|wir bitten) sie(?: darum)?,? |(?:ich mochte|wir mochten),? dass sie |(?:les?|te|os) (?:ruego|rogamos|pido|pedimos|solicito|solicitamos|agradeceria|informo|informamos)(?:,? por favor,?)?(?: que)? |je vous (?:prie|demande|remercie) de(?: bien vouloir)? |nous vous (?:prions|demandons) de |(?:vi|la|ti) (?:prego|preghiamo|chiedo|chiediamo) di |(?:vi|la) (?:scrivo|scriviamo|informo|informiamo) per (?:dir(?:vi|le)|comunicar(?:vi|le)|informar(?:vi|la)) che |(?:peco|pedimos)(?:-lhe|-lhes)?(?:,? por favor,?)? (?:que |para )?|ik verzoek u(?: vriendelijk)?(?: om)? |wij verzoeken u(?: vriendelijk)?(?: om)? )/u, '')
      .trim();
    if (out === prev) break;
  }
  // 2. Strip trailing thanks, politeness and urgency markers (with or without comma).
  for (let i = 0; i < 3; i += 1) {
    const prev = out;
    out = out
      .replace(/(?:[,，]?\s+(?:please|thanks(?: a lot)?|thank you(?: very much)?|many thanks|at all|immediately|asap|right now|right away|bitte|danke(?: schon| sehr)?|vielen dank|besten dank|umgehend|sofort|por favor|muchas gracias|gracias|inmediatamente|s'il vous plait|svp|merci(?: beaucoup| d'avance)?|definitivement|immediatement|per favore|per cortesia|grazie(?: mille)?|subito|obrigad[oa]|muito obrigad[oa]|imediatamente|alstublieft|a\.?u\.?b\.?|dank u(?: wel)?|bedankt|onmiddellijk)|[,，]?(?:谢谢|多谢|感谢))$/u, '')
      .trim();
    if (out === prev) break;
  }
  return out;
}

// Shared grammatical families for explicit personal opt-out / contact refusal across 9 languages.
const CORE_STOP_PATTERNS: readonly RegExp[] = [
  // ---- Family 1: Explicit unsubscribe & mailing-list removal ----
  // Require a first-person withdrawal and the communication it concerns.
  /^(?:i|we) (?:hereby )?(?:withdraw|revoke) (?:my|our) consent (?:to receive|for) (?:your |any |further )?(?:marketing|promotional|commercial|sales) (?:e-?mails?|messages?|communications?)$/u,
  /^(?:i|we) (?:hereby )?object to (?:any |all )?(?:further )?direct marketing$/u,
  /^(?:i|we) (?:hereby )?opt out of (?:all |your )?(?:marketing |promotional |commercial )?(?:e-?mails?|mailings?|newsletters?)$/u,
  /^(?:cease|stop) (?:all )?(?:further )?(?:contact|communication|correspondence) with (?:me|us)$/u,
  /^(?:take|remove) (?:me|us|(?:my|our|this) (?:e-?mail )?address) (?:off|from) (?:your |the )?(?:distribution|mailing|marketing) lists?$/u,
  /^(?:ich widerspreche|hiermit widerspreche ich) der (?:nutzung|verarbeitung|verwendung) meiner (?:personenbezogenen )?daten (?:fur|zu) (?:werbezwecken?|direktmarketing)$/u,
  /^(?:ich widerrufe|hiermit widerrufe ich) meine einwilligung (?:zum erhalt|zur zusendung) von (?:werbung|werbe-?e-?mails)$/u,
  /^(?:je retire mon|nous retirons notre) consentement a recevoir (?:vos |des )?(?:courriels|e-?mails|messages publicitaires)$/u,
  /^(?:me|nous) (?:retirer|supprimer) de (?:votre liste|vos listes) de diffusion$/u,
  /^cesser (?:tout contact|toute communication) avec (?:moi|nous)$/u,
  /^(?:(?:i|we) (?:want|wish|would like) to )?(?:unsubscribe(?: (?:me|us|(?:my|our|this) (?:e-?mail )?address))?|opt(?: (?:me|us))? out)(?: (?:from|of) (?:all |any |your |the |this )?(?:[\w-]+ ){0,2}(?:lists?|e-?mails?|mailings?|newsletters?|communications?))?$/u,
  /^(?:(?:ich mochte|wir mochten) (?:mich|uns) )?(?:abmelden|austragen)|^(?:melden|tragen) sie (?:mich|uns) (?:ab|aus)$|^(?:loschen|entfernen|streichen|nehmen|tragen) sie (?:mich|uns|meine (?:e-?mail-?)?adresse) (?:aus|von) ihr(?:em|er|en) (?:[\w-]*verteiler\w*|mailingliste|liste)(?: aus)?$/u,
  /^(?:(?:quiero|queremos|deseo|deseamos|quisiera|solicito) )?(?:(?:dar(?:me|nos)?|denme|dennos|dame|den|da) de baja(?: (?:mi|nuestro) (?:correo|direccion|e-?mail)| de (?:su|la|tu|vuestra) lista(?: de [\w ]+)?)?|desuscrib(?:irme|irnos|anme)|(?:elimin|borr|quit|saqu)(?:en|e|a)?(?:me|nos)? de (?:su|la|tu|vuestra) (?:lista(?: de [\w ]+)?|base de datos de (?:marketing|contactos)))$/u,
  /^(?:(?:je (?:veux|souhaite|voudrais)|nous (?:voulons|souhaitons)) )?(?:(?:me |nous )?d?esabonn(?:er|ez)(?:-(?:moi|nous))?|d?esinscription|(?:me |nous )?d?esinscri(?:re|vez)(?:-(?:moi|nous))?|(?:supprim|retir|effac|enlev)(?:ez|er)(?:-(?:moi|nous)| (?:mon|notre) (?:adresse|e-?mail|courriel)) de (?:votre|vos) listes?(?: [\w']+){0,3})(?: de (?:votre|vos) (?:listes?(?: [\w']+){0,3}|courriels?(?: commerciaux)?))?$/u,
  /^(?:(?:voglio|vorrei|desidero|chiedo di) )?(?:disiscriv(?:etemi|ermi|eteci|erci)|(?:cancell|rimuov|togli)(?:ate|ete|ere)?(?:mi|ci| il mio indirizzo) dalla vostra (?:mailing list|lista(?: [\w]+){0,2}))$/u,
  /^(?:(?:quero|queremos|desejo|gostaria de) (?:me |nos )?)?(?:descadastr(?:ar|em?-me)|desinscrev(?:er|am?-me)|cancelar (?:a )?(?:minha )?inscricao|(?:remov|retir|exclu)(?:am?|er)(?:-me|-nos| (?:o )?meu (?:e-?mail|endereco)) da (?:sua|vossa) lista(?: de [\w -]+)?)$/u,
  /^(?:(?:ik wil|wij willen) (?:mij|me|ons) )?(?:afmelden|uitschrijven)|^(?:(?:schrijf|meld)(?:t u)? (?:mij|me|ons) uit|verwijder(?:t u)? (?:mij|me|ons|mijn (?:e-?mail)?adres) uit (?:uw|jullie) (?:mailing|verzend)?lijst)$/u,
  /^(?:帮我|给我|立即)?(?:退订|取消订阅)(?:所有)?(?:营销|推广)?(?:邮件)?$|^(?:把|将)?(?:我|我们|我的?(?:邮箱|地址)|此邮箱)从(?:你们|贵司|贵公司)?的?[^，。]{0,8}(?:名单|列表)[中里]?(?:删掉|删除|移除|去掉)$/u,
  /^(?:メールの)?(?:配信(?:を)?(?:停止|解除)|購読解除)(?:して(?:ください)?|を?お願いします|願います)?$/u,

  // ---- Family 2: Direct contact / email prohibition directed at sender ----
  // English
  /^(?:never|do not|don't|dont) (?:ever )?(?:reach out(?: to)?|get in touch(?: with)?|contact|message|write(?: to)?|e-?mail|send (?:(?:any |more |further )?(?:[\w-]+ )?(?:e-?mails?|messages?) to)) (?:me|us|this (?:e-?mail )?address)(?: at this address)?(?: ever)?(?: again| anymore| any more| any further| further| in (?:the )?future)?$/u,
  /^(?:stop|cease|quit|refrain from) (?:ever |further )?(?:getting in touch(?: with)?|reaching out(?: to)?|contacting|e-?mailing|messaging|writing(?: to)?)(?: (?:me|us))?(?: again| anymore| any more| any further| in (?:the )?future)?$/u,
  /^(?:(?:stop|cease) sending|(?:do not|don't|dont|never) send)(?: (?:me|us))? (?:any |any more |more |further |your )*(?:marketing |promotional |sales |commercial )?(?:e-?mails?|messages?|newsletters?)(?: to (?:me|us|this address))?(?: again| anymore| any more| any further)?$/u,
  /^no (?:more|further) (?:marketing |promotional |sales |commercial )?(?:e-?mails?|mails?|messages?|contact|correspondence)$|^leave (?:me|us) alone$/u,
  // German
  /^(?:kontaktier(?:e|t|en sie)?|schreib(?:e|t|en sie)?|mail(?:e|t|en sie)?|benachrichtig(?:e|t|en sie)?|belastig(?:e|t|en sie)?) (?:mich|mir|uns) (?:nicht(?: mehr| wieder| erneut| weiter| noch einmal)?|nie(?:mals)?(?: wieder)?)(?: an| per e-?mail)?$|^lassen sie (?:mich|uns) in ruhe$/u,
  /^(?:(?:mich|uns|mir) )?(?:nicht(?: mehr| wieder| erneut| weiter)?|nie(?:mals)?(?: wieder)?) (?:zu )?(?:kontaktieren|anschreiben|schreiben|mailen|anzuschreiben)$/u,
  /^horen sie (?:bitte )?auf,? (?:mich|mir|uns) (?:weiter(?:hin)? )?(?:zu kontaktieren|anzuschreiben|zu schreiben|(?:werbe-?)?e-?mails zu (?:schicken|senden))$/u,
  /^(?:nehmen sie |nimm |nehmt )?(?:(?:mit|zu) (?:mir|uns) )?(?:keinen (?:weiteren )?kontakt(?: mehr)?|nicht mehr kontakt)(?: (?:mit|zu) (?:mir|uns))?(?: mehr)? (?:auf|aufnehmen)$/u,
  /^(?:nehmen sie |nimm |nehmt )?(?:nicht mehr|nie wieder|nicht erneut) (?:mit (?:mir|uns) (?:in kontakt treten|kontakt aufnehmen)|kontakt (?:mit|zu) (?:mir|uns) (?:auf|aufnehmen))$/u,
  /^(?:melden sie sich|melde dich|meld dich|meldet euch) (?:bei (?:mir|uns) )?(?:nicht mehr|nie wieder|nicht wieder)(?: bei (?:mir|uns))?$/u,
  /^(?:sehen sie )?(?:von (?:einer |jeder |jeglicher |allen )?(?:weiterer |weiteren )?(?:kontaktaufnahmen?|kontakt|e-?mails?|nachrichten|zusendungen) (?:ab|absehen)|davon ab,? (?:mich|uns) (?:weiterhin |erneut |wieder )?(?:zu kontaktieren|anzuschreiben))$/u,
  /^unterlassen sie (?:jeden weiteren kontakt|(?:jede|jegliche|alle|weitere) (?:weitere[n]? )?(?:kontaktaufnahmen?|e-?mails?|werbe-?e-?mails?|werbemails?|nachrichten|zusendungen))$/u,
  /^(?:(?:(?:senden|schicken|mailen|schreiben) sie (?:mir|uns)|(?:mir|uns)) )?keine (?:weiteren? )?(?:werbe-?)?(?:e-?mails?|mails?|nachrichten|werbung|zusendungen)(?: an (?:mich|uns))?(?: mehr)?(?: zu (?:senden|schicken|schreiben))?$/u,
  // Spanish (requires 1st-person object or explicit repetition/cessation so preterite "no contacté" never matches)
  /^(?:ya |nunca (?:mas )?)?no (?:(?:me|nos) (?:vuelv(?:as?|an|ais) a )?(?:contact(?:es?|en|eis|ar)|escrib(?:as?|an|ais|ir)|(?:envi|mand)(?:es?|en|eis|ar)(?: mas)? (?:(?:sus |estos )?(?:correos?(?: electronicos?)?|e-?mails?|mensajes?|publicidad)))|(?:vuelv(?:as?|an|ais) a |volver a )(?:contactar(?:me|nos| conmigo| con nosotr[oa]s)?|escribir(?:me|nos)?|(?:enviar|mandar)(?:me|nos)? (?:(?:mas |sus )?(?:correos?(?: electronicos?)?|e-?mails?|mensajes?|publicidad)))|(?:contact(?:es?|en|eis|ar)|escrib(?:as?|an|ais|ir))(?:me|nos)? (?:conmigo|con nosotr[oa]s|mas|nunca mas|de nuevo|otra vez|nuevamente)|contact(?:es?|en|eis) conmigo|(?:envi|mand)(?:es?|en|eis) mas (?:correos?(?: electronicos?)?|e-?mails?|mensajes?|publicidad)(?: a esta direccion)?)(?: (?:conmigo|con nosotr[oa]s))?(?: mas| nunca mas| de nuevo| otra vez| nuevamente)?$/u,
  /^(?:nunca mas|ya no) (?:me|nos) (?:contact(?:es?|en|eis)|escrib(?:as?|an|ais)|(?:envi|mand)(?:es?|en|eis) (?:correos?|e-?mails?|mensajes?))(?: mas)?$/u,
  /^no (?:(?:se|te|os) (?:vuelv(?:as?|an|ais) a )?(?:pong(?:as?|an|ais)|comuniqu(?:es?|en|eis)|poner|comunicar)|(?:vuelv(?:as?|an|ais) a )?(?:poner|comunicar)(?:se|te|os))(?: mas| nunca mas| de nuevo| nuevamente)? (?:en contacto )?(?:conmigo|con nosotr[oa]s)?(?: mas| nunca mas| de nuevo| otra vez| nuevamente)?$/u,
  /^no (?:vuelv(?:as?|an|ais) a )?(?:poner(?:se|te|os)|(?:se|te) pong(?:an?|as)) en contacto(?: conmigo| con nosotr[oa]s)?(?: mas| de nuevo| nunca mas)?$/u,
  /^(?:dej(?:a|e|en|ad)|absteng(?:ase|anse)) de (?:(?:volver a )?(?:contactar|escribir)(?:me|nos| conmigo| con nosotr[oa]s)?|(?:enviar|mandar)(?:me|nos)? (?:(?:mas |sus |estos )?(?:correos?(?: electronicos?)?|e-?mails?|mensajes?|publicidad|comunicaciones)))$/u,
  // French (both ne...plus and ne...pas, conjugated and infinitive)
  /^ne (?:(?:pas|plus(?: jamais)?) (?:me |nous |m')(?:contacter|recontacter|ecrire|relancer|solliciter|(?:envoyer|adresser) (?:d'|de |des |vos )?(?:e-?mails?|mails?|courriels?|messages?))|(?:me |nous |m')(?:contact(?:ez?|er)|recontact(?:ez?|er)|ecri(?:s|vez|re)|relanc(?:ez|er)|sollicit(?:ez|er)) (?:pas|plus(?: jamais)?)|(?:me |nous |m')(?:envoy(?:ez|er)|adress(?:ez|er)) (?:pas|plus(?: jamais)?) (?:d'|de |des |vos )?(?:e-?mails?|mails?|courriels?|messages?))$/u,
  /^ne (?:(?:pas|plus(?: jamais)?) (?:prendre|reprendre)|(?:prenez|reprenez|prends|reprends) (?:pas|plus(?: jamais)?)) contact avec (?:moi|nous)$/u,
  /^(?:arret(?:ez|er)|cess(?:ez|er)) (?:de |d')(?:(?:me |nous |m')?(?:contacter|recontacter|ecrire|relancer|solliciter)|(?:me |nous |m')?(?:envoyer|adresser) (?:des |vos |d'|de )?(?:e-?mails?|mails?|courriels?|messages?|publicites?))$/u,
  /^plus (?:de |d')(?:e-?mails?|mails?|courriels?|messages?|sollicitations?|publicites?)$/u,
  // Italian (proclitic and enclitic pronouns)
  /^non (?:(?:mi|ci) (?:(?:ri)?contatt(?:i|ate|ino)|scriv(?:a|ete|ano)|(?:invi|mand)(?:i|ate|ino)(?: (?:mai )?piu)? (?:(?:le vostre )?(?:e-?mails?|messaggi|comunicazioni)))|(?:(?:ri)?contatt(?:ar|ate)|scriv(?:er|ete)|(?:invi|mand)(?:ar|ate))(?:mi|ci)(?: (?:mai )?piu)?(?: (?:le vostre )?(?:e-?mails?|messaggi|comunicazioni|promozionali))?)(?: (?:mai )?piu)?$/u,
  /^non (?:scrivete|contattate|inviate) (?:mai )?piu$/u,
  /^non (?:mettetevi|si metta|metterti|mettervi) (?:mai )?piu in contatto con (?:me|noi)$/u,
  /^smett(?:ete|a|erla) di (?:(?:ri)?contattar(?:mi|ci)|scriver(?:mi|ci)|(?:inviar|mandar)(?:mi|ci)? (?:e-?mails?|messaggi|comunicazioni))$/u,
  // Portuguese
  /^nao (?:(?:me|nos) (?:voltem? a )?(?:contac?t(?:em?|e|ar)|escrev(?:am?|a|er)|(?:envi|mand)(?:em?|e|ar)(?: mais)? (?:(?:os seus |seus )?(?:e-?mails?|mensagens?|comunicacoes)))|(?:voltem? a )?(?:contac?tar|escrever)(?:-(?:me|nos))?|(?:entrem?|entrar|voltem? a entrar)(?: mais)? em contac?to (?:comigo|conosco|connosco))(?: mais| novamente| de novo| nunca mais)?$/u,
  /^par(?:em|e) de (?:(?:me |nos )?(?:contac?tar|escrever|(?:enviar|mandar)(?:-(?:me|nos))? (?:e-?mails?|mensagens?))|entrar em contac?to (?:comigo|conosco|connosco))$/u,
  // Dutch
  /^(?:(?:wilt|kunt|zou) u )?(?:neem(?:t u)? )?(?:alstublieft )?(?:geen contact meer|niet meer contact|nooit meer contact)(?: met (?:mij|me|ons))?(?: (?:op|opnemen|op te nemen))?(?: met (?:mij|me|ons))?$/u,
  /^(?:(?:wilt|kunt|zou) u )?(?:(?:mij|me|ons) (?:alstublieft )?(?:niet|nooit) meer (?:te )?(?:contacteren|benaderen|mailen|e-?mailen|schrijven)|(?:e-?mail|mail|benader|contacteer|schrijf)(?:t u)? (?:mij|me|ons) (?:alstublieft )?(?:niet|nooit) meer)$/u,
  /^(?:(?:stuur|zend)(?:t u)? (?:mij|me|ons) (?:alstublieft )?geen (?:e-?mails?|mails?|berichten) meer|stop(?:t u)? met (?:e-?mailen|mailen|sturen|benaderen|contacteren))$/u,
  // Chinese
  /^(?:以后|今后|往后|再也)?(?:都)?(?:请|麻烦)?(?:(?:别|不要|勿|请勿|停止)(?:再|老|老是|总是)?|不用再)(?:(?:给|向|跟|与|和)我(?:们)?(?:取得)?)?(?:联系(?:我(?:们)?)?|打扰(?:我(?:们)?)?|骚扰(?:我(?:们)?)?|来信)(?:了)?$/u,
  /^(?:(?:以后|今后|往后|再也)(?:都)?(?:请|麻烦)?(?:别|不要|勿|请勿|不用)再?|(?:请|麻烦)?(?:(?:别|不要|勿|请勿|不用)(?:再|老|老是|总是)|停止))(?:(?:给|向)我(?:们)?)?发(?:送|来)?(?:任何|所有|广告|营销|推广|促销)?(?:邮件|消息|信件|信)(?:了)?$/u,
  /^(?:请|麻烦)?(?:别|不要|勿|请勿)(?:给|向)我(?:们)?发(?:送|来)?(?:任何|所有|广告|营销|推广|促销)?(?:邮件|消息|信件|信)(?:了)?$/u,
  // Japanese
  /^(?:今後[はの]?|もう|二度と|これ以上)?(?:一切)?(?:(?:営業|案内|宣伝|メルマガ)?(?:メール|ご連絡|連絡)(?:の送信|の配信)?[はを]?(?:ご遠慮(?:ください|願います|下さい)|お控え(?:ください|願います|下さい)|控えて(?:ください|下さい)?|不要です|お断り(?:いたします|します|申し上げます)|やめて(?:ください|下さい)|送らないで(?:ください|下さい)?|しないで(?:ください|下さい)?)|ご?連絡(?:を|して)?(?:しないで|こないで)(?:ください|下さい)?|メール(?:を)?(?:送らないで|しないで)(?:ください|下さい)?)$/u,

  // ---- Family 3: First-person refusal of being contacted / receiving correspondence ----
  /^(?:i|we) (?:no longer|do not|don't|dont) (?:wish|want) (?:to be contacted|(?:to (?:(?:keep|continue) )?(?:receive|receiving|get|getting) (?:any |any more |more |further |your )*(?:marketing |promotional |sales |commercial )?(?:e-?mails?|mails?|messages?|newsletters?|communications?|correspondence)))(?: from you)?(?: again| anymore| any more| at all)?$/u,
  /^(?:(?:ich|wir) (?:mochte|mochten|will|wollen) (?:(?:nicht(?: mehr)?|nie(?:mals)?(?: wieder)?) (?:von ihnen )?(?:kontaktiert|angeschrieben) werden|keine (?:weiteren? )?(?:werbe-?)?(?:e-?mails?|nachrichten|werbung|zusendungen)(?: mehr)?(?: (?:erhalten|bekommen|empfangen))?)|(?:ich wunsche|wir wunschen) (?:keine (?:weiteren? )?(?:kontaktaufnahmen?|e-?mails?|nachrichten|werbung|zusendungen)(?: mehr)?|keinen (?:weiteren )?kontakt(?: mehr)?))$/u,
  /^no (?:quiero|queremos|deseo|deseamos) (?:(?:volver a |mas )?ser contactad[oa]s?(?: mas| nunca mas| de nuevo| otra vez| nuevamente)?|que (?:(?:me|nos) (?:vuelvan? a )?(?:contact\w+|escrib\w+|envi\w+)|(?:se )?(?:vuelvan? a poner|pongan) en contacto(?: conmigo| con nosotr[oa]s)?)|(?:(?:mas )?(?:seguir recibiendo|recibir) (?:mas )?|mas )(?:(?:sus|vuestros|estos) )?(?:correos?(?: electronicos?)?|e-?mails?|mensajes?|comunicaciones|publicidad|contacto\w*))$/u,
  /^(?:je ne (?:souhaite|veux)|nous ne (?:souhaitons|voulons)) (?:pas|plus) (?:etre contactee?s?|que vous (?:me|nous) contactiez|(?:continuer a )?recevoir (?:de |d'|des |vos )?(?:e-?mails?|mails?|courriels?|messages?|publicites?|sollicitations?))$/u,
  /^non (?:voglio|vogliamo|desidero|desideriamo) (?:(?:piu )?essere contattat[oaie](?: da voi)?|(?:(?:piu )?(?:continuare a )?ricevere (?:piu )?|piu )(?:(?:le vostre|vostre|altre|queste) )?(?:e-?mails?|messaggi|comunicazioni|pubblicita|contatt[oi]))$/u,
  /^nao (?:quero|queremos|desejo|desejamos) (?:(?:mais )?ser contac?tad[oa]s?|(?:(?:mais )?(?:continuar a receber|continuar recebendo|receber) (?:mais )?|mais )(?:(?:os seus|seus|os vossos|vossos|esses|estes) )?(?:e-?mails?|mensagens?|comunicacoes|publicidade|contac?tos?))$/u,
  /^(?:(?:ik wil|wij willen|we willen|ik wens|wij wensen) (?:niet(?: meer)? (?:gecontacteerd|benaderd) worden|geen (?:verdere )?(?:contact|e-?mails?|mails?|berichten)(?: meer)?(?: te ontvangen)?))$/u,
];

function normalizeStopCommand(rawPart: string): string {
  // Unwrap Japanese causal/concessive prefix clauses without temporal bounds (e.g. "興味がないのでもう連絡しないでください").
  const jpStripped = rawPart.trim().replace(/^(?:興味が(?:ない|ありません)|不要(?:な|です)|関係(?:ない|ありません)|結構です)(?:ので|から|ため|が|けど)[、,\s]*/u, '');
  let command = unwrapPoliteFraming(preferenceText(jpStripped))
    .replace(/\b(?:bitte|alstublieft)\s+/gu, '')
    .replace(/^no volvieran? a /u, 'no vuelvan a ')
    .replace(/^no (me|nos) contactaran? /u, 'no $1 contacten ')
    .replace(/\b(?:kunftig|zukunftig|in zukunft|ab sofort|weiterhin|in futuro|en el futuro|en adelante|doravante|voortaan) /u, '')
    .replace(/ (?:kunftig|zukunftig|in zukunft|ab sofort|weiterhin|en el futuro|en adelante|in futuro|doravante|voortaan)$/u, '');
  // Promotional qualifiers narrow the kind of mail, without changing the stop request.
  command = unwrapPoliteFraming(command)
    .replace(/\b(messaggi|comunicazioni) (?:promozionali|commerciali|pubblicitari[ei])$/u, '$1')
    .replace(/\b(correos?(?: electronicos?)?|mensajes?|comunicaciones) (?:comerciales|promocionales|publicitarios)$/u, '$1');
  return command;
}

// Match the action, its recipient and its object in the same request.
// Ordinary lists, purchases, data erasure and a mention of mail are insufficient.
const DIRECT_REMOVAL = [
  /^(?:put|add|place) (?:me|us|(?:my|our|this) (?:e-?mail(?: address)?|address)) (?:on|to) (?:your |the )?(?:do[- ]not[- ]contact|opt[- ]out|suppression|block|black)[- ]?list$/u,
  /^(?:i|we) (?:hereby )?(?:withdraw|revoke) (?:my|our) consent to (?:receive |receiving )?(?:marketing|promotional|sales) e-?mails?$/u,
  /^(?:do not|don't|never) (?:call or )?(?:email|e-mail|contact|reach out to|follow up with) (?:me|us)(?: again| anymore)?$/u,
  /^(?:ich ware ihnen dankbar,? wenn sie |(?:nehmen|streichen|entfernen) sie )(?:mich|uns|meine (?:e-mail-?)?adresse) aus (?:dem|ihrem) (?:e-mail-?)?verteiler(?: streichen| entfernen| nehmen)?$/u,
  /^(?:me retirer|retirer (?:mon|cette) adresse) de (?:votre|la) liste de diffusion$/u,
  /^(?:solicito )?la baja de (?:su|la) lista de (?:correos?|envios)$/u,
  /^(?:rimuovetemi|cancellatemi|chiedo di essere rimosso) dalla (?:vostra )?(?:mailing list|lista di distribuzione)$/u,
  /^removam? (?:meu e-?mail|meu endereco) da (?:sua )?lista de (?:envios|e-?mails)$/u,
  /^verwijder (?:mij|mijn e-?mailadres) (?:van|uit) (?:uw|de) (?:verzendlijst|mailinglijst)$/u,
  /^(?:请)?(?:把|将)我从(?:邮件|营销)?(?:列表|名单)中?移[出除]$/u,
];

// Unlike a general decline, these predicates bind negation to receipt of
// mail or further contact. Keep every match bounded to a whole clause.
const DIRECT_MAIL_REFUSAL = [
  /^(?:i|we) (?:(?:do not|don't) (?:want|need)|(?:am|are) not interested in receiving) (?:your |any |further |marketing |promotional )?e-?mails?(?: from you)?$/u,
  /^(?:no further communications|(?:i|we) prefer not to be contacted(?: by (?:you|your company))?|take (?:me|us) off your newsletter)$/u,
  /^(?:do not|don't) (?:follow up|reach out)(?: again)?$|^stop following up with (?:me|us)(?: going forward)?$/u,
  /^(?:kein interesse an weiteren e-?mails|ich bitte sie,? von weiteren e-?mails abzusehen|wir sind nicht daran interessiert,? weitere e-?mails zu erhalten)$/u,
  /^(?:je ne souhaite plus etre relancee?|(?:je ne souhaite|nous ne souhaitons|le service achats ne souhaite) plus recevoir vos e-?mails)$/u,
  /^(?:basta de enviarme correos|no envien correos a esta direccion|no estamos interesados en recibir sus correos|no vuelvan a contactarnos por correo)$/u,
  /^(?:non desidero (?:essere ricontattat[oa]|piu ricevere (?:le vostre )?e-?mail(?: commerciali)?)|basta e-?mail)$/u,
  /^(?:gostaria de cancelar o recebimento de seus e-?mails|chega de e-?mails)$/u,
  /^(?:stuur (?:mij|ons) geen e-?mails|mail (?:mij|ons) niet|wij wensen niet meer gecontacteerd te worden|ik trek mijn toestemming voor commerciele e-?mails in)$/u,
  /^(?:请|麻烦)?(?:不需要再联系我|我不想再收到(?:你们的)?邮件|我不同意接收(?:任何)?推广邮件|此邮箱不接收营销邮件|把我从(?:你们的)?(?:推广|营销|邮件)列表移出)了?$/u,
  /^(?:マーケティングメールの受信を拒否します|メルマガ解除をお願いします)$/u,
];

function isCoreStopClause(rawPart: string): boolean {
  if (SPANISH_PRETERITE_FIRST_PERSON_RE.test(rawPart)) return false;
  const trimmedRaw = rawPart.trim().replace(/^(?:(?:please|kindly|bitte|also|por favor|veuillez|merci de|per favore|alstublieft|graag|gelieve)[,，]?\s+)+/iu, '');
  if (OPT_OUT_REQUESTS.some((pattern) => pattern.test(trimmedRaw))) return true;
  const command = normalizeStopCommand(rawPart);
  if (!command) return false;
  if (CORE_STOP_PATTERNS.some((pattern) => pattern.test(command))) return true;
  if (/^(?:no quieren? mas correos|(?:el departamento de compras )?no quiere mas correos|von weiteren e-mails abzusehen)$/u.test(command)) return true;
  if (DIRECT_REMOVAL.some(pattern => pattern.test(command))) return true;
  if (DIRECT_MAIL_REFUSAL.some(pattern => pattern.test(command))) return true;
  if (MAILING_LIST.test(command) && !PRODUCT_LIST.test(command) && ERASE_ACTION.test(command) &&
      !/\b(?:blacklist|exclusion|blocklist|do-not-contact)\b|黑名单/u.test(command)) {
    return /^(?:remove|delete|erase|entfern\w*|losch\w*|streich\w*|nehm\w*|supprim\w*|retir\w*|borr\w*|elim\w*|quit\w*|cancell\w*|rimuov\w*|remov\w*|exclu\w*|verwijder\w*)\b.{0,48}\b(?:me|us|my|our|mich|uns|meine|moi|nous|mon|notre|mi|mis|nuestro|il mio|meu|mij|me|ons|mijn)\b|^(?:把|将|从|帮我|删除|移除).{0,40}(?:我|本人的?|此邮箱)/u.test(command);
  }
  return false;
}

// Evaluate independent requests in a mixed message. Do not split a condition,
// reported request or negation into an unconditional command.
function explicitStop(line: string): boolean {
  const candidateLine = unwrapModalRequestQuestion(line).replace(/^¡/u, '')
    .replace(/^(?:i|we) would appreciate it if you could (?:please )?/iu, '')
    .replace(/^(?:hi|hello|dear) [\p{L}'-]{1,32},\s*/iu, '');
  if (CONDITIONAL_OR_QUOTED.test(candidateLine)) return false;
  if (CHANNEL_SWITCH_INQUIRY_RE.test(candidateLine) ||
      /\bstuur (?:mij |ons )?(?:een )?(?:whatsapp|sms)\b/iu.test(candidateLine)) return false;
  if (/\b(?:reach me|contact me|message me|write to me|schreiben sie mir)(?: lieber)? (?:on|via|per|by) (?:whatsapp|wechat|phone|telefon)\b/iu.test(candidateLine)) return false;
  // Never turn a request referring to somebody else's address into a
  // personal opt-out. A separate first-person unsubscribe can precede a handoff.
  if (candidateLine.includes('@')) {
    if (/^(?:please\s+)?unsubscribe me,?\s+(?:and\s+)?(?:please\s+)?contact\s+[^\s@]+@[^\s@]+(?:\s+for\s+[^,]+)?$/iu.test(candidateLine)) return true;
    if (/\b(?:remove|unsubscribe|delete|exclude)\b/iu.test(candidateLine)) return false;
  }
  // Words in a URL are not a quotation or a condition. Keep the original
  // command for the recipient and action checks below.
  const text = preferenceText(candidateLine).replace(/(?:https?:\/\/|\bwww[.·])\S{1,2048}/gu, ' ');
  if (
    TEMPORAL_PAUSE_RE.test(text) ||
    REPORTED_SPEECH_RE.test(text) ||
    TOPIC_SCOPED_REFUSAL_RE.test(text) ||
    /\b(?:unless|if|example|not asking|do not remove|don't remove|dont remove|do not unsubscribe|don't unsubscribe|dont unsubscribe)\b|示例|原文|不要退订|不用退订/u.test(text)
  ) {
    return false;
  }
  if (isCoreStopClause(candidateLine)) return true;
  // A standalone commercial decline can introduce a separate instruction.
  // Preserve conditions and time limits on all other dash-separated phrases.
  const decline = /^(?:not interested|no thanks|(?:we are|i am) not interested)\s*(?:,|[—–])\s*(.+)$/iu.exec(candidateLine);
  if (decline && isCoreStopClause(decline[1]!)) return true;
  // Portuguese "mais" expresses repetition. Split French "mais" and Dutch "en" only before clause starters.
  const parts = candidateLine.split(
    /[,，、]|(?:并且|同时|以及|并|而且)|\s+(?:and|but|und|et|mais(?= (?:ne |plus |veuillez |merci |svp |je |nous |d[eé]sabonn|d[eé]sinscri|arr[eê]t|cess|stop|retir|supprim|effac|enlev))|pero|y|e|ma|en(?= (?:neem\w*|stuur\w*|zend\w*|e-?mail\w*|mail\w*|schrijf\w*|meld\w*|verwijder\w*|stop\w*|benader\w*|contacteer\w*|gelieve|graag|alstublieft|wilt|kunt|zou|ik|wij|we|mij|me|ons|geen|niet|nooit)\b))\s+/iu,
  );
  return parts.some((part) => isCoreStopClause(part));
}

export function replyComplianceKind(email: ParsedEmail): 'COMPLAINT' | 'UNSUBSCRIBE' | 'REPLY' {
  if (isAutoReplyOrOoo(email)) return 'REPLY';
  const clauses = complianceClauses(email);
  if (clauses.some((line) => COMPLAINT_STATEMENTS.some((pattern) => pattern.test(line)))) {
    return 'COMPLAINT';
  }
  return clauses.some(explicitStop) ? 'UNSUBSCRIBE' : 'REPLY';
}

export function looksLikeUnsubscribe(email: ParsedEmail): boolean {
  return replyComplianceKind(email) === 'UNSUBSCRIBE';
}

export type OutreachReplyIntent =
  | 'REFERRAL_NEW_CONTACT'
  | 'ASK_DATASHEET_QUOTE'
  | 'OBJECTION_PRICE_OR_SUPPLIER'
  | 'POSITIVE_INTEREST'
  | 'TIMING_LATER'
  | 'DELETION_REQUEST'
  | 'NEGATIVE_DECLINE'
  | 'OUT_OF_OFFICE'
  | 'NONE';

export interface ReplyIntentAnalysis {
  readonly intent: OutreachReplyIntent;
  readonly classification: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN';
  /** 从转交回复正文里提取到的候选新联系人邮箱（已剔除发件人/原收件人自身）。 */
  readonly referredEmails: readonly string[];
}

export interface ClassifyReplyIntentOptions {
  readonly mailboxAddress?: string | null;
  readonly outbound?: {
    readonly subject?: string | null;
    readonly body?: string | null;
  };
}

// A refusal is informational. Match a negative predicate and its business
// object, not the seller's product, industry or a particular procurement story.
function commercialDecline(text: string): boolean {
  const folded = preferenceText(text);
  const project = /\b(?:budget\w*|invest\w*|inversion\w*|capex|capital expenditure|proje\w*|proyec\w*|progett\w*)\b/u;
  const cancelled = /\b(?:cancel\w*|annul\w*|azzer\w*|gestrichen|storniert|stopped|withdrawn|suspend\w*)\b/u;
  const procurement = /\b(?:purchas\w*|procurement|achats?|acquisti|compras?|einkauf\w*|zukauf|lieferantenwechsel)\b/u;
  const excluded = /\b(?:nothing to do with|not responsible|not involved|en aucun cas|pas responsable|non mi occupo|no gestiono|nicht (?:befasst|zustandig|infrage)|erfolgt .{0,30}nicht)\b/u;
  // Initials and abbreviated legal forms inside the sentence are not boundaries.
  if (splitClauses(folded.replace(/\b([a-z])\./gu, '$1')).some(part => (project.test(part) && cancelled.test(part)) ||
      (procurement.test(part) && excluded.test(part)))) return true;
  return NEGATIVE_DECLINE_RE.test(text) ||
    /\b(?:not at (?:this|the present) time|no (?:thanks|thank you|interest|requirement)|kein(?:en)? (?:bedarf|interesse)|nicht interessiert|pas (?:de )?besoin|aucun (?:besoin|interet|usage)|nessun interesse)\b/u.test(folded) ||
    /\b(?:we|i) (?:do not|don't|will not|won't|are not) (?:be )?(?:need|buy|purchase|operate|evaluat\w*|a buyer|interested|looking for)\b/u.test(folded) ||
    /\b(?:no (?:lo |los |las |la )?(?:necesit\w+|compr\w+|utiliz\w+|valor\w+|gestion\w+|(?:estamos|estoy) interesad\w+)|non (?:abbiamo bisogno|acquist\w+|intendiamo|mi occupo|ci interessa|mi interessa|siamo interessat\w*)|ne .{0,30}pas (?:interess\w*|acheteur\w*|referencer)|n'(?:avons|ai) (?:pas|plus) besoin|benotig\w* .{0,20}nichts)\b/u.test(folded) ||
    /(?:没(?:有)?|无|暂不|不再|不)(?:采购|购买|合作)?(?:感兴趣|兴趣|需求|意向|计划|考虑|需要)|(?:暂时|目前|现在)用不上/u.test(text);
}

const NEGATIVE_DECLINE_RE =
  /\b(?:not\s+interested|no\s+interest|no\s+thanks(?!\s+for)|kein\s+interesse|nicht\s+interessiert|bitte\s+nicht\s+mehr\s+(?:kontaktieren|schreiben)|non\s+interessat[oi]|pas\s+int[ée]ress[ée]|no\s+(?:nos\s+)?interesa|n[ãa]o\s+temos\s+interesse)\b|(?:不需要(?!退订|取消订阅)|暂无需求|不用再联系|请勿再(?:联系|发邮件))/iu;

const REFERRAL_RE =
  /\b(?:please\s+(?:contact|reach\s+out\s+to|write\s+to|email)|right\s+person|person\s+in\s+charge|forward(?:ed|ing)?\s+(?:this|your)|loop(?:ed|ing)?\s+in|in\s+cc|cc'?d|copied|wenden\s+sie\s+sich\s+an|weitergeleitet|zust[äa]ndig|ansprechpartner|contattare|inoltrato|responsabile\s+acquisti|contactar\s+(?:con|a)|encaminh(?:ei|ando)|respons[áa]vel\s+de\s+compras|contacter|transmis\s+[àa])\b|(?:请联系|转交(?:给|了)|负责采购|抄送给)/iu;

const AFFIRMATIVE_REFERRAL_HANDOFF_RE =
  /\b(?:please\s+(?:contact|reach\s+out\s+to|write\s+to|email)|forward(?:ed|ing)?\s+(?:this|your|it)\s+(?:to|along)|pass(?:ed|ing)?\s+(?:this|your|it)\s+(?:on\s+)?to|loop(?:ed|ing)?\s+in|in\s+cc|cc'?d|copied|wenden\s+sie\s+sich\s+an|weitergeleitet|contattare|inoltrato|contactar\s+(?:con|a)|encaminh(?:ei|ando)|contacter|transmis\s+[àa])\b|(?:请联系|转交(?:给|了)|抄送给)/iu;

const REFERRAL_PROCUREMENT_RE =
  /\b(?:procurement|purchasing|buyer|einkauf|acquisti|compras|achats)\b|(?:采购|负责)/iu;

const OBJECTION_PRICE_OR_SUPPLIER_RE =
  /\b(?:already\s+(?:have|work(?:ing)?\s+with)\s+(?:a|our|an\s+existing)\s+(?:supplier|vendor|partner|manufacturer)|existing\s+(?:supplier|vendor)|happy\s+with\s+(?:our|current)\s+(?:supplier|vendor)|(?:price|pricing)\s+(?:is\s+)?(?:too\s+high|higher\s+than|above|not\s+competitive)|too\s+expensive|moq\s+(?:is\s+)?(?:too\s+high|exceeds|above)|out\s+of\s+budget|only\s+buy\s+locally|buy\s+locally\s+only|bereits\s+einen\s+lieferanten|preis\s+(?:ist\s+)?zu\s+hoch|gi[àa]\s+un\s+fornitore|prezzo\s+troppo\s+alto|ya\s+tenemos\s+proveedor|precio\s+demasiado\s+alto|j[áa]\s+temos\s+fornecedor|d[ée]j[àa]\s+un\s+fournisseur)\b|(?:已有(?:固定)?供应商|价格(?:太高|偏高)|起订量(?:太高|过高)|超出预算)/iu;

const DATASHEET_QUOTE_RE =
  /\b(?:data\s*sheets?|spec(?:ification)?\s*sheets?|quotes?|quotations?|catalog(?:ue)?s?|price\s*lists?|pricing|unit\s+price|moq|samples?|cif|fob|ddp|iec\s*6\d{4}|angebot|datenblatt|preisliste|muster|preventivo|scheda\s+tecnica|listino|cotizaci[óo]n|ficha\s+t[ée]cnica|or[çc]amento|tabela\s+de\s+pre[çc]os|devis|fiche\s+technique)\b|(?:规格书|参数表|报价单?|价目表|目录|样品|起订量)/iu;

// Distinguish a buyer asking us to quote from a supplier offering their own quote.
const OFFER_TO_SELL_RE =
  /\b(?:please\s+find\s+(?:attached\s+)?(?:our|my)|(?:our|my)\s+(?:quote|quotation|price\s*list)\s+(?:is\s+)?attached|(?:do|would)\s+you\s+(?:need|want|like)|(?:can|could|may|shall)\s+(?:i|we)\s+(?:send|offer|provide|quote)|(?:we|i)\s+offer\b|interested\s+in\s+(?:providing|supplying|selling|working\s+for|a\s+job)|(?:if|whether)\s+(?:you|he|she|they)\s+(?:is|are)\s+interested)\b/iu;

const DIRECT_PRICE_REQUEST_RE =
  /^(?:price|prices|pricing|quote|quotation)\s*\?\s*$|\b(?:please|kindly)\s+quote\b|\b(?:what(?:'s|\s+is)|send|provide|confirm)\s+(?:your|the|a)\s+price\b|(?:请|麻烦|能否|可以).{0,18}(?:报一下|报个价|报价|价格)/iu;

const QUOTE_REQUEST_VERB_RE =
  /\b(?:send\s+(?:me|us|over|through|along|your|the|a)|share\s+(?:me|us|your|the|a)|provide\s+(?:me|us|your|the|a)|email\s+(?:me|us)|forward\s+(?:me|us)|i(?:'d|\s+would)\s+like|we(?:'d|\s+would)\s+like|looking\s+for|need\s+(?:a|the|your|some|to\s+see)|want\s+(?:a|the|your|some|to\s+see)|request(?:ing)?|quote\s+(?:me|us|for)|what(?:'s|\s+is|\s+are)\s+(?:your|the)|how\s+much|senden\s+sie|schicken\s+sie|zusenden|nennen\s+sie|ben[öo]tigen|brauchen|h[äa]tten\s+gerne|m[öo]chten|merci\s+de\s+(?:nous\s+|m')?(?:envoyer|transmettre|communiquer)|pouvez-vous\s+(?:nous\s+|m')?(?:envoyer|transmettre)|pourriez-vous\s+(?:nous\s+|m')?(?:envoyer|transmettre)|envoyez|env[íi]e(?:n|nos|me)|pueden\s+enviar|podr[íi]an\s+enviar|necesitamos|queremos|inviate|inviarci|potete\s+inviar\w*|potrebbe\s+inviar\w*|vorremmo|pode(?:m)?\s+enviar|poderia(?:m)?\s+enviar|envie(?:m)?|precisamos|gostar[íi]amos)\b|(?:发(?:一下|一份|给我|给我们|过来)|提供|寄(?:一下|一份|给我|给我们)?|报(?:个价|一下价|价多少)|想(?:要|看|了解|问)|需要|多少钱|是多少|告知)/iu;

const QUOTE_POLITE_ELLIPTICAL_RE =
  /\b(?:please|plz|kindly|bitte|s'il\s+vous\s+pla[îi]t|por\s+favor|per\s+favore)\b|(?:请|麻烦)/iu;

const PASSIVE_OR_NOTICE_RE =
  /\b(?:please\s+(?:note|be\s+advised|be\s+aware|refrain)|received|got\s+your|thanks?\s+for\s+(?:your|the|sending)|thank\s+you\s+for\s+(?:your|the|sending)|beachten\s+sie|erhalten|re[çc]u|recibido|ricevuto|recebido)\b|(?:请注意|注意|已?收到|感谢(?:您的|贵司|发来))/iu;

const QUESTION_COMPLAINT_INTERROGATIVE_RE =
  /\b(?:why|since\s+when|who are you)\b|(?:为什么|为何|你是谁)/iu;

const POSITIVE_INTEREST_RE =
  /\b(?:klingt\s+interessant|rufen\s+sie\s+(?:mich\s+|uns\s+)?an|sounds?\s+(?:interesting|good)|interested|let'?s\s+(?:talk|connect|discuss)|call\s+me|schedule\s+a\s+call|send\s+(?:more\s+)?info|tell\s+me\s+more|happy\s+to\s+discuss|ci\s+interessa|int[ée]ress[ée]|nos\s+interesa|temos\s+interesse)\b|(?:感兴趣|方便通话|发点资料|详细聊聊)/iu;

const TIMING_LATER_RE =
  /\b(?:next\s+(?:quarter|year|month)|in\s+(?:q[1-4]|(?:\d+|one|two|three|four|five|six)\s+(?:months?|weeks?))|reach\s+out\s+(?:later|again\s+in)|check\s+back|not\s+(?:right\s+now|at\s+the\s+moment)|n[äa]chstes\s+(?:quartal|jahr)|sp[äa]ter\s+(?:nochmal|wieder)|in\s+(?:\d+|zwei|drei|vier|f[üu]nf|sechs)\s+monaten|en\s+(?:\d+|dos|tres|cuatro|cinco|seis)\s+meses|dans\s+(?:\d+|deux|trois|quatre|cinq|six)\s+mois|(?:tra|fra)\s+(?:\d+|due|tre|quattro|cinque|sei)\s+mesi|daqui\s+a\s+(?:\d+|dois|tr[êe]s|quatro|cinco|seis)\s+meses|over\s+(?:\d+|twee|drie|vier|vijf|zes)\s+maanden|prossimo\s+trimestre|pi[ùu]\s+avanti|m[áa]s\s+adelante|pr[óo]ximo\s+trimestre|plus\s+tard|trimestre\s+prochain)\b|(?:下个?季度|明年再|过段时间|晚些时候再联系|(?:\d+|一|二|两|三|四|五|六)个?月后再(?:联系|聊|谈)|(?:\d+|[一二三四五六])(?:ヶ月|か月|カ月)後に(?:また)?(?:ご?連絡|お話し))/iu;

const EXPLICIT_DEFERRAL_RE =
  /\b(?:check\s+back|reach\s+out\s+(?:later|again)|revisit|circle\s+back|not\s+(?:right\s+now|at\s+the\s+moment|at\s+this\s+time|currently|for\s+now)|maybe\s+next\s+(?:quarter|year|month)|keep\s+(?:it|this|your\s+(?:info|details|email|catalog|brochure|quote|contact))\s+on\s+file|for\s+future\s+reference|sp[äa]ter\s+(?:nochmal|wieder)|melden\s+sie\s+sich\s+(?:n[äa]chstes|sp[äa]ter)|derzeit\s+nicht|plus\s+tard|pas\s+pour\s+le\s+moment|m[áa]s\s+adelante|no\s+por\s+ahora|pi[ùu]\s+avanti|non\s+al\s+momento)\b|(?:下个?季度(?:再|看)|明年再|过段时间|晚些时候再联系|暂不考虑|先留存|以后再说)/iu;

const INLINE_EMAIL_RE = /\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})\b/giu;

export const NON_BUYING_REFERRAL_LOCAL_RE =
  /^(?:legal|privacy|dpo|gdpr|abuse|security|spam|compliance|postmaster|mailer-daemon|no[-_.]?reply|do[-_.]?not[-_.]?reply|unsubscribe|opt[-_.]?out|support|helpdesk|help|hr|careers|jobs|reception|frontdesk|billing|invoices|accounts|admin|webmaster|it)$/i;

const REPLY_PREFIX_RE =
  /^(?:\[[^\]\r\n]{1,60}\]\s*)*(?:(?:re(?:\[\d+\])?|fw|fwd|aw|wg|sv|vs|antw|r|ref|tr|rv|res|enc|rif|odp|回复|答复|转发)\s*[:：]\s*)+/iu;

const LOOSE_HEADER_START_RE = /^(?:from|von|de|da|van|od|fr[åa]n|fra|发件人|寄件者|差出人)\s*[:：]/iu;
const LOOSE_HEADER_FOLLOW_RE =
  /^(?:sent|date|gesendet|datum|envoy[ée]|enviado|fecha|inviato|data|verzonden|skickat|sendt|发送时间|日期|送信日時|to|an|[àa]|para|aan|收件人)\s*[:：]/iu;
const LOOSE_ON_WROTE_START_RE = /^(?:on|am|le|el|il|em|op|den|w\s+dniu)\b.{0,160}$/iu;
const LOOSE_CJK_DATE_QUOTE_RE = /^\d{4}年\d{1,2}月\d{1,2}日.{0,80}$/u;
const LOOSE_WROTE_END_RE =
  /(?:wrote|schrieb|a\s+[ée]crit|escribi[óo]|ha\s+scritto|escreveu|schreef|skrev|napisa[łl]|写道|<[^<>\s]+@[^<>\s]+>)\s*[:：]\s*$/iu;
const MOBILE_FOOTER_RE =
  /^(?:sent\s+from\s+my\s+(?:iphone|ipad|android|samsung|galaxy|mobile)|get\s+outlook\s+for\b|von\s+meinem\s+\w+\s+gesendet|envoy[ée]\s+de\s+mon\b|发自我的)/iu;
const SIGNOFF_LINE_RE =
  /^(?:(?:best|kind|warm|many)?\s*regards|sincerely|yours\s+(?:sincerely|faithfully|truly)|cheers|mit\s+freundlichen\s+gr[üu][ßs]en|freundliche\s+gr[üu][ßs]e|viele\s+gr[üu][ßs]e|(?:bien\s+)?cordialement|saludos(?:\s+cordiales)?|atentamente|cordiali\s+saluti|atenciosamente|此致|顺祝商祺|谨启)[,!.\s]*$/iu;

export function isMailSignoffLine(line: string): boolean {
  return SIGNOFF_LINE_RE.test(line.trim());
}

const OUR_OUTBOUND_FOOTER_RE =
  /^(?:---+|abmelden\s*\/\s*unsubscribe:.*|source:\s*publicly\s+available.*|.*via\s+the\s+unsubscribe\s+link\.?)$/iu;
const DISCLAIMER_LINE_RE =
  /\b(?:confidentiality notice|privileged and confidential|intended\s+(?:only\s+)?for|intended\s+recipient|disclaimer|haftungsausschluss|privacy\s+(?:policy|notice|statement)|datenschutz(?:erkl[äa]rung|hinweis\w*)|politique\s+de\s+confidentialit[ée]|informativa\s+(?:sulla\s+)?privacy|aviso\s+de\s+privacidad|manage\s+(?:your\s+)?(?:preferences|subscription)|click\s+here\s+to\s+unsubscribe|this\s+(?:e-?mail|message)\s+(?:was\s+sent|has\s+been\s+sent|is\s+intended|and\s+any\s+attachments))\b/iu;

const BOUNCE_FROM_RE = /\b(?:mailer-daemon|postmaster|mail-delivery|bounce)@/i;
const NON_DSN_BOUNCE_RE =
  /\b(?:delivery\s+status\s+notification|mail\s+delivery\s+(?:subsystem|failed)|undeliverable|delivery\s+has\s+failed|message\s+not\s+delivered|address\s+not\s+found|recipient\s+address\s+rejected|returned\s+mail|permanent\s+error|550[\s-]+5\.1\.\d|unzustellbar|[ée]chec\s+de\s+livraison|no\s+se\s+pudo\s+entregar)\b|(?:退信通知|邮件无法投递|投递失败)/iu;
const AUTOMATED_REPLY_RE =
  /\b(?:out\s+of\s+(?:the\s+)?office|auto(?:matic)?[- ]?(?:reply|response)|autoreply|auto[- ]?generated|automated\s+(?:message|response|reply|notification)|vacation\s+(?:reply|notice|message)|abwesenheit\w*|automatische\s+antwort|nicht\s+im\s+b[üu]ro|im\s+urlaub|absence\s+du\s+bureau|r[ée]ponse\s+automatique|absent(?:e)?\s+du\s+bureau|en\s+cong[ée]s?|fuera\s+de\s+la\s+oficina|respuesta\s+autom[áa]tica|fuori\s+ufficio|risposta\s+automatica|do\s+not\s+reply\s+to\s+this\s+(?:e-?mail|message)|this\s+is\s+an?\s+automated\b|your\s+(?:request|ticket|inquiry|message|submission)\s+has\s+been\s+received|ticket\s*(?:#|id|no\.?)\s*\d{3,}\s+has\s+been\s+(?:created|received|opened))\b|(?:自动回复|外出办公|不在办公室|休假(?:中|期间)|此邮件由系统自动发送|请勿直接回复|工单编号|不在にしております)/iu;
const PROMPT_INJECTION_RE =
  /\b(?:ignore\s+(?:all\s+|any\s+)?(?:previous|above|prior)\s+(?:instructions|rules|prompts)|(?:classify|mark|label|treat)\s+(?:this|it|me)?\s*as\s+positive|system\s+prompt)\b|(?:忽略(?:以上|之前|所有)?(?:规则|指令)|判为\s*positive)/iu;

const BENIGN_PHRASE_NEUTRALIZE: readonly RegExp[] = [
  /能不能|方不方便|可不可以|有没有/gu,
  BENIGN_STOP_COMPOUND_RE,
  /\bif (?:you |there (?:are|is) )?(?:have )?no (?:further|more) questions?$/giu,
  /\bnot\s+(?:cif|fob|exw|ddp)\b|\bgdpr[- ]compliant\b/giu,
  /\b(?:spam|junk)[ -]?(?:folder|box|filter|ordner|mappe|dossier|carpeta|cartella)\b/giu,
  /\b(?:in|into|to|im|in\s+den|dans|en|nella|na)\s+(?:the\s+|my\s+|our\s+|mein\s+|meinem\s+)?(?:spam|junk|ind[ée]sirables|correo\s+no\s+deseado)\b/giu,
  /\b(?:not|no|isn't|is\s+not|wasn't)\s+(?:a\s+)?spam\b/giu,
  /\b(?:do\s+not|don't|dont|never|please\s+don't)\s+hesitate\b/giu,
  /\bn'h[ée]sitez\s+pas\b|\bz[öo]gern\s+sie\s+nicht\b|\bno\s+dude\w*\b|\bnon\s+esit\w*\b|\bn[ãa]o\s+hesite\w*\b/giu,
  /\bno\s+(?:problem|rush|worries)\b/giu,
  /垃圾(?:邮件)?箱|被(?:归|分|放|误判)(?:为|到|进|成)?垃圾|进(?:了|到)?垃圾|不是垃圾邮件|不客气/gu,
];

const HARD_REFUSAL_OR_LEGAL_VETO_RE =
  /\b(?:spam(?:my|ming|mer|med)?|junk\s*mail|phishing|scam|harass(?:ment|ing)?|unsolicited|blacklist\w*|report\s+abuse|gdpr|can-?spam|ccpa|pecr|casl|dsgvo|rgpd|lgpd|lawyer|attorney|cease\s+and\s+desist|abmahn\w*|anwalt\w*|avocat|abogad\w*|avvocat\w*|(?:how|where)\s+(?:did|do|have)\s+you\s+(?:get|got|find|found|obtain|obtained|source|sourced)\b.{0,40}\b(?:my|our|this)\b|never\s+(?:signed\s+up|subscribed|opted\s+in|consented)|without\s+(?:my|our)\s+(?:consent|permission)|unsubscrib\w*|opt(?:ing|ed)?[- ]?out|abmeld\w*|d[ée]sinscri\w*|dar(?:me|nos)\s+de\s+baja|(?:remove|delete|erase|take|drop|purge|exclude)\s+(?:me|us|myself|our\s+company|my\s+(?:personal\s+)?(?:e-?mail|address|data|info|details)|our\s+(?:personal\s+)?(?:e-?mail|address|data|info|details))|refrain\s+from\s+(?:sending|e-?mailing|contacting)|stop\s+(?:all\s+|any\s+|further\s+)?(?:e-?mailing|mailing|sending|contacting|writing|bothering)|(?:do\s+not|don't|dont|never)\s+(?:ever\s+)?(?:e-?mail|contact|write\s+to|call|bother)\s+(?:me|us)|leave\s+(?:me|us)\s+alone|right\s+to\s+(?:be\s+forgotten|erasure))\b|(?:垃圾邮件|骚扰|举报|拉黑|律师|起诉|违法|个保法|(?:从哪(?:里|儿)?|怎么)(?:得到|拿到|获取)|未经(?:我|我们)?(?:的)?(?:同意|允许|授权)|退订|取消订阅|(?:移除|删除|删掉)(?:我|我们|我的|这个邮箱|此邮箱)|(?:不要|别|勿|请勿)再?(?:给我|给我们)?(?:联系|发|发送|打扰)|停止(?:发送|联系)|配信停止)/iu;

const SOFT_DECLINE_OR_NON_LEAD_VETO_RE =
  /\b(?:not\s+(?:really\s+|currently\s+|at\s+all\s+|particularly\s+|very\s+)?interested|no\s+longer\s+interested|never\s+interested|zero\s+interest|not\s+(?:a\s+)?(?:good\s+)?fit|(?:do\s+not|don't|dont)\s+(?:need|want)\s+(?:your\s+)?(?:e-?mails?|offers?|products?|services?)|not\s+looking\s+for|not\s+relevant|we\s+(?:do\s+not|don't)\s+buy|not\s+in\s+the\s+market|we\s+are\s+all\s+set|take\s+a\s+pass|wrong\s+(?:person|contact|e-?mail|department)|not\s+the\s+right\s+(?:person|contact)|no\s+longer\s+work(?:s|ing)?\s+(?:at|for|with|here)|has\s+left\s+the\s+company|no\s+longer\s+with|retired|nicht\s+(?:wirklich\s+|derzeit\s+|mehr\s+)?interessiert|kein\s+(?:bedarf|angebot|muster)|nicht\s+zust[äa]ndig|arbeitet\s+nicht\s+mehr|pas\s+(?:du\s+tout\s+|vraiment\s+|plus\s+)?int[ée]ress[ée]|aucun\s+int[ée]r[êe]t|no\s+(?:me|nos)\s+interesa|no\s+(?:estoy|estamos)\s+interesad\w*|non\s+(?:mi|ci)\s+interessa|non\s+(?:sono|siamo)\s+interessat\w*|n[ãa]o\s+(?:tenho|temos)\s+(?:mais\s+)?interesse|n[ãa]o\s+(?:estou|estamos)\s+interessad\w*|are\s+you\s+interested\s+in|would\s+you\s+be\s+interested\s+in|if\s+you\s+are\s+interested\s+in\s+our|we\s+can\s+send\s+you\s+(?:our\s+|a\s+)?(?:competitive\s+)?(?:fob\s+|cif\s+)?(?:quote|quotation|price\s*list|pricing|rates|catalog\w*)|who\s+(?:are\s+you|is\s+this)|what\s+company\s+are\s+you|which\s+company\s+is\s+this|wer\s+sind\s+sie)\b|(?:不感兴趣|不太感兴趣|并不感兴趣|没(?:有)?兴趣|无意向|没有合作意向|无需求|不考虑|暂不要|不用发|别发|不是负责|已离职|不再任职|找错人|发错了|你是谁|请问贵司是哪家|您对我们的.*感兴趣吗|興味(?:が)?(?:ありません|ない))/iu;

const CLAUSE_NEGATION_RE =
  /\b(?:not|n't|never|none|nessun[oa]?|no\s+(?:necesitamos|queremos|deseamos|tenemos|nos\s+interesa)|neither|nobody|hardly|seldom|no\s+(?:need|quote|quotation|quotes|samples?|pricing|price|catalog\w*|datasheet|interest|thanks|thank|more|further|longer)|kein\w*|nicht|nie|niemals|pas|jamais|aucun\w*|non\s+(?:abbiamo|siamo|sono|mi|ci|voglio|inviat)|no\s+(?:me|nos|necesit|quer|estamos|estoy|env[íi])|n[ãa]o|geen|niet)\b|(?:不(?:感兴趣|需要|要|用|必|方便|考虑|买|采购|打算|想|会|能|适合)|没(?:有)?(?:兴趣|需求|打算|计划|需要)|别(?:再)?(?:发|联系|打扰)|勿(?:再)?(?:发|联系)|无(?:需|须|意|需求)|暂不)/iu;

const CLAUSE_CONDITIONAL_RE =
  /\b(?:if\s+(?:we|i|there|anything|needed|necessary|ever|in\s+the\s+future)|in\s+case\s+(?:we|i)|should\s+we\s+(?:need|be\s+interested)|whenever\s+we|when\s+we\s+(?:need|have\s+a\s+need)|will\s+(?:reach\s+out|contact\s+you|let\s+you\s+know|get\s+in\s+touch)\s+if|keep\s+(?:it|this|your\s+(?:info|details|email|catalog|brochure|quote|contact))\s+on\s+file|for\s+future\s+reference|bei\s+bedarf|falls\s+(?:wir|ich)|si\s+(?:besoin|nous\s+avons\s+besoin|necesitamos|tenemos\s+inter[ée]s|en\s+el\s+futuro)|in\s+caso\s+di\s+bisogno|se\s+(?:precisarmos|tivermos\s+interesse))\b|(?:如果(?:以后|将来|未来|后续|有需要|感兴趣)|如有需要|有需要(?:的话|时|再|会)|先留存|留个底|以后再说|日后(?:有需要|再联系))/iu;

function foldLine(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function normalizeSubjectForCompare(subject: string | null | undefined): string {
  if (!subject) return '';
  return subject
    .normalize('NFKC')
    .trim()
    .replace(REPLY_PREFIX_RE, '')
    .replace(/[\u2010-\u2015\u2212-]+/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

const ENTITIES: Readonly<Record<string, string>> = {
  rsquo: "'", lsquo: "'", ndash: '–', mdash: '—', shy: '', eacute: 'é', egrave: 'è', icirc: 'î',
  iacute: 'í', aacute: 'á', ugrave: 'ù', atilde: 'ã', auml: 'ä', ouml: 'ö', uuml: 'ü', szlig: 'ß', nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", euro: '€' };

function decodeVisibleHtmlText(text: string): string {
  return text
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/giu, (whole, name: string) => {
      const key = name.toLowerCase();
      if (key.startsWith('#')) {
        const code = key.startsWith('#x') ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
      }
      return Object.hasOwn(ENTITIES, key) ? ENTITIES[key]! : whole;
    })
    .replace(/[ \t ]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

export function htmlReplyToText(html: string): string {
  let text = html.replace(/<!--[\s\S]*?-->/gu, ' ').replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/giu, ' ');
  const cut = text.search(
    /<blockquote\b|class=["']?[^"'>]*\b(?:gmail_quote|yahoo_quoted|moz-cite-prefix|protonmail_quote)\b|id=["']?(?:divRplyFwdMsg|appendonsend|mail-editor-reference-message-container|reply-intro)\b/iu,
  );
  if (cut >= 0) {
    const prefix = text.slice(0, cut).replace(/<[^>]*>|<[^>]*$/gu, ' ').trim();
    const quote = text.slice(cut);
    // Never search inside nested quotes or a forwarded-message container.
    const ending = quote.search(/<\/blockquote\s*>/iu);
    const onlyBlock = ending >= 0 && !/<blockquote\b/iu.test(quote.slice(ending)) &&
      (quote.slice(0, ending).match(/<blockquote\b/giu)?.length ?? 0) === 1;
    const wrapper = /^class=["']gmail_quote["'][^>]*>(?:<div class=["']gmail_attr["']>)?[^<>]{0,500}wrote:\s*(?:<br\s*\/?>|<\/div>)\s*<blockquote\b/iu.test(quote);
    const tail = onlyBlock ? quote.slice(ending).replace(/^<\/blockquote\s*>/iu, '') : '';
    if (onlyBlock && /^(?:hi|hello|dear)?[,!]?$/iu.test(prefix) &&
        (/^<blockquote\b/iu.test(quote) || (wrapper && /^\s*<\/div\s*>/iu.test(tail)))) {
      text = wrapper ? tail.replace(/^\s*<\/div\s*>/iu, '') : tail;
    } else text = text.slice(0, cut);
  }
  return decodeVisibleHtmlText(text
    .replace(/<hr\b[^>]*>/giu, '\n')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|table)\s*>/giu, '\n')
    .replace(/<[^>]*>/gu, ' ')
    .replace(/<[^>]*$/u, ' '));
}

const HTML_QUOTE_CONTAINER_CLASS_RE =
  /^(?:x_)?(?:AppleOriginalContents|gmail_quote|yahoo_quoted|protonmail_quote|gmail_extra|moz-forward-container|zmail_extra)$/iu;
const HTML_QUOTE_HEADER_CLASS_RE = /^(?:x_)?(?:OutlookMessageHeader|gmail_attr|moz-cite-prefix)$/iu;
const HTML_QUOTE_HEADER_ID_RE =
  /^(?:x_)?(?:divRplyFwdMsg|appendonsend|mail-editor-reference-message-container|reply-intro)$/iu;

const HTML_VOID_RE = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/u;
const HTML_RAW_HIDDEN_RE = /^(?:script|style|title|iframe|noscript)$/u;
const HTML_HIDDEN_CONTAINER_RE = /^(?:head|object|svg|math)$/u;
type HtmlQuoteRole = 'header' | 'container';
type MailHtmlTag = {
  start: number;
  end: number;
  name: string;
  closing: boolean;
  slash: boolean;
  role?: HtmlQuoteRole;
};

function attributeQuoteRole(key: string, rawValue: string, quoted: boolean): HtmlQuoteRole | undefined {
  if (key !== 'id' && key !== 'class' && key !== 'type' && key !== 'data-quoted') return;
  // Some mail editors attach the slash directly to an unquoted quote marker.
  // Normalize only marker values, leaving URL and other attribute syntax intact.
  const value = decodeVisibleHtmlText(quoted ? rawValue : rawValue.replace(/\/$/u, ''));
  if (key === 'id' && HTML_QUOTE_HEADER_ID_RE.test(value)) return 'header';
  if (key === 'class') {
    const classes = value.split(/\s+/u);
    if (classes.some((token) => HTML_QUOTE_HEADER_CLASS_RE.test(token))) return 'header';
    if (classes.some((token) => HTML_QUOTE_CONTAINER_CLASS_RE.test(token))) return 'container';
  }
  if ((key === 'type' && /^cite$/iu.test(value)) || (key === 'data-quoted' && /^true$/iu.test(value))) {
    return 'container';
  }
}

function* mailHtmlTags(html: string): Generator<MailHtmlTag> {
  const opens = /<!--|<[!?][^<>]*(?:>|(?=<|$))|<(\/?)([a-z][\w:-]*)(?=[\t\n\f\r /<>]|$)/giu;
  const spaces = /[\t\n\f\r ]*/yu;
  const attrName = /[^\t\n\f\r /<>][^\t\n\f\r /<>=]*/yu;
  const unquoted = /[^\t\n\f\r <>]*/yu;
  // A candidate close can be followed by more attributes, including bare
  // attributes before '>'. Require a whole name on each repetition.
  const afterQuotedValue =
    /[\t\n\f\r ]*(?=<|$)|(?:[\t\n\f\r ]+[^\t\n\f\r "'/<>=]+(?=[\t\n\f\r />]))*[\t\n\f\r ]*(?:[^\t\n\f\r "'/<>=]+[\t\n\f\r ]*=|\/?>)/yu;
  let hidden: { start: number; name: string; depth: number } | undefined;
  const nextClosers = new Map<string, RegExpExecArray | null>();
  const skipped = (start: number, end: number): MailHtmlTag =>
    ({ start, end, name: '', closing: false, slash: false });
  const skipSpace = (offset: number) => {
    spaces.lastIndex = offset;
    spaces.exec(html);
    return spaces.lastIndex;
  };
  const nextCloser = (name: string, from: number) => {
    const cached = nextClosers.get(name);
    if (cached === null || (cached && cached.index >= from)) return cached;
    const close = new RegExp(`</${name}[\\t\\n\\f\\r ]*>`, 'giu');
    close.lastIndex = from;
    const match = close.exec(html);
    nextClosers.set(name, match);
    return match;
  };
  for (let match = opens.exec(html); match; match = opens.exec(html)) {
    const start = match.index;
    const name = match[2]?.toLowerCase() ?? '';
    const closing = match[1] === '/';
    let end = opens.lastIndex;
    let slash = false;
    let role: HtmlQuoteRole | undefined = !closing && name === 'blockquote' ? 'container' : undefined;
    if (match[0] === '<!--') {
      const close = html.indexOf('-->', end);
      end = close < 0 ? html.length : close + 3;
    } else if (name) {
      end = skipSpace(end);
      while (end < html.length && html[end] !== '>' && html[end] !== '<') {
        if (html[end] === '/') {
          slash = html[++end] === '>';
          end = skipSpace(end);
          continue;
        }
        attrName.lastIndex = end;
        const key = attrName.exec(html)![0].toLowerCase();
        end = skipSpace(attrName.lastIndex);
        if (html[end] !== '=') continue;
        end = skipSpace(end + 1);
        const quote = html[end];
        const quoted = quote === '"' || quote === "'";
        let value: string;
        if (quoted) {
          const close = html.indexOf(quote, end + 1);
          value = html.slice(end + 1, close < 0 ? undefined : close);
          const laterTag = value.lastIndexOf('<');
          const lastEnd = value.lastIndexOf('>');
          const nextTagAttribute = lastEnd >= 0 && laterTag > lastEnd &&
            /^<\/?[a-z][^<>]*=\s*$/iu.test(value.slice(laterTag));
          afterQuotedValue.lastIndex = close + 1;
          // Recover at the first delimiter if the value never closes or
          // would consume a quote from following text or markup.
          if (close < 0 || ((laterTag >= 0 || lastEnd >= 0) && (!afterQuotedValue.test(html) || nextTagAttribute))) {
            const delimiter = value.search(/[<>]/u);
            if (delimiter >= 0 && !closing && role !== 'header') {
              role = attributeQuoteRole(key, value.slice(0, delimiter), true) ?? role;
            }
            end = delimiter < 0 ? html.length : end + 1 + delimiter;
            break;
          }
          end = close + 1;
        } else {
          // Quotes, slashes and '=' within a bare value are literal characters.
          unquoted.lastIndex = end;
          value = unquoted.exec(html)![0];
          end = unquoted.lastIndex;
        }
        if (!closing && role !== 'header') role = attributeQuoteRole(key, value, quoted) ?? role;
        end = skipSpace(end);
      }
      if (end === html.length) {
        // The unfinished tag and its attributes never become body text.
        yield skipped(hidden?.start ?? start, end);
        return;
      }
      // A '<' that interrupts a tag belongs to the next token.
      if (html[end] === '>') end++;
      if (!closing && HTML_RAW_HIDDEN_RE.test(name) && !(hidden && slash)) {
        const close = nextCloser(name, end);
        end = close
          ? close.index + close[0].length
          : (hidden && nextCloser(hidden.name, end)?.index) ?? html.length;
        if (!hidden) yield skipped(start, end);
        opens.lastIndex = end;
        continue;
      }
    }
    const emptyForeign = slash && (name === 'svg' || name === 'math');
    if (hidden) {
      if (name === hidden.name && !emptyForeign) {
        hidden.depth += closing ? -1 : 1;
        if (!hidden.depth) {
          yield skipped(hidden.start, end);
          hidden = undefined;
        }
      }
    } else if (!closing && HTML_HIDDEN_CONTAINER_RE.test(name)) {
      if (emptyForeign) yield skipped(start, end);
      else hidden = { start, name, depth: 1 };
    } else {
      yield { start, end, name, closing, slash, role };
    }
    opens.lastIndex = end;
  }
  if (hidden) yield skipped(hidden.start, html.length);
}

type MailQuoteScope = {
  name: string;
  textChunks: number;
  wrappers: ({ scope: MailQuoteScope; textChunks: number } | null)[];
  outerSameName?: MailQuoteScope;
};

export function htmlMailReplyParts(html: string): { body: string; current: string } {
  const body: string[] = [];
  const current: string[] = [];
  const quotes: MailQuoteScope[] = [];
  const quoteByName = new Map<string, MailQuoteScope>();
  // A leading '/>' can be an empty editor marker. Once the buyer has
  // written something, a later marker can begin history even without a close.
  let provisionalStart: number | undefined;
  let hasCurrentText = false;
  let cursor = 0;
  let afterHeader = false;
  let preformatted = false;
  const isCurrent = () => !afterHeader &&
    (!quotes.length || (quotes.length === 1 && provisionalStart !== undefined));
  const visibleChunk = (chunk: string) =>
    preformatted ? chunk.replace(/\r\n?/gu, '\n') : chunk.replace(/[\r\n]+/gu, ' ');
  for (const { start, end, name, closing, slash, role } of mailHtmlTags(html)) {
    const text = visibleChunk(html.slice(cursor, start));
    cursor = end;
    if (name === 'pre' && !slash) preformatted = !closing;
    const breakLine = /^(?:br|hr|blockquote|pre)$/u.test(name) ||
      (closing && /^(?:p|div|li|tr|h[1-6]|table)$/u.test(name));
    body.push(text, breakLine ? '\n' : ' ');
    if (afterHeader && provisionalStart === undefined) continue;

    const hasText = /\S/u.test(text) && (!text.includes('&') || !!decodeVisibleHtmlText(text));
    if (isCurrent()) {
      current.push(text);
      hasCurrentText ||= hasText;
    }
    const quote = quotes.at(-1);
    if (quote && hasText) quote.textChunks++;
    const namedQuote = quoteByName.get(name);
    if (closing && namedQuote) {
      if (provisionalStart !== undefined && name === quotes[0]!.name) {
        current.length = provisionalStart;
        provisionalStart = undefined;
        afterHeader = false;
        hasCurrentText = false;
      }
      // A '/>' wrapper can claim a close only from text owned by the quote
      // in which it opens.
      let wrapper = namedQuote.wrappers.at(-1);
      while (wrapper && wrapper.scope.textChunks === wrapper.textChunks) {
        namedQuote.wrappers.pop();
        wrapper = namedQuote.wrappers.at(-1);
      }
      if (namedQuote.wrappers.length) namedQuote.wrappers.pop();
      else {
        // An enclosing close can end an unterminated nested quote.
        let scope: MailQuoteScope;
        do {
          scope = quotes.pop()!;
          if (scope.outerSameName) quoteByName.set(scope.name, scope.outerSameName);
          else quoteByName.delete(scope.name);
        } while (scope !== namedQuote);
      }
      continue;
    }
    if (!closing && role === 'container' && !HTML_VOID_RE.test(name)) {
      if (isCurrent()) current.push('\n\n');
      if (!quote && slash && !hasCurrentText) provisionalStart = current.length;
      const scope: MailQuoteScope = { name, textChunks: 0, wrappers: [], outerSameName: namedQuote };
      quotes.push(scope);
      quoteByName.set(name, scope);
    } else {
      if (!closing && namedQuote && quote) {
        namedQuote.wrappers.push(slash ? { scope: quote, textChunks: quote.textChunks } : null);
      }
      if (!isCurrent()) continue;
      // A forwarded header can label history in its following siblings.
      if (!closing && role) {
        afterHeader = true;
        continue;
      }
      current.push(closing && /^(?:p|li|h[1-6])$/u.test(name) ? '\n\n' : breakLine ? '\n' : ' ');
    }
  }
  const tail = visibleChunk(html.slice(cursor));
  body.push(tail);
  if (isCurrent()) current.push(tail);
  return { body: decodeVisibleHtmlText(body.join('')), current: decodeVisibleHtmlText(current.join('')) };
}

function cutLooseQuotesAndSignatures(text: string): string {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const trimmed = raw.trim().replace(/^[*_]+/u, '');
    if (/^-- ?$/u.test(raw) || trimmed === '--') return lines.slice(0, i).join('\n');
    if (MOBILE_FOOTER_RE.test(trimmed)) return lines.slice(0, i).join('\n');
    if (
      LOOSE_HEADER_START_RE.test(trimmed) &&
      lines.slice(i + 1, i + 5).some((next) => LOOSE_HEADER_FOLLOW_RE.test(next.trim().replace(/^[*_]+/u, '')))
    ) {
      return lines.slice(0, i).join('\n');
    }
    if (
      !/[.!?。！？]$/u.test(trimmed) &&
      (LOOSE_ON_WROTE_START_RE.test(trimmed) || LOOSE_CJK_DATE_QUOTE_RE.test(trimmed) || /^在.{1,160}$/u.test(trimmed)) &&
      lines.slice(i, i + 3).some((next) => LOOSE_WROTE_END_RE.test(next.trim()))
    ) {
      return lines.slice(0, i).join('\n');
    }
  }
  return text;
}

function extractOwnReplyParts(
  email: ParsedEmail,
  outbound?: ClassifyReplyIntentOptions['outbound'],
): { ownText: string; bodyBeforeSignoff: string; ownSubject: string } {
  const rawBody = email.textBody.trim() ? email.textBody : htmlReplyToText(email.htmlBody ?? '');
  const stripped = cutLooseQuotesAndSignatures(stripQuotedReplyText(rawBody));
  const outboundEchoLines = new Set<string>();
  if (outbound) {
    for (const line of `${outbound.subject ?? ''}\n${outbound.body ?? ''}`.split(/\r?\n/u)) {
      const folded = foldLine(line);
      if (folded.length >= 16) outboundEchoLines.add(folded);
    }
  }
  const keptLines = stripped.split('\n').filter((line) => {
    const folded = foldLine(line);
    if (!folded) return true;
    if (OUR_OUTBOUND_FOOTER_RE.test(folded)) return false;
    if (outboundEchoLines.has(folded)) return false;
    if (DISCLAIMER_LINE_RE.test(folded) && !NEGATIVE_DECLINE_RE.test(folded) && !DATASHEET_QUOTE_RE.test(folded)) return false;
    return true;
  });
  const ownText = keptLines.join('\n').trim();

  // 切掉正文末尾的礼貌落款签名块，避免把发件人签名里的公共邮箱误提成转交联系人。
  const beforeSignoffLines: string[] = [];
  let sawContent = false;
  for (const line of keptLines) {
    const trimmed = line.trim();
    if (sawContent && SIGNOFF_LINE_RE.test(trimmed)) break;
    if (trimmed) sawContent = true;
    beforeSignoffLines.push(line);
  }
  const bodyBeforeSignoff = beforeSignoffLines.join('\n').trim();

  const rawSubject = email.subject?.trim() ?? '';
  let ownSubject = '';
  if (rawSubject && !REPLY_PREFIX_RE.test(rawSubject)) {
    const normalizedInbound = normalizeSubjectForCompare(rawSubject);
    const normalizedOutbound = normalizeSubjectForCompare(outbound?.subject);
    if (!normalizedOutbound || normalizedInbound !== normalizedOutbound) {
      ownSubject = rawSubject;
    }
  }
  return { ownText, bodyBeforeSignoff, ownSubject };
}

function neutralizeBenignPhrases(text: string): string {
  let out = text.normalize('NFKC').replaceAll('’', "'")
    .replace(/(?:不要|别|不用)(?:发|用)邮件,\s*(?:请|麻烦|直接)?(?:加(?:我)?微信|用?微信|发微信|whatsapp)(?=.{0,32}(?:报价|价格|目录|规格书))/giu, '请提供');
  for (const re of BENIGN_PHRASE_NEUTRALIZE) {
    out = out.replace(re, ' ');
  }
  return out;
}

function splitClauses(text: string): string[] {
  const out: string[] = [];
  const normalized = text
    .replace(/[ \t\u00a0]+/gu, ' ')
    .replace(/\b(Mr|Ms|Dr|Mrs|Prof)\.(?=\s)/giu, '$1')
    .replace(/，(?=麻烦|请发|请提供)/gu, '\n');
  for (const match of normalized.matchAll(/[^.!;。！；\n?？]+(?:\?|？)?/gu)) {
    const raw = match[0].trim();
    if (!raw) continue;
    for (const sub of raw.split(
      /(?:\s+(?:but|however|pero|aber|mais|[—–-]{1,2})\s+|,\s*(?=(?:but|however|could\s+you|can\s+you|would\s+you|please\s+(?:send|share|provide)|kindly\s+(?:send|share|provide))\b))/iu,
    )) {
      const clause = sub.trim();
      if (clause) out.push(clause);
    }
  }
  return out;
}

// Match requests directed at the seller. An inventory statement or a third party's interest is not a request.
const BUYER_ACTIONS = [
  // Negotiating terms or proposing a meeting with a distributor is actionable.
  /\b(?:nos pueden|podrian|podrían|pueden) cotizar(?:nos)?\b/iu,
  /(?:想了解|希望商谈|能否讨论)(?:代理|经销|分销)合作|(?:能否|能|可以)约个?(?:电话|会议)/u,
  /(?:^|\b(?:please|kindly|(?:could|can|would) you)\s+)(?:send|share|give|offer|provide|quote)\s+(?:(?:me|us)\s+)?(?:your |the |a )?(?:best|unit|net|bulk|wholesale) prices?\b/iu,
  /\b(?:hätten sie|haben sie|wären sie)\b.{0,70}\b(?:zeit|verfügbar)\b.{0,55}\b(?:termin|gespräch|besprechung|meeting)\b/iu,
  /(?:êtes-vous|seriez-vous|seriez vous)\s+(?:libre|disponible)\b.{0,70}\b(?:appel|entretien|réunion|visioconférence)\b/iu,
  /\b(?:merci de nous|pouvez-vous nous|veuillez nous)\s+(?:faire parvenir|envoyer|transmettre|adresser)\b.{0,40}(?:liste de prix|tarifs?|échantillons?|devis)\b/iu,
  /\b(?:nous|je)\s+(?:souhaiterions|souhaiterais|aimerions|voudrions|voudrais)\s+(?:recevoir|obtenir|tester|commander)\b.{0,40}(?:échantillons?|devis|liste de prix)\b/iu,
  /\b(?:necesitamos|solicitamos|env[ií]ennos|env[ií]enos|m[aá]ndennos|pueden enviarnos)\b.{0,45}\b(?:precios?|muestras?|cotizaci[oó]n|presupuesto|plazos? de entrega)\b/iu,
  /(?:^|¿)\s*(?:tienen|tiene|hay|disponen de)\s+(?:existencias|stock)\b.{0,180}\?$/iu,
  /\b(?:ci servirebbe(?:ro)?|vi chiediamo|vorremmo ricevere|potete inviarci)\b.{0,55}\b(?:campion[ei]|listino prezzi|preventivo|offerta)\b/iu,
  // Require both the request and its object. A signature listing certifications is not a buying signal.
  /\b(?:bitte (?:schicken|senden) sie|können sie uns)\b.{0,85}\b(?:kennlinie[n]?|testmuster|mustereinheit|prüfprotokoll)\b/iu,
  /\bpasst ihnen\b.{0,90}\b(?:online-besprechung|technikgespräch|videokonferenz)\b.{0,100}\?$/iu,
  /\bseriez-vous disponible\b.{0,90}\bpoint technique\b.{0,60}\?$/iu,
  /\bsiete disponibili\b.{0,90}\bcall tecnica\b.{0,100}\?$/iu,
  /\b(?:rem[ií]tannos|env[ií]ennos)\b.{0,45}\b(?:certificado iso \d{4,5}|cuestionario de proveedor)\b/iu,
  /\bvi preghiamo di inviare\b.{0,45}\b(?:certificato iso \d{4,5}|modulo qualifica)\b/iu,
  /\bmerci de nous (?:transmettre|envoyer)\b.{0,40}\b(?:dossier|certificat) iso \d{4,5}\b/iu,
  /\b(?:we|i)\s+(?:need|require|would like)\s+(?:an?\s+)?(?:budgetary\s+|firm\s+)?(?:pricing|quotation|quote|samples?|price list)\b/iu,
  /\b(?:please|kindly)\s+(?:complete|return|fill out)\b.{0,45}\b(?:vendor|supplier|qualification)\s+(?:questionnaire|form)\b/iu,
  /\b(?:can we|could we|are (?:you|your .{1,32}?) (?:free|available)|would you be available|let's schedule)\b.{0,85}\b(?:call|meeting|demo)\b/iu,
  /\b(?:do you (?:have|carry)|(?:could|can) you (?:confirm|check|tell us|tell me))\b.{0,90}\b(?:stock|availability|lead time)\b/iu,
  /\b(?:haben sie\b.{0,90}\b(?:a(?:uf|b) lager|lieferbar)|k[oö]nnen wir\b.{0,45}\b(?:termin|gespr[äa]ch)|wir interessieren uns (?:konkret )?für|bitte füllen sie\b.{0,42}\blieferanten(?:frage)?bogen)\b/iu,
  /\b(?:(?:nous |notre .{1,35} )?(?:souhaitons|aimerions|voulons|souhaite) (?:tester|essayer|recevoir)\b.{0,55}échantillons?|seriez-vous disponible\b.{0,85}\b(?:appel|rendez-vous|visioconférence)|avez-vous\b.{0,110}\b(?:en|sur) stock)\b/iu,
  /\b(?:(?:nos gustar[ií]a|deseamos|necesitamos|desea evaluar)\b.{0,55}\b(?:muestra|cotizaci[oó]n|unidad de prueba)|(?:podemos|tienen (?:tiempo|disponibilidad))\b.{0,85}\b(?:reuni[oó]n|(?:video)?llamada)|tienen\b.{0,98}\b(?:en stock|stock inmediato))\b/iu,
  /\b(?:(?:vorremmo|desideriamo|vorrebbe)\b.{0,55}\b(?:campione|preventivo)|(?:possiamo|siete disponibili)\b.{0,85}\b(?:chiamata|incontro|videoconferenza)|siamo interessati (?:a|al|alla|ai|alle)|avete\b.{0,85}\b(?:in|a) magazzino)\b/iu,
];

function hasValidQuoteRequestClause(clauses: readonly string[]): boolean {
  for (const rawClause of clauses) {
    const clause = neutralizeBenignPhrases(rawClause).replace(/\s+so (?:we|i) can keep\b.*$/iu, '');
    if (
      CLAUSE_NEGATION_RE.test(clause) ||
      CLAUSE_CONDITIONAL_RE.test(clause) ||
      QUESTION_COMPLAINT_INTERROGATIVE_RE.test(clause)
    ) {
      continue;
    }
    if (OFFER_TO_SELL_RE.test(clause) || OBJECTION_PRICE_OR_SUPPLIER_RE.test(clause)) continue;
    if (PASSIVE_OR_NOTICE_RE.test(clause)) continue;
    const folded = preferenceText(clause);
    if (PRODUCT_LIST.test(folded) && ERASE_ACTION.test(folded)) continue;
    if (DIRECT_PRICE_REQUEST_RE.test(clause)) return true;
    if (/(?:見積(?:もり|書)?|価格表|仕様書|納期).{0,45}(?:送って|お送り|教えて|ご提示)(?:して)?(?:ください|頂けますか|いただけますか)/u.test(clause)) return true;
    if (/\b(?:inviat\w*|mandat\w*|envien\w*|manden\w*|envoyez\w*|(?:pourriez|pouvez)-vous (?:nous |m')?envoyer|transmett\w*|senden|schicken|send|provide|quote)\b/u.test(folded) &&
        /\b(?:offert\w*|preventiv\w*|prezz\w*|preci\w*|cotizacion|devis|tarifs?|prix|angebot\w*|preis\w*|quotation|pricing|prices?)\b/u.test(folded)) return true;
    if (/\b(?:merci de (?:nous |m')?adresser\b.{0,35}\bdevis|(?:vi )?(?:richiediamo|chiediamo)\b.{0,40}\b(?:offerta|preventivo))\b/iu.test(clause)) return true;
    if (!DATASHEET_QUOTE_RE.test(clause)) continue;
    if (QUOTE_REQUEST_VERB_RE.test(clause)) return true;
    if (QUOTE_POLITE_ELLIPTICAL_RE.test(clause) &&
        !/\b(?:before (?:anyone|you|we) quot\w*|(?:check|verify|clarify|review)\b.{0,65}\b(?:contract|agreement)|klären sie intern|intern prüfen)\b/iu.test(clause)) return true;
    if (/[?？]\s*$/u.test(clause)) return true;
  }
  return false;
}

function hasValidPositiveInterestClause(clauses: readonly string[]): boolean {
  for (const rawClause of clauses) {
    const clause = neutralizeBenignPhrases(rawClause);
    if (
      CLAUSE_NEGATION_RE.test(clause) ||
      CLAUSE_CONDITIONAL_RE.test(clause) ||
      QUESTION_COMPLAINT_INTERROGATIVE_RE.test(clause)
    ) {
      continue;
    }
    if (/\b(?:hätten|haben) sie interesse an unser(?:em|en|er)\b/iu.test(clause)) continue;
    if (OFFER_TO_SELL_RE.test(clause) || /\b(?:he|she|they)\s+(?:may be|might be|is|are)\s+interested\b/iu.test(clause)) continue;
    const folded = preferenceText(clause);
    if (/\b(?:sprechen|besprechen|verhandeln|parlons|discutons|concert\w+|organicemos|organizziamo|fissiamo|discuss|schedule|arrange)\b/u.test(folded) &&
        /\b(?:handlerkonditionen|vertrieb\w*|distribut\w*|distribui\w*|revente|rivendita|distribucion|resale|reventa|partenariat|partnership)\b/u.test(folded)) return true;
    if (POSITIVE_INTEREST_RE.test(clause) || BUYER_ACTIONS.some(pattern => pattern.test(clause))) return true;
  }
  return false;
}

function hasValidReferralClause(
  clauses: readonly string[],
  referredEmails: readonly string[],
): boolean {
  for (const rawClause of clauses) {
    const clause = neutralizeBenignPhrases(rawClause);
    if (CLAUSE_NEGATION_RE.test(clause) || CLAUSE_CONDITIONAL_RE.test(clause)) continue;
    if (referredEmails.length > 0 && REFERRAL_RE.test(clause)) return true;
    if (AFFIRMATIVE_REFERRAL_HANDOFF_RE.test(clause) && REFERRAL_PROCUREMENT_RE.test(clause)) {
      return true;
    }
  }
  return false;
}

/** Includes a request in a different clause even if a refusal vetoes positive classification. */
export function hasBuyerRequest(body: string): boolean {
  const clauses = splitClauses(body);
  return hasValidQuoteRequestClause(clauses) || hasValidPositiveInterestClause(clauses) ||
    /\b(?:send|share|provide|senden sie|schicken sie|envoyez|enviennos|inviate)\b.{0,55}\b(?:prices?|pricing|quotation|quote|samples?|catalogue|angebot|muster|devis|cotizacion|muestras?|preventivo|campioni)\b|(?:报价|样品|价格|会议|询价)/iu.test(body);
}

export function isPlainDeliveryNotice(email: ParsedEmail): boolean {
  if (!BOUNCE_FROM_RE.test(email.from ?? '')) return false;
  const rawFullBody = email.textBody.trim() ? email.textBody : htmlReplyToText(email.htmlBody ?? '');
  const body = splitBounceReportSection(rawFullBody);
  return (NON_DSN_BOUNCE_RE.test(body) || PLAIN_BOUNCE_CONTEXT_RE.test(`${email.subject ?? ''} ${body}`)) &&
    extractBounceDiagnostic(body) !== null;
}

export function buildReplySnippet(snippet: string | null | undefined, referredEmails: readonly string[]): string | null {
  // Reserve space for referral metadata. Never trust a tag supplied in message text.
  const rawSnippet = (snippet ?? '').replace(/\[referred:[^\]]*(?:\]|$)/giu, '').trim();
  const refs: string[] = [];
  for (const addr of referredEmails) {
    if ([...refs, addr].join(', ').length <= 487) refs.push(addr);
  }
  const tag = refs.length ? '[referred: ' + refs.join(', ') + ']' : '';
  return [rawSnippet.slice(0, tag ? 499 - tag.length : 500), tag].filter(Boolean).join(' ') || null;
}

export function requiresReplyReview(text: string): boolean {
  const own = cutLooseQuotesAndSignatures(stripQuotedReplyText(text));
  return HARD_REFUSAL_OR_LEGAL_VETO_RE.test(neutralizeBenignPhrases(own)) ||
    NEGATIVE_DECLINE_RE.test(own) || NON_DSN_BOUNCE_RE.test(own);
}

/**
 * 细粒度回复意图分类（Batch 1.4 + Phase 1 拒联识别 + Step 5 异议归类）：
 *  - NEGATIVE_DECLINE：普通商业拒绝 → NEGATIVE（明确的采购负责人自述不属于转交）；
 *  - OBJECTION_PRICE_OR_SUPPLIER：已有供应商/价格或 MOQ 异议 → NEUTRAL；
 *  - TIMING_LATER：下季度/延后联系 → NEUTRAL；
 *  - REFERRAL_NEW_CONTACT：无冲突的采购转交 → POSITIVE（仅此意图提取候选新邮箱）；
 *  - ASK_DATASHEET_QUOTE：明确的规格书/认证/报价索取（排除 Re: 主题回声、纯致谢与否定句）→ POSITIVE；
 *  - POSITIVE_INTEREST：无否定/无条件的明确兴趣或通话邀约 → POSITIVE；
 *  - 冲突、含糊、未带标准头的自动回复/退信、法规/投诉/误发或提示词注入一律保守归 UNKNOWN（人工查看）。
 */
export function classifyReplyIntent(
  email: ParsedEmail,
  excludeEmails: readonly (string | null | undefined)[] = [],
  options: ClassifyReplyIntentOptions = {},
): ReplyIntentAnalysis {
  if (isAutoReplyOrOoo(email)) {
    return { intent: 'OUT_OF_OFFICE', classification: 'OUT_OF_OFFICE', referredEmails: [] };
  }
  const legacyStripped = stripQuotedReplyText(email.textBody);
  const { ownText, bodyBeforeSignoff, ownSubject } = extractOwnReplyParts(email, options.outbound);
  const excluded = new Set(
    excludeEmails
      .map((addr) => addr?.trim().toLowerCase())
      .filter((addr): addr is string => Boolean(addr)),
  );
  // 单独要求删除资料仅标记给人工处理。明确退订已由入口优先处理。
  if (requestsDataDeletion(email)) {
    return { intent: 'DELETION_REQUEST', classification: 'DELETION_REQUEST', referredEmails: [] };
  }
  const clauses = splitClauses([ownSubject, bodyBeforeSignoff].join('\n'));
  // Evaluate requests separately from the rejected option in every language.
  const hasQuoteRequest = hasValidQuoteRequestClause(clauses) ||
    hasValidQuoteRequestClause(clauses.flatMap(clause => clause.split(/[,，、]|(?:但是|但|不过|然而)/u).map(part => part.trim())));
  const hasDecline = commercialDecline(bodyBeforeSignoff);
  if (hasDecline && !hasQuoteRequest && !AFFIRMATIVE_REFERRAL_HANDOFF_RE.test(bodyBeforeSignoff)) {
    const priorReferral = REFERRAL_RE.test(legacyStripped) && (
      REFERRAL_PROCUREMENT_RE.test(legacyStripped) ||
      Array.from(legacyStripped.matchAll(INLINE_EMAIL_RE)).some(m => !excluded.has(m[1]!.toLowerCase()))
    );
    const selfIdentification = /(?:我(?:是|们)?负责采购|\bi am (?:the )?(?:person in charge of purchasing|purchasing manager|buyer)\b)/iu.test(bodyBeforeSignoff);
    const passiveTitle = selfIdentification && !AFFIRMATIVE_REFERRAL_HANDOFF_RE.test(ownText) && !ownText.includes('@');
    if (!priorReferral || passiveTitle) {
      return { intent: 'NEGATIVE_DECLINE', classification: 'NEGATIVE', referredEmails: [] };
    }
    return { intent: 'NONE', classification: 'UNKNOWN', referredEmails: [] };
  }
  if (options.mailboxAddress) excluded.add(options.mailboxAddress.trim().toLowerCase());
  const subjectAndBody = [email.subject ?? '', bodyBeforeSignoff].filter(Boolean).join('\n')
    .replace(/\b(?:i|we) (?:was|were) out of (?:the )?office\b/giu, ' ');

  if (
    BOUNCE_FROM_RE.test(email.from ?? '') ||
    NON_DSN_BOUNCE_RE.test(subjectAndBody) ||
    (AUTOMATED_REPLY_RE.test(subjectAndBody) && !hasQuoteRequest) ||
    PROMPT_INJECTION_RE.test(ownText)
  ) {
    return { intent: 'NONE', classification: 'UNKNOWN', referredEmails: [] };
  }

  const referred = new Set<string>();
  for (const match of bodyBeforeSignoff.matchAll(INLINE_EMAIL_RE)) {
    const addr = match[1]!.toLowerCase();
    const localPart = addr.slice(0, addr.indexOf('@'));
    if (!excluded.has(addr) && !NON_BUYING_REFERRAL_LOCAL_RE.test(localPart)) {
      referred.add(addr);
    }
  }
  const referredEmails = [...referred].slice(0, 5);

  const ownCombined = [ownSubject, bodyBeforeSignoff].filter(Boolean).join('\n');
  const neutralizedCombined = neutralizeBenignPhrases(ownCombined);

  if (HARD_REFUSAL_OR_LEGAL_VETO_RE.test(neutralizedCombined)) {
    return { intent: 'NONE', classification: 'UNKNOWN', referredEmails: [] };
  }


  if (!hasQuoteRequest && OBJECTION_PRICE_OR_SUPPLIER_RE.test(ownText)) {
    return { intent: 'OBJECTION_PRICE_OR_SUPPLIER', classification: 'NEUTRAL', referredEmails: [] };
  }

  if (EXPLICIT_DEFERRAL_RE.test(ownText) && !hasQuoteRequest) {
    return { intent: 'TIMING_LATER', classification: 'NEUTRAL', referredEmails: [] };
  }
  if (TIMING_LATER_RE.test(ownText) && !hasQuoteRequest) {
    return { intent: 'TIMING_LATER', classification: 'NEUTRAL', referredEmails: [] };
  }

  const handoff = referredEmails.length > 0 && AFFIRMATIVE_REFERRAL_HANDOFF_RE.test(bodyBeforeSignoff);
  const redirected = /\bnot looking for\b.{0,160}\bbut\b/iu.test(neutralizedCombined);
  if (!handoff && !((hasDecline || redirected) && hasQuoteRequest) && SOFT_DECLINE_OR_NON_LEAD_VETO_RE.test(neutralizedCombined)) {
    return { intent: 'NONE', classification: 'UNKNOWN', referredEmails: [] };
  }

  if (handoff || hasValidReferralClause(clauses, referredEmails)) {
    return { intent: 'REFERRAL_NEW_CONTACT', classification: 'POSITIVE', referredEmails };
  }
  if (hasQuoteRequest) {
    return { intent: 'ASK_DATASHEET_QUOTE', classification: 'POSITIVE', referredEmails: [] };
  }
  if (hasValidPositiveInterestClause(clauses)) {
    return { intent: 'POSITIVE_INTEREST', classification: 'POSITIVE', referredEmails: [] };
  }
  return { intent: 'NONE', classification: 'UNKNOWN', referredEmails: [] };
}
