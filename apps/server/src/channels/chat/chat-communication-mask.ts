import { createHash, createHmac } from 'node:crypto';

export const CHAT_MASK_CACHE_VERSION = 'chat-mask/v1';
export const PLACEHOLDER_LENGTH = 19;

const PLACEHOLDER_TOKEN_RE = /\[P[\da-f]{16}\]/gi;
const SIZING_TOKEN = '[P0000000000000000]';

export const CHAT_MASK_RE =
  /(?:(?<![\w.+-])[\w.+-]{1,64}@[\w.-]{1,255}\.[a-z]{2,}|\+\d[\d ()\u00a0.-]{6,28}\d|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b)/giu;

type MaskSegment = { text: string; isMask: boolean; maskedLen: number };

// Validate each translated chunk against its own input before restoring contacts.
// The provider can reorder aliases but cannot move them between messages.
export function sameChatPlaceholders(input: string, output: string): boolean {
  const aliases = (s: string) => (s.match(PLACEHOLDER_TOKEN_RE) ?? []).map((alias) => alias.toLowerCase()).sort();
  const expected = aliases(input);
  const actual = aliases(output);
  return expected.length === actual.length && expected.every((token, index) => token === actual[index]);
}

export interface ChatMasker {
  mask(sanitized: string): string;
  restore(text: string): string;
}

export function chatTranslationCacheDigest(rawDigest: string): string {
  return createHash('sha256').update(`${CHAT_MASK_CACHE_VERSION}:${rawDigest}`).digest('hex');
}

export function sanitizeChatForModel(value: string): string {
  return value
    .replace(
      /<(script|style|head|title|iframe|object|noscript|svg|math)\b[\s\S]*?(?:<\/\1\s*>|$)/gi,
      ' ',
    )
    .replace(/<([\w.+-]{1,64}@[\w.-]{1,255}\.[a-z]{2,})>/gi, '$1')
    .replace(/<\/?[a-z][^<>]*>/gi, ' ')
    .replace(/(?:https?:\/\/|www\.|ftp:\/\/|ftps:\/\/|ws:\/\/|wss:\/\/|data:|cid:|file:\/\/)[^\s<>]+/gi, ' ')
    .replace(
      /-----BEGIN [A-Z0-9 ]{0,48}(?:PRIVATE KEY|CERTIFICATE|RSA|EC|DSA|OPENSSH)[A-Z0-9 ]{0,48}-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,64}-----|$)/g,
      ' ',
    )
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, ' ')
    .replace(
      /\b(?:(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{10,}|EAA[0-9A-Za-z]{20,})\b/g,
      ' ',
    )
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, ' ')
    .replace(
      /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|device[_-]?token|auth[_-]?token|client[_-]?secret|app[_-]?secret|webhook[_-]?secret|password|passwd|pwd)\s*[:=]\s*["']?[^\s"'`<>]{6,}["']?/gi,
      ' ',
    )
    .replace(/[\uD800-\uDFFF]/gu, ' ')
    .replace(/(?!\r|\n|\t)\p{Cc}/gu, ' ');
}

function tokenizeForMasking(sanitized: string): MaskSegment[] {
  const segments: MaskSegment[] = [];
  const re = new RegExp(CHAT_MASK_RE.source, CHAT_MASK_RE.flags);
  let last = 0;
  for (const match of sanitized.matchAll(re)) {
    const start = match.index ?? 0;
    if (start > last) {
      const plain = sanitized.slice(last, start);
      segments.push({ text: plain, isMask: false, maskedLen: Array.from(plain).length });
    }
    const token = match[0]!;
    segments.push({ text: token, isMask: true, maskedLen: PLACEHOLDER_LENGTH });
    last = start + token.length;
  }
  if (last < sanitized.length) {
    const tail = sanitized.slice(last);
    segments.push({ text: tail, isMask: false, maskedLen: Array.from(tail).length });
  }
  return segments;
}

export function maskedCharLength(sanitized: string): number {
  let total = 0;
  for (const seg of tokenizeForMasking(sanitized)) total += seg.maskedLen;
  return total;
}

export function sizingMaskedText(sanitized: string): string {
  return sanitized.replace(CHAT_MASK_RE, SIZING_TOKEN);
}

export function splitChatForTranslate(sanitized: string, maxMaskedChars = 4000): string[] {
  if (!sanitized.trim()) return [];
  const segments = tokenizeForMasking(sanitized);
  const chunks: string[] = [];
  let current = '';
  let currentLen = 0;

  const flush = () => {
    if (current.trim()) chunks.push(current);
    current = '';
    currentLen = 0;
  };

  for (const seg of segments) {
    if (seg.isMask) {
      if (currentLen > 0 && currentLen + seg.maskedLen > maxMaskedChars) {
        flush();
      }
      current += seg.text;
      currentLen += seg.maskedLen;
      continue;
    }
    const chars = Array.from(seg.text);
    let offset = 0;
    while (offset < chars.length) {
      const room = maxMaskedChars - currentLen;
      if (room <= 0) {
        flush();
        continue;
      }
      const take = Math.min(room, chars.length - offset);
      current += chars.slice(offset, offset + take).join('');
      currentLen += take;
      offset += take;
      if (currentLen >= maxMaskedChars) flush();
    }
  }
  flush();
  return chunks;
}

export function fitMaskedSuffix(
  sanitized: string,
  maxMaskedChars: number,
): { text: string; truncated: boolean } {
  if (maxMaskedChars <= 0) return { text: '', truncated: Boolean(sanitized.trim()) };
  const segments = tokenizeForMasking(sanitized);
  let total = 0;
  for (const seg of segments) total += seg.maskedLen;
  if (total <= maxMaskedChars) return { text: sanitized, truncated: false };

  const kept: string[] = [];
  let used = 0;
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    if (seg.isMask) {
      if (used + seg.maskedLen > maxMaskedChars) break;
      kept.push(seg.text);
      used += seg.maskedLen;
      continue;
    }
    const room = maxMaskedChars - used;
    if (room <= 0) break;
    if (seg.maskedLen <= room) {
      kept.push(seg.text);
      used += seg.maskedLen;
    } else {
      const chars = Array.from(seg.text);
      kept.push(chars.slice(-room).join(''));
      used += room;
      break;
    }
  }
  return { text: kept.reverse().join('').trim(), truncated: true };
}

export function createChatMasker(
  seed: string,
  sources: readonly string[],
  deriveHex?: (value: string, attempt: number) => string,
): ChatMasker {
  const reserved = new Set<string>();
  for (const source of sources) {
    for (const match of source.matchAll(PLACEHOLDER_TOKEN_RE)) {
      reserved.add(match[0]!.toLowerCase());
    }
  }
  const valueToAlias = new Map<string, string>();
  const aliasToValue = new Map<string, string>();
  const nextHex =
    deriveHex ??
    ((value: string, attempt: number) =>
      createHmac('sha256', seed).update(JSON.stringify([value, attempt])).digest('hex').slice(0, 16));

  const allocate = (value: string): string => {
    const existing = valueToAlias.get(value);
    if (existing) return existing;
    for (let attempt = 0; attempt < 1024; attempt++) {
      const rawHex = nextHex(value, attempt);
      const hex = /^[0-9a-f]{16}$/i.test(rawHex)
        ? rawHex.toLowerCase()
        : createHmac('sha256', seed)
            .update(JSON.stringify(['fallback', value, attempt]))
            .digest('hex')
            .slice(0, 16);
      const alias = `[P${hex}]`;
      const key = alias.toLowerCase();
      if (!reserved.has(key) && !aliasToValue.has(key)) {
        valueToAlias.set(value, alias);
        aliasToValue.set(key, value);
        return alias;
      }
    }
    const fallback = `[P${createHash('sha256')
      .update(`${seed}:${value}:${aliasToValue.size}`)
      .digest('hex')
      .slice(0, 16)}]`;
    valueToAlias.set(value, fallback);
    aliasToValue.set(fallback.toLowerCase(), value);
    return fallback;
  };

  return {
    mask(sanitized: string): string {
      return sanitized.replace(CHAT_MASK_RE, (value) => allocate(value));
    },
    restore(text: string): string {
      if (!aliasToValue.size) return text;
      return text.replace(PLACEHOLDER_TOKEN_RE, (token) => aliasToValue.get(token.toLowerCase()) ?? token);
    },
  };
}
