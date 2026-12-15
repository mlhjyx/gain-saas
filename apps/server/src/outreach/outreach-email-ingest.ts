/**
 * 入站邮件解析（P4-06 ingest 核心，纯函数、无 IO）：
 * - 普通回复：In-Reply-To / References → 归因到 outreach_send.messageId；
 * - DSN 退信（multipart/report; report-type=delivery-status）：解析 Status/Action/收件人/原邮件 id，
 *   5.x.x=硬退（永久压制），4.x.x=软退（计数，不压制）；
 * - ARF 投诉（report-type=feedback-report）：Feedback-Type + 原收件人/原邮件 id。
 * - 文本按 Content-Type 声明的 charset 解码（UTF-8 / GBK·GB2312·GB18030 / Big5 等），
 *   头部按 RFC 2047 声明的 charset 解码；全程保留原始字节，不再一律按 UTF-8 解码。
 * 只覆盖产品会收到的邮件形态（纯文本 / multipart / base64 / quoted-printable），不做完整 MIME。
 */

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
  /** S-98：默认 256KiB 或 MIME 深度 6 发生截断时置 true，提示可触发受控完整复核。 */
  truncated?: boolean;
  truncationReasons?: Array<'bytes' | 'mime_depth'>;
}

function splitHeaderBlock(block: string): EmailHeaders {
  const headers: EmailHeaders = Object.create(null) as EmailHeaders;
  let lastName: string | null = null;
  for (const line of block.split('\n')) {
    if (!line.trim()) continue;
    if (/^[ \t]/.test(line) && lastName) {
      const values = headers[lastName];
      values[values.length - 1] = `${values[values.length - 1]} ${line.trim()}`;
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

function splitHeadersAndBody(raw: string): { headers: EmailHeaders; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n');
  const boundaryIndex = normalized.indexOf('\n\n');
  if (boundaryIndex === -1) return { headers: splitHeaderBlock(normalized), body: '' };
  return {
    headers: splitHeaderBlock(normalized.slice(0, boundaryIndex)),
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

function tryDecodeStrict(bytes: Buffer, encoding: string): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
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

function splitMultipart(body: string, boundary: string): string[] {
  const delimiter = `--${boundary}`;
  const segments = body.split(delimiter);
  const parts: string[] = [];
  for (const segment of segments.slice(1)) {
    if (segment.startsWith('--')) break; // 结束分隔符
    parts.push(segment.replace(/^\n/, ''));
  }
  return parts;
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

function decodeRfc2047Word(charset: string, encoding: string, encoded: string): string {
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
  const decoded = collapsed.replace(
    /=\?([^?\s]+)\?([bBqQ])\?([^?\s]+)\?=/g,
    (_full, charset: string, enc: string, payload: string) => {
      decodedWord = true;
      return decodeRfc2047Word(charset, enc, payload);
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
  state: { depthTruncated: boolean },
): void {
  if (depth >= maxDepth) {
    state.depthTruncated = true;
    return;
  }
  for (const segment of splitMultipart(body, boundary)) {
    const parsed = splitHeadersAndBody(segment);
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
      reportType: partType.params['report-type'] ?? null,
      headers: parsed.headers,
      body: decodeTextBytes(bytes, partType.params.charset ?? null),
    });
  }
}

export interface ParseEmailOptions {
  maxBytes?: number;
  maxMimeDepth?: number;
}

export function parseEmail(raw: string | Buffer, options: ParseEmailOptions = {}): ParsedEmail {
  // 入站字节：IMAP 直接传 Buffer；HTTP 粘贴登记入口传 UTF-8 字符串。统一收敛为字节后，
  // 用 latin1 字符串做 MIME 结构解析（每字符 1 字节），文本再按 Content-Type 的 charset 解码。
  const maxBytes = options.maxBytes ?? MAX_RAW_EMAIL_BYTES;
  const maxMimeDepth = options.maxMimeDepth ?? MAX_MIME_DEPTH;
  const input = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
  const bytesTruncated = input.length > maxBytes;
  const safeBytes = bytesTruncated ? input.subarray(0, maxBytes) : input;
  const safeRaw = safeBytes.toString('latin1');
  const top = splitHeadersAndBody(safeRaw);
  const contentType = parseContentType(headerValue(top.headers, 'content-type'));
  const parts: EmailPart[] = [];
  const mimeState = { depthTruncated: false };
  if (contentType.mediaType.startsWith('multipart/') && contentType.params.boundary) {
    collectMultipartParts(top.body, contentType.params.boundary, 0, maxMimeDepth, parts, mimeState);
  }
  const truncationReasons: Array<'bytes' | 'mime_depth'> = [];
  if (bytesTruncated) truncationReasons.push('bytes');
  if (mimeState.depthTruncated) truncationReasons.push('mime_depth');
  const truncated = truncationReasons.length > 0;
  const displayParts = parts.filter((part) =>
    !/^attachment\b/i.test(headerValue(part.headers, 'content-disposition') ?? ''),
  );
  const directBody = contentType.mediaType === 'text/plain' || contentType.mediaType === 'text/html'
    ? decodeTextBytes(
        decodeTransferEncoding(top.body, headerValue(top.headers, 'content-transfer-encoding')),
        contentType.params.charset ?? null,
      )
    : undefined;
  const textBody = (contentType.mediaType === 'text/plain' ? directBody : undefined)
    ?? displayParts.find((part) => part.contentType === 'text/plain')?.body ?? '';
  const htmlBody = (contentType.mediaType === 'text/html' ? directBody : undefined)
    ?? displayParts.find((part) => part.contentType === 'text/html')?.body;
  const references = (headerValue(top.headers, 'references') ?? '')
    .split(/\s+/)
    .map((value) => normalizeMessageId(value))
    .filter((value): value is string => Boolean(value));
  return {
    headers: top.headers,
    subject: decodeRfc2047Header(headerValue(top.headers, 'subject')),
    messageId: normalizeMessageId(headerValue(top.headers, 'message-id')),
    inReplyTo: normalizeMessageId(headerValue(top.headers, 'in-reply-to')),
    references,
    from: decodeRfc2047Header(headerValue(top.headers, 'from')),
    contentType: contentType.mediaType,
    reportType: contentType.params['report-type'] ?? null,
    parts,
    textBody,
    ...(htmlBody !== undefined ? { htmlBody } : {}),
    ...(truncated ? { truncated: true, truncationReasons } : {}),
  };
}

export interface ParsedBounce {
  hard: boolean;
  status: string | null;
  action: string | null;
  recipient: string | null;
  messageId: string | null;
  diagnostic: string | null;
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
const BOUNCE_RECIPIENT_LINE_RE =
  /^\s*(?:final-recipient|original-recipient|failed\s+recipient|recipient|rcpt\s+to|to|target|address|收件人|退信地址|目标邮箱|无法投递至)\s*[:：]\s*(.+)$/iu;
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
  return Array.from(text.matchAll(INLINE_EMAIL_RE), (m) => m[1]!.toLowerCase());
}

function extractBounceRecipient(email: ParsedEmail, reportSection: string): string | null {
  const excluded = new Set<string>();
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

  const diagnosticTargets = new Set<string>();
  const explicitTargets = new Set<string>();
  const bodyTargets = new Set<string>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (BOUNCE_SENDER_LINE_RE.test(line) || BOUNCE_ASSISTANCE_LINE_RE.test(line)) continue;
    const lineEmails = extractInlineEmails(line).filter(isCandidate);
    for (const addr of lineEmails) bodyTargets.add(addr);

    const recipMatch = BOUNCE_RECIPIENT_LINE_RE.exec(line);
    if (recipMatch) {
      for (const addr of extractInlineEmails(recipMatch[1]!).filter(isCandidate)) {
        explicitTargets.add(addr);
      }
    }
    const hasDiag = extractBounceDiagnostic(line) !== null;
    const anglePrefix = /^\s*<([^<>\s]+@[^<>\s]+)>\s*:/u.exec(line);
    if (hasDiag) {
      for (const addr of lineEmails) diagnosticTargets.add(addr);
      if (i > 0) {
        const prev = lines[i - 1]!;
        if (!BOUNCE_SENDER_LINE_RE.test(prev) && !BOUNCE_ASSISTANCE_LINE_RE.test(prev)) {
          for (const addr of extractInlineEmails(prev).filter(isCandidate)) {
            diagnosticTargets.add(addr);
          }
        }
      }
    } else if (anglePrefix) {
      const addr = anglePrefix[1]!.toLowerCase();
      if (isCandidate(addr)) diagnosticTargets.add(addr);
    }
  }

  if (diagnosticTargets.size === 1) return [...diagnosticTargets][0]!;
  if (explicitTargets.size === 1) return [...explicitTargets][0]!;
  if (diagnosticTargets.size > 0 && explicitTargets.size > 0) {
    const intersection = [...diagnosticTargets].filter((addr) => explicitTargets.has(addr));
    if (intersection.length === 1) return intersection[0]!;
  }
  if (bodyTargets.size === 1) return [...bodyTargets][0]!;
  return null;
}

function extractEmbeddedOriginalMessageId(email: ParsedEmail, rawFullBody: string): string | null {
  const selfId = email.messageId?.toLowerCase() ?? null;
  const accept = (raw: string | null | undefined): string | null => {
    const normalized = normalizeMessageId(raw);
    if (!normalized) return null;
    if (selfId && normalized.toLowerCase() === selfId) return null;
    return normalized;
  };
  for (const part of email.parts) {
    if (part.contentType === 'message/rfc822' || part.contentType === 'text/rfc822-headers') {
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

/** 解析 DSN；非退信返回 null。 */
export function parseDsn(email: ParsedEmail): ParsedBounce | null {
  const dsnPart = email.parts.find((part) => part.contentType === 'message/delivery-status');
  const rawFullBody = email.textBody.trim() ? email.textBody : htmlReplyToText(email.htmlBody ?? '');
  if (!dsnPart && email.reportType !== 'delivery-status') {
    if (!BOUNCE_FROM_RE.test(email.from ?? '')) return null;
    const reportSection = splitBounceReportSection(rawFullBody);
    const diagnostic = extractBounceDiagnostic(reportSection);
    if (!diagnostic || !PLAIN_BOUNCE_CONTEXT_RE.test(`${email.subject ?? ''} ${reportSection}`)) {
      return null;
    }
    const recipient = extractBounceRecipient(email, reportSection);
    if (!recipient) return null;
    const messageId =
      email.inReplyTo ??
      email.references.at(-1) ??
      extractEmbeddedOriginalMessageId(email, rawFullBody);
    return {
      hard: diagnostic.hard,
      status: diagnostic.status,
      action: 'failed',
      recipient,
      messageId,
      diagnostic: diagnostic.diagnostic,
    };
  }
  const blocks = (dsnPart?.body ?? '')
    .split(/\n\s*\n/)
    .map((block) => splitHeaderBlock(block))
    .filter((headers) => Object.keys(headers).length > 0);
  const merged: EmailHeaders = {};
  for (const block of blocks) {
    for (const [name, values] of Object.entries(block)) {
      merged[name] = [...(merged[name] ?? []), ...values];
    }
  }
  const status = headerValue(merged, 'status');
  const originalRfc822 = email.parts.find(
    (part) => part.contentType === 'message/rfc822' || part.contentType === 'text/rfc822-headers',
  );
  const originalHeaders = originalRfc822
    ? splitHeadersAndBody(originalRfc822.body).headers
    : {};
  const messageId =
    normalizeMessageId(headerValue(merged, 'original-message-id')) ??
    normalizeMessageId(headerValue(originalHeaders, 'message-id')) ??
    email.inReplyTo ??
    email.references[0] ??
    extractEmbeddedOriginalMessageId(email, rawFullBody);
  return {
    hard: /^5(?:\.|\d\d$)/.test(status ?? ''),
    status,
    action: headerValue(merged, 'action'),
    recipient:
      extractAddress(headerValue(merged, 'final-recipient')) ??
      extractAddress(headerValue(merged, 'original-recipient')),
    messageId,
    diagnostic: headerValue(merged, 'diagnostic-code'),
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
  const originalRfc822 = email.parts.find((part) => part.contentType === 'message/rfc822');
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
  /^-{2,}\s*(?:原始邮件|转发邮件|Forwarded message)\s*-{2,}/i,
  /^(?:发件人|寄件者)[:：]\s*.+@.+$/,
  /^在.+写道[:：]$/,
  /^-{2,}\s*Original Message\s*-{2,}/i,
  /^-{2,}\s*Ursprüngliche Nachricht\s*-{2,}/i,
  /^-{2,}\s*Messaggio originale\s*-{2,}/i,
  /^(?:begin forwarded message|forwarded message|original message|message transféré|mensaje reenviado|转发邮件|原始邮件)\s*[:：]$/i,
  /^On .+ wrote:\s*$/i,
  /^Am .+ schrieb .+:\s*$/i,
  /^Le .+ a écrit\s*:\s*$/i,
  /^Il giorno .+ ha scritto:\s*$/i,
  /^El .+ escribió:\s*$/i,
  /^Em .+ escreveu:\s*$/i,
  /^From:\s+.+@.+$/i,
  /^Von:\s+.+@.+$/i,
  /^_{5,}$/,
];

/**
 * 剥离回信末尾引用的原外联邮件正文（防止我方页脚自带的 Unsubscribe/Abmelden 令正常买家回复全部误判退订拉黑）。
 */
export function stripQuotedReplyText(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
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
  if (!away) return false;
  // A vacation sentence alone cannot silence a human request elsewhere in the message.
  // Ignore only absence-scoped instructions and automatic unsubscribe footer controls.
  const rest = own.replace(/(?:please )?(?:do not|don't) (?:contact|email) me (?:during my (?:leave|absence)|while i am away)|期间请勿联系|回复\s*stop\s*退订|reply stop to unsubscribe/giu, ' ');
  return !hasPreferenceCue(rest) && !hasBuyerRequest(rest) && !complianceClauses({ ...email, subject: null, textBody: rest }).some(explicitStop);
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

function complianceClauses(email: ParsedEmail): string[] {
  const subject = email.subject ?? '';
  const ownSubject = REPLY_PREFIX_RE.test(subject.trim()) ? '' : subject;
  // A linked footer control is not a request written by the recipient.
  const ownBody = email.textBody.trim() ? cutLooseQuotesAndSignatures(stripQuotedReplyText(email.textBody))
    : cutLooseQuotesAndSignatures(stripQuotedReplyText(complianceHtmlText(email.htmlBody ?? '')));
  return [ownSubject, ownBody].flatMap((text) =>
    text.normalize('NFKC').toLowerCase().replaceAll('’', "'")
      // 合并常见软换行，防止否定或页脚说明在断行后变成独立命令。
      .replace(/\b(to|not|never|don't|nicht|pas|no|reply|send|sending|sending me|sending us|please|from)\s*\n[ \t]*/gu, '$1 ')
      .replace(/(不要|不用|不必|无需|不需要|不是)[ \t]*\n[ \t]*/gu, '$1')
      // A quoted footer can span several sentences before its opt-out link.
      .split(/(?:写道|原文|引用|示例|\b(?:wrote|reads|says|example|quoted text|footer))[ \t]*:[ \t]*\r?\n/u, 1)[0]
      .replace(/\b(art|abs|sec)\.(?=\s*\d)/gu, '$1')
      .split(/[.!。！;；\n]+/u)
      .flatMap((line) => {
        const parts = /^(this is spam|not interested|stop contacting (?:me|us))(?:,\s*| and )(.+)$/u.exec(line.trim());
        return parts ? [parts[1], parts[2]] : [line];
      })
      .map((line) => line.trim().replace(/\s+/gu, ' ')
        .replace(/^(?:hi|hello|thanks|no thanks|thank you|please|您好|谢谢|你好),\s*/u, '')
        .replace(/,\s*(?:please|thanks|thank you|谢谢)$/u, '')
        .replace(/,\s*(?:i|we) (?:never|didn't|did not) (?:sign(?:ed)? up|subscribed?|opt(?:ed)? in)(?: for (?:this|these e-?mails))?$/u, '')
        .replace(/(?:,? (?:immediately|asap|right now|right away))$/u, ''))
      .filter(Boolean),
  );
}

function preferenceText(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('’', "'").replace(/\s+/gu, ' ').trim();
}

const ERASE_ACTION = /\b(?:delete|erase|purge|remove|erasure|entfern\w*|losch\w*|supprim\w*|effac\w*|elim(?:in|inier)\w*|borr\w*|suprim\w*|cancell\w*|rimuov\w*)\b|删除|删掉|清除|抹去|移除/u;
const PERSONAL_OBJECT = /\b(?:my|our|meine\w*|unsere\w*|mes|mon|nos|notre|mi|mis|nuestros?|miei|nostri|mio|nostro)\b.{0,42}\b(?:data|information|details|records|e-?mail|address|(?:kontakt|personen)?daten|adresse|donnees|coordonnees|datos|correo|direccion|dati|recapiti|indirizzo)\b|(?:我|我们|本人|此|该|这个)(?:在[^，。]{1,15})?的?(?:个人|联系)?(?:信息|资料|数据|联系方式|方式|邮箱|地址|记录)/u;
const PRODUCT_LIST = /\b(?:price|product|parts?|packing|shopping|stock|order|material|spare|exclusion|block) lists?\b|价目表|报价单|产品清单|黑名单/u;
const MAILING_LIST = /\b(?:lists?|mailings?|distribution list|verteiler\w*|mailingliste|listes?|listas?)\b|名单|列表|通讯录/u;
const CONTACT_ACTION = /\b(?:contact\w*|e-?mail\w*|writ\w*|send\w*|messag\w*|correspondence|inbox|campaigns?|korrespondenz|schreib\w*|kontakt\w*|anschreib\w*|envoy\w*|recevoir|courriels?|ecri\w*|escrib\w*|envi\w*|correos?|scriv\w*|contatt\w*|messaggi)\b|联系|发信|发邮件|发送|打扰|来信|投递|再发|别发|推送|寄送/u;
const PROHIBITION = /\b(?:no more(?! than)|no further(?! (?:costs?|charges?|fees?))|never|do not|don't|refrain|avoid|stop|cease|exclude|out of (?:your |future |all )?(?:campaigns?|mailings?|outreach)|unterlassen|nie(?:mals)?|nicht mehr|keine weiteren|ne (?:plus|jamais|(?:me |nous |m')\w+ (?:plus|jamais))|no (?:(?:me |nos |se |te )?(?:vuelv\w*|contact\w*|escrib\w*|envi\w*|pong\w*|comuniqu\w*|mand\w*)|mas(?! de ))|non (?:mi |ci )?(?:contatt\w*|scriv\w*|invi\w*|desider\w*|voglio|vogliamo)|nao (?:me|nos|entre\w*|volte\w*)|niet meer|geen contact meer)\b|不要|不再|勿|别|停止|拒收/u;
const CONDITIONAL_OR_QUOTED = /^(?:if |unless |for example|example:|suppose |what if |wenn |si |se |假如|如果|例如)|[“”"？?]/u;

function hasPreferenceCue(text: string): boolean {
  const folded = preferenceText(text);
  return /\b(?:unsubscribe|opt out|abmelden|desinscri\w*|darme de baja)\b|退订|取消订阅/u.test(folded) ||
    (ERASE_ACTION.test(folded) && (PERSONAL_OBJECT.test(folded) || MAILING_LIST.test(folded))) ||
    (CONTACT_ACTION.test(folded) && PROHIBITION.test(folded));
}

// A possible communication restriction that falls short of an explicit
// instruction must still reach the existing review queue, even alongside a decline.
export function possibleContactRefusal(text: string): boolean {
  return text.split(/[,，;；。.!！\n]/u).some(part => {
    const clause = preferenceText(part);
    if (PRODUCT_LIST.test(clause)) return false;
    if (/\b(?:do not|don't|never) (?:unsubscribe|remove|delete|erase|stop)|(?:不要|不用|别)(?:退订|删除|移除|停止)/u.test(clause)) return false;
    return (CONTACT_ACTION.test(clause) && PROHIBITION.test(clause) &&
      /\b(?:me|us|my|our|inbox|correspondence|campaigns?|korrespondenz|again|anymore|further|never|nicht mehr|nie|plus|jamais|mas|piu)\b|再|以后|今后|这个地址|此地址/u.test(clause)) ||
      (MAILING_LIST.test(clause) && /\b(?:off|exclude|strike|take|drop|remove|delete|erase|quiten\w*|retir\w*)\b|删|移除|去掉|剔除/u.test(clause));
  });
}

export function deletionRequest(line: string): boolean {
  const text = preferenceText(line);
  if (/\b(?:do not|don't|not asking|never|nicht|ne pas|no borrar|non cancellare|if|unless)\b|不要|不用|别|无需|示例/u.test(text)) return false;
  const personal = PERSONAL_OBJECT.test(text) ||
    /\b(?:me|us) from (?:your |the )?(?:database|records|crm|system)\b/u.test(text);
  if (/^(?:por favor )?(?:apaguem?|excluam?|eliminem?) (?:os )?(?:meus|nossos) dados(?: pessoais)?$/u.test(text) ||
      /^verwijder (?:al )?(?:mijn|onze) (?:persoonlijke )?gegevens$/u.test(text) ||
      /^(?:私の)?個人情報を削除してください$/u.test(line.trim())) return true;
  return ERASE_ACTION.test(text) && personal && !MAILING_LIST.test(text);
}

// Whole requests only. Repetition words alone also occur in price and quantity requests.
const DIRECT_CONTACT_STOPS = [
  // English
  /^(?:never|do not|don't|dont) (?:ever )?(?:reach out to|get in touch with|contact|message|write to|e-?mail) (?:me|us)(?: again| anymore| any more| in (?:the )?future)?$/u,
  /^(?:stop getting in touch with (?:me|us)|(?:i|we) (?:no longer|don't|do not) (?:wish|want) to be contacted(?: again| anymore| any more)?)$/u,
  // German, including separable verbs and both positions of the reflexive pronoun.
  /^(?:kontaktier(?:e|t|en sie)?|schreib(?:e|t|en sie)?|mail(?:e|t|en sie)?) (?:bitte )?(?:mich|mir|uns) (?:bitte )?(?:nicht mehr|nicht wieder|nicht erneut|nicht weiter|nicht noch einmal|nie wieder|niemals wieder)(?: an| per e-mail)?$/u,
  /^(?:(?:mich|uns|mir) )?(?:bitte )?(?:nicht mehr|nicht wieder|nicht erneut|nie wieder) (?:zu )?(?:kontaktieren|anschreiben|schreiben|mailen|anzuschreiben)$/u,
  /^(?:nehmen sie |nimm |nehmt )?(?:bitte )?(?:(?:mit|zu) (?:mir|uns) )?keinen (?:weiteren )?kontakt(?: mehr)?(?: (?:mit|zu) (?:mir|uns))?(?: mehr)? (?:auf|aufnehmen)$/u,
  /^(?:nehmen sie |nimm |nehmt )?(?:bitte )?(?:nicht mehr|nie wieder|nicht erneut) (?:mit (?:mir|uns) (?:in kontakt treten|kontakt aufnehmen)|kontakt (?:mit|zu) (?:mir|uns) (?:auf|aufnehmen))$/u,
  /^(?:melden sie sich|melde dich|meld dich|meldet euch) (?:bitte )?(?:bei (?:mir|uns) )?(?:nicht mehr|nie wieder|nicht wieder)(?: bei (?:mir|uns))?$/u,
  /^(?:ich|wir) (?:mochte|mochten|will|wollen) (?:bitte )?(?:nicht mehr|nie wieder) (?:von ihnen )?(?:kontaktiert|angeschrieben) werden$/u,
  /^(?:sehen sie (?:bitte )?)?von (?:einer |jeder |jeglicher )?(?:weiterer |weiteren )?(?:kontaktaufnahmen?|kontakt) (?:ab|absehen)$/u,
  /^(?:unterlassen sie (?:bitte )?(?:jeden weiteren kontakt|(?:jede|jegliche) (?:weitere )?kontaktaufnahme)|(?:ich wunsche|wir wunschen) keine weitere kontaktaufnahme)$/u,
  /^(?:ich mochte|wir mochten),? dass sie (?:mich|uns) nicht mehr (?:kontaktieren|anschreiben)$|^sehen sie davon ab,? (?:mich|uns) (?:erneut |wieder )?zu kontaktieren$/u,
  // Spanish, including volver a, reflexive ponerse/comunicarse and the subjunctive.
  /^no (?:me|nos) (?:vuelv(?:as?|an|ais) a (?:contactar|escribir)|contact(?:es?|en|eis)|escrib(?:as?|an|ais))(?: mas| nunca mas| de nuevo| otra vez| nuevamente)?$/u,
  /^no (?:vuelv(?:as?|an|ais) a )?(?:contactar(?:me|nos| con nosotr[oa]s| conmigo)|escribir(?:me|nos))(?: mas| nunca mas| de nuevo| otra vez| nuevamente)?$/u,
  /^no (?:(?:se|te|os) (?:vuelv(?:as?|an|ais) a )?(?:pong(?:as?|an|ais)|comuniqu(?:es?|en|eis)|poner|comunicar)|(?:vuelv(?:as?|an|ais) a )?(?:poner|comunicar)(?:se|te|os))(?: mas| nunca mas| de nuevo| nuevamente)? (?:en contacto )?(?:conmigo|con nosotr[oa]s)(?: mas| nunca mas| de nuevo| otra vez| nuevamente)?$/u,
  /^no (?:vuelv(?:as?|an|ais) a contactar|contact(?:es?|en|eis))(?: mas)? (?:conmigo|con nosotr[oa]s)(?: mas| de nuevo| nuevamente)?$/u,
  /^(?:dej(?:a|e|en|ad) de (?:contactar|escribir)(?:me|nos)|no (?:quiero|queremos|deseo|deseamos) (?:volver a )?ser contactad[oa]s?(?: de nuevo| nuevamente| nunca mas)?)$/u,
  /^no (?:vuelv(?:as?|an|ais) a )?(?:contactar|contacten|contacte|contactes|(?:poner(?:se|te|os)|se pongan?|te pongas) en contacto)(?: mas| de nuevo| nunca mas)?$/u,
  // French
  /^ne plus (?:jamais )?(?:me |nous |m')(?:contacter|ecrire|relancer|solliciter)$/u,
  /^ne (?:me |nous |m')(?:contactez?|ecris|ecrivez|relancez|sollicitez|recontactez) plus(?: jamais)?$/u,
  /^ne (?:plus (?:jamais )?(?:prendre|reprendre)|(?:prenez|reprenez|prends|reprends) plus(?: jamais)?) contact avec (?:moi|nous)$/u,
  /^(?:je ne (?:souhaite|veux)|nous ne (?:souhaitons|voulons)) plus (?:etre contactee?s?|que vous (?:me|nous) contactiez)$/u,
  // Italian
  /^non (?:(?:mi|ci) (?:contatti|contattate|contattino|scriva|scrivete|scrivano)|(?:contattar|scriver|contattate|scrivete)(?:mi|ci))(?: (?:mai )?piu)?$/u,
  /^non (?:(?:voglio|vogliamo|desidero|desideriamo) piu essere contattat[oaie]|(?:mettetevi|si metta|metterti|mettervi) piu in contatto con (?:me|noi))$/u,
  // Portuguese
  /^nao (?:(?:me|nos) (?:voltem? a )?(?:contac?tem?|contac?tar|escrevam?|escrever)|(?:voltem? a )?(?:contac?tar|escrever)-(?:me|nos))(?: mais| novamente| de novo| nunca mais)?$/u,
  /^nao (?:(?:entrem?|voltem? a entrar)(?: mais)? em contac?to (?:comigo|conosco|connosco)(?: novamente| de novo| mais)?|(?:quero|queremos|desejo|desejamos) mais ser contac?tad[oa]s?)$/u,
  // Dutch
  /^neem(?:t u)? (?:alstublieft )?(?:geen contact meer|niet meer contact|nooit meer contact) (?:met (?:mij|me|ons) op|op(?: met (?:mij|me|ons))?)$/u,
  /^(?:(?:wilt u |gelieve )?(?:mij|me|ons) (?:niet meer|nooit meer) (?:te )?(?:contacteren|benaderen|mailen|e-mailen)|(?:mail|e-mail|benader|contacteer) (?:mij|me|ons) (?:niet meer|nooit meer)|(?:ik wil|wij willen) niet meer (?:gecontacteerd|benaderd) worden)$/u,
  // Chinese
  /^(?:请|麻烦)?(?:以后|今后|往后)?(?:请|麻烦)?(?:别|不要|勿|不用)再?(?:(?:跟|与|和)我(?:们)?(?:取得)?联系|联系(?:我(?:们)?)?|给我(?:们)?发(?:送)?(?:邮件|消息|信))了?$/u,
];

function directContactStop(request: string): boolean {
  const command = request
    .replace(/^(?:les? (?:ruego|pido|pedimos|rogamos|agradeceria) que |je vous prie de |te (?:pido|ruego) que |(?:vi|la|ti) (?:prego|chiedo) di |peco que |(?:ich bitte|wir bitten) sie )/u, '')
    .replace(/^no volvieran? a /u, 'no vuelvan a ')
    .replace(/^no (me|nos) contactaran? /u, 'no $1 contacten ')
    .replace(/^no (?:quiero|queremos|deseo|deseamos) que /u, 'no ')
    .replace(/\b(?:kunftig|zukunftig|in zukunft|ab sofort|in futuro|en el futuro|en adelante) /u, '')
    .replace(/ (?:en el futuro|en adelante|please|bitte|por favor|per favore|s'il vous plait|alstublieft|danke|gracias)$/u, '');
  return DIRECT_CONTACT_STOPS.some(pattern => pattern.test(command));
}

// Evaluate independent requests in a mixed message. Do not split a condition,
// reported request or negation into an unconditional command.
function explicitStop(line: string): boolean {
  if (CONDITIONAL_OR_QUOTED.test(line)) return false;
  if (OPT_OUT_REQUESTS.some(pattern => pattern.test(line))) return true;
  const text = preferenceText(line);
  if (/\b(?:until|temporarily|for now|during|unless|if|said|example|not asking|do not remove|don't remove|do not unsubscribe|don't unsubscribe)\b|期间|暂时不要|暂时别|示例|原文|不要退订|不用退订/u.test(text)) return false;
  // A subordinate clause can depend on the request before its comma.
  if (text.includes(',') && directContactStop(text.replace(/^bitte /u, ''))) return true;
  // Portuguese "mais" expresses repetition. Split the French conjunction only before a refusal.
  const parts = line.split(/[,，、]|(?:并且|同时|以及|并|而且)|\s+(?:and|but|und|et|mais(?= (?:ne |veuillez |merci |je |nous |desabonnez|desinscrivez))|pero|y|e|ma|en(?= (?:neem|mail|gelieve|wilt|ik|wij|benader|contacteer) ))\s+/u);
  return parts.some(part => {
    // Keep Japanese voicing marks, which accent folding would remove.
    if (/^(?:今後[はの]?|もう|二度と|これ以上)?(?:一切)?(?:ご?連絡(?:を)?しないで(?:ください)?|ご?連絡(?:は)?(?:お控えください|不要です)|メールを送らないで(?:ください)?)$/u.test(part.trim())) return true;
    const request = preferenceText(part).replace(/^(?:(?:please|kindly|bitte|also|por favor|veuillez|merci de|per favore)\s+)+/u, '');
    if (directContactStop(request) || OPT_OUT_REQUESTS.some(pattern => pattern.test(request))) return true;
    if (MAILING_LIST.test(request) && !PRODUCT_LIST.test(request) && ERASE_ACTION.test(request) &&
        !/\b(?:blacklist|exclusion|blocklist|do-not-contact)\b|黑名单/u.test(request)) {
      return /^(?:remove|delete|erase|supprim\w*|retir\w*|borr\w*|elim\w*|cancell\w*|rimuov\w*)\b.{0,45}\b(?:me|us|my|our|moi|nous|mon|notre|mi|mis|il mio)\b|^(?:请|麻烦)?(?:把|将|从|帮我|删除|移除).{0,40}(?:我|本人的?|此邮箱)/u.test(request);
    }
    // Distinguish refusing future correspondence from declining a product.
    const refusesMail = /^(?:(?:i|we) )?(?:do not|don't|no longer) (?:want|wish) to (?:receive|get)|^no (?:quiero|queremos|deseamos) (?:recibir|que)|^non (?:desidero|desideriamo|voglio|vogliamo) (?:piu )?ricevere|^(?:je ne (?:veux|souhaite)|nous ne (?:voulons|souhaitons)) plus recevoir/u;
    const mailObject = /\b(?:courriels?|e-?mails?|messages?|messaggi|correos?|comunicaciones|newsletter|communications|pubblicita|publicidad)\b/u;
    if (refusesMail.test(request) && mailObject.test(request)) return true;
    return /^(?:no (?:more|further)|keine (?:weiteren? )?)(?:\s*)(?:marketing |promotional |werbe-?)?(?:e-?mails?|messages?|nachrichten|werbung)(?: an mich| an uns| mehr)?$/u.test(request) ||
      /^(?:senden|schicken|mailen) sie (?:mir|uns) (?:bitte )?keine (?:weiteren? )?(?:werbe-?)?e-?mails?(?: mehr)?$/u.test(request) ||
      /^(?:refrain from|cease|stop) (?:further )?(?:contacting|e-?mailing|writing to|messaging) (?:me|us)\b|^(?:never|do not|don't) (?:ever )?(?:contact|e-?mail|write to|message) (?:me|us)(?: again| anymore| any more| in (?:the )?future)?$/u.test(request) ||
      /^(?:schreiben|mailen|kontaktieren|benachrichtigen) sie (?:mir|uns|mich) (?:bitte )?(?:nie wieder|nicht mehr|niemals wieder)$|^(?:mich|uns|mir) (?:bitte )?(?:nicht mehr|nie wieder) (?:anschreiben|kontaktieren|schreiben)$/u.test(request) ||
      /^ne (?:m'|me |nous )(?:contactez|ecrivez|relancez|sollicitez) plus$|^ne plus (?:m'|me |nous )(?:contacter|ecrire|relancer|solliciter)$/u.test(request) ||
      /^no (?:vuelvan? a )?(?:escribir|contactar|enviar)(?:me|nos)(?: mas| de nuevo)?$|^non (?:scrivete|contattate|inviate)(?:mi|ci) (?:mai )?piu(?: e-?mail| messaggi)?$/u.test(request) ||
      /^(?:以后|今后|往后)?(?:请|麻烦)?(?:别|不要|勿|不用)再?(?:给我(?:们)?)?(?:发(?:送)?(?:任何|广告|营销|推广)?(?:邮件|消息|信)?|联系我(?:们)?|打扰我(?:们)?|来信)了?$/u.test(request);
  });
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
  /\b(?:next\s+(?:quarter|year|month)|in\s+(?:q[1-4]|\d+\s+months?)|reach\s+out\s+(?:later|again\s+in)|check\s+back|not\s+(?:right\s+now|at\s+the\s+moment)|n[äa]chstes\s+(?:quartal|jahr)|sp[äa]ter\s+(?:nochmal|wieder)|prossimo\s+trimestre|pi[ùu]\s+avanti|m[áa]s\s+adelante|pr[óo]ximo\s+trimestre|plus\s+tard|trimestre\s+prochain)\b|(?:下个?季度|明年再|过段时间|晚些时候再联系)/iu;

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
const LOOSE_WROTE_END_RE =
  /(?:wrote|schrieb|a\s+[ée]crit|escribi[óo]|ha\s+scritto|escreveu|schreef|skrev|napisa[łl]|写道)\s*[:：]\s*$/iu;
const MOBILE_FOOTER_RE =
  /^(?:sent\s+from\s+my\s+(?:iphone|ipad|android|samsung|galaxy|mobile)|get\s+outlook\s+for\b|von\s+meinem\s+\w+\s+gesendet|envoy[ée]\s+de\s+mon\b|发自我的)/iu;
const SIGNOFF_LINE_RE =
  /^(?:(?:best|kind|warm|many)?\s*regards|sincerely|yours\s+(?:sincerely|faithfully|truly)|cheers|mit\s+freundlichen\s+gr[üu][ßs]en|freundliche\s+gr[üu][ßs]e|viele\s+gr[üu][ßs]e|(?:bien\s+)?cordialement|saludos(?:\s+cordiales)?|atentamente|cordiali\s+saluti|atenciosamente|此致|顺祝商祺|谨启)[,!.\s]*$/iu;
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

const ENTITIES: Readonly<Record<string, string>> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };

export function htmlReplyToText(html: string): string {
  let text = html.replace(/<!--[\s\S]*?-->/gu, ' ').replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/giu, ' ');
  const cut = text.search(
    /<blockquote\b|class=["']?[^"'>]*\b(?:gmail_quote|yahoo_quoted|moz-cite-prefix|protonmail_quote)\b|id=["']?(?:divRplyFwdMsg|appendonsend|mail-editor-reference-message-container|reply-intro)\b/iu,
  );
  if (cut >= 0) text = text.slice(0, cut);
  return text
    .replace(/<hr\b[^>]*>/giu, '\n')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|table)\s*>/giu, '\n')
    .replace(/<[^>]*>/gu, ' ')
    .replace(/<[^>]*$/u, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/giu, (whole, name: string) => {
      const key = name.toLowerCase();
      if (key.startsWith('#')) {
        const code = key.startsWith('#x') ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
      }
      return ENTITIES[key] ?? whole;
    })
    .replace(/[ \t ]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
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
      (LOOSE_ON_WROTE_START_RE.test(trimmed) || /^在.{1,160}$/u.test(trimmed)) &&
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
  let out = text.normalize('NFKC').replaceAll('’', "'");
  for (const re of BENIGN_PHRASE_NEUTRALIZE) {
    out = out.replace(re, ' ');
  }
  return out;
}

function splitClauses(text: string): string[] {
  const out: string[] = [];
  const normalized = text.replace(/\b(Mr|Ms|Dr|Mrs|Prof)\.(?=\s)/giu, '$1').replace(/，(?=麻烦|请发|请提供)/gu, '\n');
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
    if (/\b(?:inviat\w*|mandat\w*|envien\w*|manden\w*|envoyez\w*|transmett\w*|senden|schicken|send|provide|quote)\b/u.test(folded) &&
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
  if (complianceClauses({ ...email, subject: null }).some(deletionRequest)) {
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
