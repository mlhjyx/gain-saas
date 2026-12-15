export const MAX_CHAT_ATTACHMENTS = 3;
export const MAX_CHAT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_CHAT_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export const SUPPORTED_CHAT_ATTACHMENT_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/aac',
  'audio/amr',
  'video/mp4',
  'video/webm',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
  'application/zip',
] as const;

export type SupportedChatAttachmentMimeType = typeof SUPPORTED_CHAT_ATTACHMENT_MIME_TYPES[number];
export type ChatAttachmentMediaCategory = 'image' | 'audio' | 'video' | 'document';

export type ChatAttachmentInspectionFailureReason =
  | 'EMPTY_FILE'
  | 'FILE_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'CONTENT_TYPE_MISMATCH';

export type ChatAttachmentInspectionResult =
  | {
      ok: true;
      mimeType: SupportedChatAttachmentMimeType;
      mediaCategory: ChatAttachmentMediaCategory;
      extension: string;
      filename: string;
    }
  | {
      ok: false;
      mimeType: string | null;
      mediaCategory: ChatAttachmentMediaCategory | null;
      extension: string | null;
      filename: string;
      reason: ChatAttachmentInspectionFailureReason;
    };

const SUPPORTED_MIME_SET = new Set<string>(SUPPORTED_CHAT_ATTACHMENT_MIME_TYPES);

const MIME_ALIASES: Readonly<Record<string, SupportedChatAttachmentMimeType>> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/x-mpeg': 'audio/mpeg',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-aac': 'audio/aac',
  'audio/aacp': 'audio/aac',
  'audio/amr-wb': 'audio/amr',
  'audio/opus': 'audio/ogg',
  'application/ogg': 'audio/ogg',
  'application/x-zip-compressed': 'application/zip',
  'application/x-zip': 'application/zip',
  'text/comma-separated-values': 'text/csv',
  'application/csv': 'text/csv',
};

const MIME_EXTENSIONS: Readonly<Record<SupportedChatAttachmentMimeType, readonly [string, ...string[]]>> = {
  'image/jpeg': ['jpg', 'jpeg', 'jpe'],
  'image/png': ['png'],
  'image/webp': ['webp'],
  'image/gif': ['gif'],
  'audio/ogg': ['ogg', 'oga', 'opus'],
  'audio/mpeg': ['mp3', 'mpeg'],
  'audio/mp4': ['m4a', 'mp4'],
  'audio/wav': ['wav'],
  'audio/aac': ['aac'],
  'audio/amr': ['amr'],
  'video/mp4': ['mp4', 'm4v'],
  'video/webm': ['webm'],
  'application/pdf': ['pdf'],
  'application/msword': ['doc'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.ms-excel': ['xls'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.ms-powerpoint': ['ppt'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
  'text/plain': ['txt', 'log'],
  'text/csv': ['csv'],
  'application/zip': ['zip'],
};

const INLINE_SAFE_MIME_SET = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/aac',
  'audio/amr',
  'video/mp4',
  'video/webm',
  'application/pdf',
]);

const OLE2_MIMES = new Set<SupportedChatAttachmentMimeType>([
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
]);

const AUDIO_MP4_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ']);

const DISALLOWED_TEXT_EXTENSIONS = new Set([
  'html', 'htm', 'xhtml', 'svg', 'svgz', 'xml', 'js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx',
  'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1', 'vbs', 'exe', 'dll', 'msi', 'com', 'scr', 'php', 'py', 'rb', 'pl',
]);

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OLE2_SIG = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const EBML_SIG = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const AMR_NB_SIG = Buffer.from('#!AMR\n', 'ascii');
const AMR_WB_SIG = Buffer.from('#!AMR-WB\n', 'ascii');
const OLE2_WORD_MARKER = Buffer.from('WordDocument', 'utf16le');
const OLE2_WORKBOOK_MARKER = Buffer.from('Workbook', 'utf16le');
const OLE2_BOOK_MARKER = Buffer.from('Book\u0000', 'utf16le');
const OLE2_PPT_MARKER = Buffer.from('PowerPoint Document', 'utf16le');

const MAX_FILENAME_LENGTH = 120;

export function normalizeChatAttachmentMimeType(raw?: string | null): SupportedChatAttachmentMimeType | null {
  if (typeof raw !== 'string') return null;
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!base) return null;
  if (SUPPORTED_MIME_SET.has(base)) return base as SupportedChatAttachmentMimeType;
  return MIME_ALIASES[base] ?? null;
}

export function mediaCategoryForMimeType(mimeType: string): ChatAttachmentMediaCategory {
  const normalized = normalizeChatAttachmentMimeType(mimeType) ?? mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('audio/')) return 'audio';
  if (normalized.startsWith('video/')) return 'video';
  return 'document';
}

export function extensionForMimeType(mimeType: string): string | null {
  const normalized = normalizeChatAttachmentMimeType(mimeType);
  if (!normalized) return null;
  return MIME_EXTENSIONS[normalized][0];
}

export function isInlineSafeAttachmentMimeType(mimeType: string): boolean {
  const normalized = normalizeChatAttachmentMimeType(mimeType);
  return normalized !== null && INLINE_SAFE_MIME_SET.has(normalized);
}

/**
 * 按真实字节魔数探测附件 MIME 类型，区分 OOXML、OLE2、音视频容器与宽编码纯文本/CSV。
 */
export function inspectAttachmentBytes(
  bytes: Buffer,
  declaredMime?: string | null,
  declaredFilename?: string | null,
): ChatAttachmentInspectionResult {
  const rawDeclaredBase = typeof declaredMime === 'string'
    ? declaredMime.split(';', 1)[0]?.trim().toLowerCase() ?? ''
    : '';
  const normalizedDeclared = normalizeChatAttachmentMimeType(declaredMime);
  const declaredExt = extractExtension(declaredFilename);

  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    return {
      ok: false,
      mimeType: normalizedDeclared ?? (rawDeclaredBase || null),
      mediaCategory: normalizedDeclared ? mediaCategoryForMimeType(normalizedDeclared) : null,
      extension: normalizedDeclared ? extensionForMimeType(normalizedDeclared) : null,
      filename: sanitizeAttachmentFilename(declaredFilename, normalizedDeclared ?? ''),
      reason: 'EMPTY_FILE',
    };
  }

  if (bytes.length > MAX_CHAT_ATTACHMENT_BYTES) {
    return {
      ok: false,
      mimeType: normalizedDeclared ?? (rawDeclaredBase || null),
      mediaCategory: normalizedDeclared ? mediaCategoryForMimeType(normalizedDeclared) : null,
      extension: normalizedDeclared ? extensionForMimeType(normalizedDeclared) : null,
      filename: sanitizeAttachmentFilename(declaredFilename, normalizedDeclared ?? ''),
      reason: 'FILE_TOO_LARGE',
    };
  }

  const detectedBinary = detectBinaryMimeType(bytes, normalizedDeclared, declaredExt);
  if (detectedBinary) {
    const extension = MIME_EXTENSIONS[detectedBinary][0];
    return {
      ok: true,
      mimeType: detectedBinary,
      mediaCategory: mediaCategoryForMimeType(detectedBinary),
      extension,
      filename: sanitizeAttachmentFilename(declaredFilename, detectedBinary),
    };
  }

  // 未命中二进制魔数时，检查宽编码纯文本/CSV（不允许 NUL 或二进制控制字节）。
  const declaredAllowsText = !rawDeclaredBase
    || rawDeclaredBase === 'application/octet-stream'
    || normalizedDeclared === 'text/plain'
    || normalizedDeclared === 'text/csv';

  if (declaredAllowsText && isSafePlainTextBytes(bytes)) {
    if (normalizedDeclared === 'text/csv' || (declaredExt === 'csv' && normalizedDeclared !== 'text/plain')) {
      return {
        ok: true,
        mimeType: 'text/csv',
        mediaCategory: 'document',
        extension: 'csv',
        filename: sanitizeAttachmentFilename(declaredFilename, 'text/csv'),
      };
    }
    if (
      normalizedDeclared === 'text/plain'
      || declaredExt === 'txt'
      || (!declaredExt && (!rawDeclaredBase || rawDeclaredBase === 'application/octet-stream'))
      || (declaredExt !== null && !DISALLOWED_TEXT_EXTENSIONS.has(declaredExt) && (!rawDeclaredBase || rawDeclaredBase === 'application/octet-stream'))
    ) {
      if (!declaredExt || !DISALLOWED_TEXT_EXTENSIONS.has(declaredExt)) {
        return {
          ok: true,
          mimeType: 'text/plain',
          mediaCategory: 'document',
          extension: 'txt',
          filename: sanitizeAttachmentFilename(declaredFilename, 'text/plain'),
        };
      }
    }
  }

  const reason: ChatAttachmentInspectionFailureReason = normalizedDeclared
    ? 'CONTENT_TYPE_MISMATCH'
    : 'UNSUPPORTED_MEDIA_TYPE';

  return {
    ok: false,
    mimeType: normalizedDeclared ?? (rawDeclaredBase || null),
    mediaCategory: normalizedDeclared ? mediaCategoryForMimeType(normalizedDeclared) : null,
    extension: normalizedDeclared ? extensionForMimeType(normalizedDeclared) : null,
    filename: sanitizeAttachmentFilename(declaredFilename, normalizedDeclared ?? ''),
    reason,
  };
}

/**
 * 保留安全的多语言 Unicode 文件名：移除路径分隔符、控制符、方向覆盖符、引号与前导点；
 * 仅对已知受支持 MIME 补齐兼容扩展名，未知文件绝不强制改成 .jpg。
 */
export function sanitizeAttachmentFilename(
  rawName: string | null | undefined,
  mimeType: string,
  fallbackBase = 'attachment',
): string {
  const cleanFallback = cleanFilenameSegment(fallbackBase) || 'attachment';
  const cleaned = cleanFilenameSegment(rawName ?? '');
  const normalizedMime = normalizeChatAttachmentMimeType(mimeType);
  const canonicalExt = normalizedMime ? MIME_EXTENSIONS[normalizedMime][0] : null;
  const compatibleExts = normalizedMime ? MIME_EXTENSIONS[normalizedMime] : null;

  if (!cleaned) {
    return truncateFilename(cleanFallback, canonicalExt ? `.${canonicalExt}` : '');
  }

  if (!canonicalExt || !compatibleExts) {
    // 未知 MIME：保留原安全文件名（含已有合理扩展名），绝不强制改成 .jpg。
    return truncatePreservingExtension(cleaned);
  }

  const existingExt = extractExtension(cleaned);
  if (existingExt && compatibleExts.includes(existingExt)) {
    return truncatePreservingExtension(cleaned);
  }

  return truncateFilename(cleaned, `.${canonicalExt}`);
}

/**
 * 构造安全的 Content-Disposition 头：
 * 仅受支持的图片/音频/视频/PDF 且 !forceDownload 使用 inline，其余一律强制 attachment，
 * 同时输出 ASCII fallback filename="..." 与 RFC 5987 filename*=UTF-8''...。
 */
export function buildContentDisposition(
  filename: string,
  mimeType: string,
  forceDownload = false,
): string {
  const safeName = sanitizeAttachmentFilename(filename, mimeType);
  const disposition = !forceDownload && isInlineSafeAttachmentMimeType(mimeType) ? 'inline' : 'attachment';
  const asciiFallback = buildAsciiFallbackFilename(safeName, mimeType);
  const encodedUtf8 = encodeRfc5987ValueChars(safeName);
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

function detectBinaryMimeType(
  bytes: Buffer,
  normalizedDeclared: SupportedChatAttachmentMimeType | null,
  declaredExt: string | null,
): SupportedChatAttachmentMimeType | null {
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIG)) {
    return 'image/png';
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6
    && (bytes.subarray(0, 6).equals(Buffer.from('GIF87a', 'ascii'))
      || bytes.subarray(0, 6).equals(Buffer.from('GIF89a', 'ascii')))
  ) {
    return 'image/gif';
  }
  // RIFF container: WEBP / WAVE
  if (bytes.length >= 12 && bytes.subarray(0, 4).equals(Buffer.from('RIFF', 'ascii'))) {
    const riffKind = bytes.subarray(8, 12).toString('ascii');
    if (riffKind === 'WEBP') return 'image/webp';
    if (riffKind === 'WAVE') return 'audio/wav';
  }
  // PDF: %PDF-
  if (bytes.length >= 5 && bytes.subarray(0, 5).equals(Buffer.from('%PDF-', 'ascii'))) {
    return 'application/pdf';
  }
  // OGG: OggS
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from('OggS', 'ascii'))) {
    return 'audio/ogg';
  }
  // AMR: #!AMR\n / #!AMR-WB\n
  if (
    (bytes.length >= AMR_NB_SIG.length && bytes.subarray(0, AMR_NB_SIG.length).equals(AMR_NB_SIG))
    || (bytes.length >= AMR_WB_SIG.length && bytes.subarray(0, AMR_WB_SIG.length).equals(AMR_WB_SIG))
  ) {
    return 'audio/amr';
  }
  // WebM (EBML): 1A 45 DF A3
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(EBML_SIG)) {
    const headerSlice = bytes.subarray(0, Math.min(bytes.length, 256));
    if (
      headerSlice.includes(Buffer.from('webm', 'ascii'))
      || normalizedDeclared === 'video/webm'
      || declaredExt === 'webm'
    ) {
      return 'video/webm';
    }
    return null;
  }
  // ISO BMFF (MP4 / M4A): ftyp at offset 4..8
  if (bytes.length >= 12 && bytes.subarray(4, 8).equals(Buffer.from('ftyp', 'ascii'))) {
    const majorBrand = bytes.subarray(8, 12).toString('ascii');
    if (AUDIO_MP4_BRANDS.has(majorBrand) || normalizedDeclared === 'audio/mp4' || declaredExt === 'm4a') {
      return 'audio/mp4';
    }
    return 'video/mp4';
  }
  // ID3 tag (MP3 or ID3-tagged AAC)
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from('ID3', 'ascii'))) {
    if (normalizedDeclared === 'audio/aac' || declaredExt === 'aac') {
      return 'audio/aac';
    }
    return 'audio/mpeg';
  }
  // ADTS AAC frame sync (FFF0..FFF1 / FFF8..FFF9: layer bits == 00) vs MP3 frame sync (layer bits != 00)
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) {
    if ((bytes[1]! & 0xf6) === 0xf0) {
      return 'audio/aac';
    }
    if ((bytes[1]! & 0x06) !== 0x00) {
      return 'audio/mpeg';
    }
  }
  // OLE2 Compound Document (.doc / .xls / .ppt)
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(OLE2_SIG)) {
    return detectOle2MimeType(bytes, normalizedDeclared, declaredExt);
  }
  // ZIP / OOXML (.docx / .xlsx / .pptx / .zip)
  if (
    bytes.length >= 4
    && bytes[0] === 0x50
    && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04)
      || (bytes[2] === 0x05 && bytes[3] === 0x06)
      || (bytes[2] === 0x07 && bytes[3] === 0x08))
  ) {
    return detectZipOrOoxmlMimeType(bytes);
  }
  return null;
}

function detectOle2MimeType(
  bytes: Buffer,
  normalizedDeclared: SupportedChatAttachmentMimeType | null,
  declaredExt: string | null,
): SupportedChatAttachmentMimeType | null {
  if (bytes.includes(OLE2_WORD_MARKER)) return 'application/msword';
  if (bytes.includes(OLE2_WORKBOOK_MARKER) || bytes.includes(OLE2_BOOK_MARKER)) return 'application/vnd.ms-excel';
  if (bytes.includes(OLE2_PPT_MARKER)) return 'application/vnd.ms-powerpoint';
  if (normalizedDeclared && OLE2_MIMES.has(normalizedDeclared)) return normalizedDeclared;
  if (declaredExt === 'doc') return 'application/msword';
  if (declaredExt === 'xls') return 'application/vnd.ms-excel';
  if (declaredExt === 'ppt') return 'application/vnd.ms-powerpoint';
  return null;
}

function detectZipOrOoxmlMimeType(bytes: Buffer): SupportedChatAttachmentMimeType {
  const entries = readZipEntryNames(bytes);
  let hasContentTypes = false;
  let hasWordDocument = false;
  let hasExcelWorkbook = false;
  let hasPowerPointPresentation = false;
  for (const rawName of entries) {
    const name = rawName.replace(/^\.\/+/u, '').replace(/\\/gu, '/');
    if (name === '[Content_Types].xml') hasContentTypes = true;
    else if (name === 'word/document.xml') hasWordDocument = true;
    else if (name === 'xl/workbook.xml') hasExcelWorkbook = true;
    else if (name === 'ppt/presentation.xml') hasPowerPointPresentation = true;
  }
  if (hasContentTypes) {
    if (hasWordDocument) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (hasExcelWorkbook) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (hasPowerPointPresentation) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  }
  return 'application/zip';
}

function readZipEntryNames(bytes: Buffer): string[] {
  const names: string[] = [];
  const maxEntries = 2048;

  // 优先解析 End of Central Directory (PK\x05\x06) 指向的 Central Directory。
  const eocdSearchStart = Math.max(0, bytes.length - 65557);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= eocdSearchStart; i -= 1) {
    if (
      bytes[i] === 0x50
      && bytes[i + 1] === 0x4b
      && bytes[i + 2] === 0x05
      && bytes[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset >= 0 && eocdOffset + 22 <= bytes.length) {
    const cdSize = bytes.readUInt32LE(eocdOffset + 12);
    const cdOffset = bytes.readUInt32LE(eocdOffset + 16);
    if (cdOffset + cdSize <= bytes.length) {
      let cursor = cdOffset;
      const end = cdOffset + cdSize;
      while (cursor + 46 <= end && names.length < maxEntries) {
        if (
          bytes[cursor] !== 0x50
          || bytes[cursor + 1] !== 0x4b
          || bytes[cursor + 2] !== 0x01
          || bytes[cursor + 3] !== 0x02
        ) {
          break;
        }
        const nameLen = bytes.readUInt16LE(cursor + 28);
        const extraLen = bytes.readUInt16LE(cursor + 30);
        const commentLen = bytes.readUInt16LE(cursor + 32);
        const nameStart = cursor + 46;
        const nextCursor = nameStart + nameLen + extraLen + commentLen;
        if (nextCursor > end || nextCursor <= cursor) break;
        names.push(bytes.subarray(nameStart, nameStart + nameLen).toString('utf8'));
        cursor = nextCursor;
      }
      if (names.length > 0) return names;
    }
  }

  // 回退扫描本地文件头 (PK\x03\x04)，兼容无完整 EOCD 的精简样本或流式 ZIP。
  let offset = 0;
  while (offset + 30 <= bytes.length && names.length < maxEntries) {
    if (
      bytes[offset] !== 0x50
      || bytes[offset + 1] !== 0x4b
      || bytes[offset + 2] !== 0x03
      || bytes[offset + 3] !== 0x04
    ) {
      break;
    }
    const compressedSize = bytes.readUInt32LE(offset + 18);
    const nameLen = bytes.readUInt16LE(offset + 26);
    const extraLen = bytes.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    if (nameStart + nameLen > bytes.length) break;
    names.push(bytes.subarray(nameStart, nameStart + nameLen).toString('utf8'));
    const nextOffset = nameStart + nameLen + extraLen + compressedSize;
    if (nextOffset <= offset || nextOffset > bytes.length) break;
    offset = nextOffset;
  }

  return names;
}

function isSafePlainTextBytes(bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    // 禁止 NUL 字节与非空白控制字符；允许任意高位字节以兼容 UTF-8 / GBK / GB18030 / Latin-1。
    if (byte === 0x00) return false;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c) {
      return false;
    }
  }
  return true;
}

function cleanFilenameSegment(input: string): string {
  const normalized = input.normalize('NFC');
  const segments = normalized.split(/[\\/]+/).filter((part) => part.trim().length > 0);
  const leaf = segments.length > 0 ? segments[segments.length - 1]! : '';
  // 去掉 C0/C1 控制符、Unicode 方向覆盖符与单双引号，保留多语言 Unicode 字符。
  const stripped = leaf
    .replace(/["'\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  return stripped;
}

function extractExtension(filename: string | null | undefined): string | null {
  if (typeof filename !== 'string') return null;
  const cleaned = cleanFilenameSegment(filename);
  const dot = cleaned.lastIndexOf('.');
  if (dot <= 0 || dot === cleaned.length - 1) return null;
  const ext = cleaned.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : null;
}

function truncatePreservingExtension(filename: string): string {
  if (filename.length <= MAX_FILENAME_LENGTH) return filename;
  const ext = extractExtension(filename);
  if (!ext) return sliceUnicodeLength(filename, MAX_FILENAME_LENGTH);
  const suffix = `.${ext}`;
  const base = filename.slice(0, filename.length - suffix.length);
  return truncateFilename(base, suffix);
}

function truncateFilename(base: string, suffix: string): string {
  const maxBaseLength = Math.max(1, MAX_FILENAME_LENGTH - suffix.length);
  const safeBase = sliceUnicodeLength(base, maxBaseLength).replace(/[.\s]+$/, '') || 'attachment';
  return `${safeBase}${suffix}`;
}

function sliceUnicodeLength(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let result = '';
  for (const ch of value) {
    if (result.length + ch.length > maxLength) break;
    result += ch;
  }
  return result;
}

function buildAsciiFallbackFilename(safeName: string, mimeType: string): string {
  const ext = extractExtension(safeName) ?? extensionForMimeType(mimeType);
  const suffix = ext ? `.${ext}` : '';
  const baseSource = ext && safeName.toLowerCase().endsWith(suffix)
    ? safeName.slice(0, safeName.length - suffix.length)
    : safeName;
  const asciiBase = baseSource
    .replace(/[^A-Za-z0-9._ ()-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.\s-]+|[_.\s-]+$/g, '');
  const finalBase = asciiBase || 'attachment';
  return truncateFilename(finalBase, suffix);
}

function encodeRfc5987ValueChars(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
