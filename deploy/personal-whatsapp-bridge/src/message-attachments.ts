export const MESSAGE_ATTACHMENT_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'video/mp4', 'video/webm',
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/mp4', 'audio/aac', 'audio/amr',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain', 'text/csv', 'application/zip',
] as const;

export type MessageAttachmentMimeType = typeof MESSAGE_ATTACHMENT_MIME_TYPES[number];
export type MessageAttachment = { bytes: Buffer; mimeType: MessageAttachmentMimeType; filename: string };

export type InboundMediaKind =
  | 'image'
  | 'audio'
  | 'video'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contact'
  | 'unknown';

export type MissingAttachmentReason =
  | 'MEDIA_DOWNLOAD_FAILED'
  | 'MEDIA_TOO_LARGE'
  | 'MEDIA_TYPE_UNSUPPORTED'
  | 'MEDIA_CONTENT_MISMATCH'
  | 'MEDIA_UNSUPPORTED_MESSAGE_KIND';

export type MissingAttachment = {
  kind: InboundMediaKind;
  declaredMimeType?: string | null;
  filename?: string | null;
  byteLength?: number | null;
  reason: MissingAttachmentReason;
  retryable: boolean;
};

export type InboundAttachmentPayload = {
  filename: string;
  mimeType: MessageAttachmentMimeType;
  declaredMimeType?: string | null;
  byteLength: number;
  contentBase64: string;
};

export const MAX_MESSAGE_ATTACHMENTS = 3;
export const MAX_MESSAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES = 20 * 1024 * 1024;

const supportedTypes = new Set<string>(MESSAGE_ATTACHMENT_MIME_TYPES);
const maxBase64Length = Math.ceil(MAX_MESSAGE_ATTACHMENT_BYTES / 3) * 4;
const safeBase64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const MIME_ALIASES: Record<string, MessageAttachmentMimeType> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/x-mpeg': 'audio/mpeg',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/x-aac': 'audio/aac',
  'audio/aacp': 'audio/aac',
  'audio/amr-wb': 'audio/amr',
  'audio/opus': 'audio/ogg',
  'application/x-zip-compressed': 'application/zip',
  'application/x-zip': 'application/zip',
  'application/csv': 'text/csv',
  'text/comma-separated-values': 'text/csv',
};

const GENERIC_DECLARED_MIMES = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/unknown',
  'application/download',
]);

const MIME_EXTENSIONS: Record<MessageAttachmentMimeType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/zip': 'zip',
};

const EXTENSION_TO_MIME: Record<string, MessageAttachmentMimeType> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  amr: 'audio/amr',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
};

const OOXML_MIMES = new Set<MessageAttachmentMimeType>([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

const OLE2_MIMES = new Set<MessageAttachmentMimeType>([
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
]);

export function attachmentExtension(mimeType: MessageAttachmentMimeType): string {
  return MIME_EXTENSIONS[mimeType];
}

export function rawMimeBase(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const base = value.split(';', 1)[0]?.trim().toLowerCase();
  return base || undefined;
}

export function normalizeMimeType(value: unknown): MessageAttachmentMimeType | undefined {
  const base = rawMimeBase(value);
  if (!base) return undefined;
  if (supportedTypes.has(base)) return base as MessageAttachmentMimeType;
  return MIME_ALIASES[base];
}

export function isImageAttachment(attachment: Pick<MessageAttachment, 'mimeType'>) {
  return attachment.mimeType.startsWith('image/') && attachment.mimeType !== 'image/gif';
}

export function isVideoAttachment(attachment: Pick<MessageAttachment, 'mimeType'>) {
  return attachment.mimeType.startsWith('video/');
}

export function isAudioAttachment(attachment: Pick<MessageAttachment, 'mimeType'>) {
  return attachment.mimeType.startsWith('audio/');
}

/**
 * Sanitize an inbound filename while preserving multilingual Unicode characters
 * (Chinese, Spanish, German, etc.). Strips path separators, traversal segments,
 * control/BiDi characters, and leading dots.
 */
export function sanitizeFilename(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const segments = value.replace(/\\/g, '/').split('/').filter((segment) => segment.trim().length > 0);
  const candidate = segments[segments.length - 1] ?? '';
  let cleaned = candidate
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\\/]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return undefined;
  if (cleaned.length > 120) {
    const dotIndex = cleaned.lastIndexOf('.');
    if (dotIndex > 0 && cleaned.length - dotIndex <= 16) {
      const ext = cleaned.slice(dotIndex);
      const stem = cleaned.slice(0, 120 - ext.length).trim();
      cleaned = stem ? `${stem}${ext}` : cleaned.slice(0, 120);
    } else {
      cleaned = cleaned.slice(0, 120).trim();
    }
  }
  return cleaned || undefined;
}

function safeOutboundFilename(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const filename = value.trim();
  if (
    !filename
    || filename.length > 120
    || filename.startsWith('.')
    || /[\\/\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(filename)
  ) {
    return undefined;
  }
  return filename;
}

export function parseMessageAttachments(attachmentsInput?: unknown): MessageAttachment[] {
  const raw = attachmentsInput === undefined ? [] : attachmentsInput;
  if (!Array.isArray(raw) || raw.length > MAX_MESSAGE_ATTACHMENTS) throw new Error('too many attachments');
  let totalBytes = 0;
  return raw.map((input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid attachment');
    const value = input as Record<string, unknown>;
    const mimeType = normalizeMimeType(value.mimeType);
    const filename = safeOutboundFilename(value.filename);
    const dataBase64 = typeof value.dataBase64 === 'string'
      ? value.dataBase64
      : typeof value.contentBase64 === 'string'
        ? value.contentBase64
        : undefined;
    if (!mimeType || !filename || !dataBase64 || dataBase64.length > maxBase64Length || !safeBase64.test(dataBase64)) {
      throw new Error('invalid attachment');
    }
    const bytes = Buffer.from(dataBase64, 'base64');
    if (
      !bytes.length
      || bytes.length > MAX_MESSAGE_ATTACHMENT_BYTES
      || bytes.toString('base64') !== dataBase64
      || !hasExpectedSignature(bytes, mimeType)
    ) {
      throw new Error('invalid attachment');
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES) throw new Error('attachment total too large');
    return { bytes, mimeType, filename };
  });
}

function filenameExtension(filename?: string | null): string | undefined {
  if (!filename) return undefined;
  const dot = filename.lastIndexOf('.');
  if (dot <= 0 || dot === filename.length - 1) return undefined;
  return filename.slice(dot + 1).toLowerCase();
}

function isZipBuffer(bytes: Buffer): boolean {
  if (bytes.length < 4) return false;
  return bytes[0] === 0x50 && bytes[1] === 0x4b && (
    (bytes[2] === 0x03 && bytes[3] === 0x04)
    || (bytes[2] === 0x05 && bytes[3] === 0x06)
    || (bytes[2] === 0x07 && bytes[3] === 0x08)
  );
}

/**
 * Inspect ZIP entry names without decompressing any entry data (zip-bomb safe).
 * Prefers the Central Directory (handles data descriptors), with local file header fallback.
 */
function listZipEntryNames(bytes: Buffer, maxEntries = 512): string[] {
  const names: string[] = [];
  // 1. Locate End of Central Directory (EOCD): PK\x05\x06 within last 65557 bytes.
  const searchStart = Math.max(0, bytes.length - 65557);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= searchStart; i -= 1) {
    if (
      bytes[i] === 0x50 && bytes[i + 1] === 0x4b
      && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset >= 0) {
    const cdSize = bytes.readUInt32LE(eocdOffset + 12);
    const cdOffset = bytes.readUInt32LE(eocdOffset + 16);
    if (cdOffset < bytes.length && cdSize > 0) {
      let cursor = cdOffset;
      const limit = Math.min(bytes.length, cdOffset + cdSize);
      while (cursor + 46 <= limit && names.length < maxEntries) {
        if (
          bytes[cursor] !== 0x50 || bytes[cursor + 1] !== 0x4b
          || bytes[cursor + 2] !== 0x01 || bytes[cursor + 3] !== 0x02
        ) {
          break;
        }
        const nameLen = bytes.readUInt16LE(cursor + 28);
        const extraLen = bytes.readUInt16LE(cursor + 30);
        const commentLen = bytes.readUInt16LE(cursor + 32);
        const nameEnd = cursor + 46 + nameLen;
        if (nameEnd > limit) break;
        names.push(bytes.subarray(cursor + 46, nameEnd).toString('utf8'));
        cursor = nameEnd + extraLen + commentLen;
      }
      if (names.length > 0) return names;
    }
  }

  // 2. Fallback: walk local file headers PK\x03\x04.
  let cursor = 0;
  while (cursor + 30 <= bytes.length && names.length < maxEntries) {
    if (
      bytes[cursor] !== 0x50 || bytes[cursor + 1] !== 0x4b
      || bytes[cursor + 2] !== 0x03 || bytes[cursor + 3] !== 0x04
    ) {
      break;
    }
    const flags = bytes.readUInt16LE(cursor + 6);
    const compressedSize = bytes.readUInt32LE(cursor + 18);
    const nameLen = bytes.readUInt16LE(cursor + 26);
    const extraLen = bytes.readUInt16LE(cursor + 28);
    const nameEnd = cursor + 30 + nameLen;
    if (nameEnd > bytes.length) break;
    names.push(bytes.subarray(cursor + 30, nameEnd).toString('utf8'));
    if ((flags & 0x08) !== 0) break; // data descriptor used without EOCD; cannot reliably skip
    const next = nameEnd + extraLen + compressedSize;
    if (next <= cursor) break;
    cursor = next;
  }
  return names;
}

function detectZipBasedMimeType(bytes: Buffer): MessageAttachmentMimeType {
  // OOXML packages must start with ZIP local file header PK\x03\x04 and contain
  // both [Content_Types].xml and the exact primary document entry.
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    return 'application/zip';
  }
  const entries = listZipEntryNames(bytes);
  let hasContentTypes = false;
  let hasWordDocument = false;
  let hasXlWorkbook = false;
  let hasPptPresentation = false;
  for (const name of entries) {
    const normalized = name.replace(/\\/g, '/').toLowerCase();
    if (normalized === '[content_types].xml') hasContentTypes = true;
    else if (normalized === 'word/document.xml') hasWordDocument = true;
    else if (normalized === 'xl/workbook.xml') hasXlWorkbook = true;
    else if (normalized === 'ppt/presentation.xml') hasPptPresentation = true;
  }
  if (!hasContentTypes) {
    return 'application/zip';
  }
  if (hasWordDocument && !hasXlWorkbook && !hasPptPresentation) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (hasXlWorkbook && !hasWordDocument && !hasPptPresentation) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  if (hasPptPresentation && !hasWordDocument && !hasXlWorkbook) {
    return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  }
  return 'application/zip';
}

function isOle2Buffer(bytes: Buffer): boolean {
  return bytes.length >= 8
    && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0
    && bytes[4] === 0xa1 && bytes[5] === 0xb1 && bytes[6] === 0x1a && bytes[7] === 0xe1;
}

function detectOle2MimeType(
  bytes: Buffer,
  declaredMimeType?: MessageAttachmentMimeType,
  filename?: string | null,
): MessageAttachmentMimeType {
  if (declaredMimeType && OLE2_MIMES.has(declaredMimeType)) return declaredMimeType;
  const ext = filenameExtension(filename);
  if (ext === 'doc') return 'application/msword';
  if (ext === 'xls') return 'application/vnd.ms-excel';
  if (ext === 'ppt') return 'application/vnd.ms-powerpoint';
  // Check UTF-16LE OLE directory stream names in header/directory region.
  const scanSlice = bytes.subarray(0, Math.min(bytes.length, 65536));
  if (scanSlice.includes(Buffer.from('WordDocument', 'utf16le'))) return 'application/msword';
  if (scanSlice.includes(Buffer.from('Workbook', 'utf16le')) || scanSlice.includes(Buffer.from('Book', 'utf16le'))) {
    return 'application/vnd.ms-excel';
  }
  if (scanSlice.includes(Buffer.from('PowerPoint Document', 'utf16le'))) return 'application/vnd.ms-powerpoint';
  return 'application/msword';
}

function hasKnownBinaryHeader(bytes: Buffer): boolean {
  if (bytes.length < 2) return false;
  // ELF
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return true;
  // Mach-O
  if (
    bytes.length >= 4 && (
      (bytes[0] === 0xfe && bytes[1] === 0xed && bytes[2] === 0xfa && (bytes[3] === 0xce || bytes[3] === 0xcf))
      || ((bytes[0] === 0xce || bytes[0] === 0xcf) && bytes[1] === 0xfa && bytes[2] === 0xed && bytes[3] === 0xfe)
      || (bytes[0] === 0xca && bytes[1] === 0xfe && bytes[2] === 0xba && bytes[3] === 0xbe)
    )
  ) return true;
  // GZIP / 7z / RAR / BZIP2 / XZ / ZSTD
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return true;
  if (bytes.length >= 6 && bytes[0] === 0x37 && bytes[1] === 0x7a && bytes[2] === 0xbc && bytes[3] === 0xaf && bytes[4] === 0x27 && bytes[5] === 0x1c) return true;
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x61 && bytes[2] === 0x72 && bytes[3] === 0x21) return true;
  if (bytes.length >= 3 && bytes[0] === 0x42 && bytes[1] === 0x5a && bytes[2] === 0x68) return true;
  if (bytes.length >= 6 && bytes[0] === 0xfd && bytes[1] === 0x37 && bytes[2] === 0x7a && bytes[3] === 0x58 && bytes[4] === 0x5a && bytes[5] === 0x00) return true;
  if (bytes.length >= 4 && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd) return true;
  // SQLite
  if (bytes.length >= 16 && bytes.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) return true;
  // Windows PE / DOS MZ header with PE pointer or binary control bytes nearby
  if (bytes.length >= 64 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    const peOffset = bytes.readUInt32LE(60);
    if (peOffset >= 64 && peOffset + 4 <= bytes.length && bytes.subarray(peOffset, peOffset + 4).equals(Buffer.from('PE\0\0'))) {
      return true;
    }
  }
  return false;
}

/**
 * Relaxed text detection for TXT / CSV: accepts UTF-8, Latin-1/ISO-8859-1,
 * Windows-1252, GBK, Shift-JIS, etc. Rejects NUL bytes, known binary headers,
 * and excessive non-whitespace C0 control characters.
 */
export function isLikelyTextBuffer(bytes: Buffer): boolean {
  if (!bytes.length) return false;
  if (bytes.includes(0x00)) return false;
  if (hasKnownBinaryHeader(bytes)) return false;
  const sampleLen = Math.min(bytes.length, 8192);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const b = bytes[i];
    // Allow TAB (0x09), LF (0x0A), CR (0x0D), printable ASCII (0x20..0x7E), and high bytes (0x80..0xFF).
    if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b === 0x7f) {
      controlCount += 1;
    }
  }
  if (sampleLen <= 64 && controlCount > 0) return false;
  return controlCount / sampleLen <= 0.01;
}

function isAdtsAac(bytes: Buffer): boolean {
  // ADTS frame sync: 12 bits of 1 (0xFFF), MPEG version (0 or 1), layer = 00.
  return bytes.length >= 7 && bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0;
}

function isAdifAac(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from('ADIF'));
}

function isMpegAudio(bytes: Buffer): boolean {
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from('ID3'))) return true;
  // MPEG frame sync: 11 bits of 1 (0xFFE0), MPEG version != 01 (reserved), layer != 00 (00 is ADTS AAC).
  return bytes.length >= 4
    && bytes[0] === 0xff
    && (bytes[1] & 0xe0) === 0xe0
    && (bytes[1] & 0x18) !== 0x08
    && (bytes[1] & 0x06) !== 0x00;
}

export function detectMimeTypeFromBytes(
  bytes: Buffer,
  options: {
    declaredMimeType?: string | null;
    filename?: string | null;
    mediaKind?: InboundMediaKind;
  } = {},
): MessageAttachmentMimeType | undefined {
  if (!bytes.length) return undefined;
  const declaredNormalized = normalizeMimeType(options.declaredMimeType);
  const ext = filenameExtension(options.filename);

  // Images
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 12 && bytes.subarray(0, 4).equals(Buffer.from('RIFF')) && bytes.subarray(8, 12).equals(Buffer.from('WEBP'))) return 'image/webp';
  if (bytes.length >= 6 && (bytes.subarray(0, 6).equals(Buffer.from('GIF87a')) || bytes.subarray(0, 6).equals(Buffer.from('GIF89a')))) return 'image/gif';

  // Audio / Video container signatures
  if (bytes.length >= 12 && bytes.subarray(0, 4).equals(Buffer.from('RIFF')) && bytes.subarray(8, 12).equals(Buffer.from('WAVE'))) return 'audio/wav';
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from('OggS'))) return 'audio/ogg';
  if (
    (bytes.length >= 6 && bytes.subarray(0, 6).equals(Buffer.from('#!AMR\n')))
    || (bytes.length >= 9 && bytes.subarray(0, 9).equals(Buffer.from('#!AMR-WB\n')))
  ) {
    return 'audio/amr';
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'video/webm';
  if (bytes.length >= 12 && bytes.subarray(4, 8).equals(Buffer.from('ftyp'))) {
    const brand = bytes.subarray(8, 12).toString('ascii');
    if (brand === 'M4A ' || brand === 'M4B ' || brand === 'M4P ' || brand === 'mp4a') {
      return 'audio/mp4';
    }
    if (declaredNormalized === 'audio/mp4' || options.mediaKind === 'audio' || ext === 'm4a') {
      return 'audio/mp4';
    }
    return 'video/mp4';
  }
  if (isAdifAac(bytes) || isAdtsAac(bytes)) return 'audio/aac';
  if (isMpegAudio(bytes)) return 'audio/mpeg';

  // Documents & archives
  if (bytes.length >= 5 && bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) return 'application/pdf';
  if (isOle2Buffer(bytes)) return detectOle2MimeType(bytes, declaredNormalized, options.filename);
  if (isZipBuffer(bytes)) return detectZipBasedMimeType(bytes);

  // Relaxed text / CSV (last, after ruling out all binary formats)
  if (isLikelyTextBuffer(bytes)) {
    if (declaredNormalized === 'text/csv' || ext === 'csv') return 'text/csv';
    return 'text/plain';
  }

  return undefined;
}

export function hasExpectedSignature(bytes: Buffer, mimeType: MessageAttachmentMimeType): boolean {
  const detected = detectMimeTypeFromBytes(bytes, { declaredMimeType: mimeType });
  if (!detected) return false;
  if (detected === mimeType) return true;
  // Allow audio/mp4 <-> video/mp4 when container is generic MP4 ftyp and caller explicitly requested one.
  if (
    (mimeType === 'audio/mp4' || mimeType === 'video/mp4')
    && (detected === 'audio/mp4' || detected === 'video/mp4')
    && bytes.length >= 12
    && bytes.subarray(4, 8).equals(Buffer.from('ftyp'))
  ) {
    return true;
  }
  // Allow text/plain vs text/csv interchangeability when bytes are valid text.
  if ((mimeType === 'text/plain' || mimeType === 'text/csv') && (detected === 'text/plain' || detected === 'text/csv')) {
    return true;
  }
  return false;
}

function mimeFamily(mimeType: MessageAttachmentMimeType): string {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType === 'text/plain' || mimeType === 'text/csv') return 'text';
  if (mimeType === 'application/pdf') return 'pdf';
  if (OOXML_MIMES.has(mimeType)) return 'ooxml';
  if (OLE2_MIMES.has(mimeType)) return 'ole2';
  if (mimeType === 'application/zip') return 'zip';
  return mimeType;
}

function isCompatibleDeclaredAndDetected(
  declaredBase: string | undefined,
  declaredNormalized: MessageAttachmentMimeType | undefined,
  detected: MessageAttachmentMimeType,
): boolean {
  if (!declaredBase || GENERIC_DECLARED_MIMES.has(declaredBase)) return true;
  if (!declaredNormalized) {
    // Unknown/unsupported declared MIME (e.g. application/x-pdf or custom vendor type):
    // accept only if top-level media family doesn't starkly contradict (e.g., declared image/* vs detected pdf).
    if (declaredBase.startsWith('image/')) return detected.startsWith('image/');
    if (declaredBase.startsWith('audio/')) return detected.startsWith('audio/') || detected === 'video/mp4';
    if (declaredBase.startsWith('video/')) return detected.startsWith('video/') || detected === 'audio/mp4';
    if (declaredBase.startsWith('text/')) return detected === 'text/plain' || detected === 'text/csv';
    return true;
  }
  if (declaredNormalized === detected) return true;
  // ZIP declared for OOXML (common when clients sniff ZIP first) is safe to upgrade to OOXML.
  if (declaredNormalized === 'application/zip' && OOXML_MIMES.has(detected)) return true;
  // Conversely, declared OOXML (e.g. xlsx) that turns out to be plain zip without xl/ is a mismatch!
  if (OOXML_MIMES.has(declaredNormalized) && !OOXML_MIMES.has(detected)) return false;
  if (OOXML_MIMES.has(declaredNormalized) && OOXML_MIMES.has(detected) && declaredNormalized !== detected) return false;
  // MP4 container may carry audio or video.
  if ((declaredNormalized === 'audio/mp4' && detected === 'video/mp4') || (declaredNormalized === 'video/mp4' && detected === 'audio/mp4')) {
    return true;
  }
  return mimeFamily(declaredNormalized) === mimeFamily(detected);
}

function isCompatibleFilenameAndDetected(
  filename: string | undefined,
  detected: MessageAttachmentMimeType,
): boolean {
  const ext = filenameExtension(filename);
  if (!ext) return true;
  const expectedByExt = EXTENSION_TO_MIME[ext];
  if (!expectedByExt) return true;
  if (expectedByExt === detected) return true;
  if (expectedByExt === 'application/zip' && OOXML_MIMES.has(detected)) return true;
  if (OOXML_MIMES.has(expectedByExt) && expectedByExt !== detected) return false;
  if ((expectedByExt === 'audio/mp4' && detected === 'video/mp4') || (expectedByExt === 'video/mp4' && detected === 'audio/mp4')) {
    return true;
  }
  return mimeFamily(expectedByExt) === mimeFamily(detected);
}

export type InboundMediaInspectionResult =
  | { ok: true; attachment: InboundAttachmentPayload }
  | { ok: false; missing: MissingAttachment };

export function inspectInboundMediaBuffer(
  bytes: Buffer,
  meta: {
    kind: InboundMediaKind;
    declaredMimeType?: string | null;
    filename?: string | null;
    messageId: string;
  },
): InboundMediaInspectionResult {
  const declaredBase = rawMimeBase(meta.declaredMimeType);
  const declaredNormalized = normalizeMimeType(meta.declaredMimeType);
  const sanitizedName = sanitizeFilename(meta.filename);

  if (!bytes.length) {
    return {
      ok: false,
      missing: {
        kind: meta.kind,
        declaredMimeType: declaredBase ?? null,
        filename: sanitizedName ?? null,
        byteLength: 0,
        reason: 'MEDIA_DOWNLOAD_FAILED',
        retryable: true,
      },
    };
  }

  if (bytes.length > MAX_MESSAGE_ATTACHMENT_BYTES) {
    return {
      ok: false,
      missing: {
        kind: meta.kind,
        declaredMimeType: declaredBase ?? null,
        filename: sanitizedName ?? null,
        byteLength: bytes.length,
        reason: 'MEDIA_TOO_LARGE',
        retryable: false,
      },
    };
  }

  const detected = detectMimeTypeFromBytes(bytes, {
    declaredMimeType: declaredBase,
    filename: sanitizedName,
    mediaKind: meta.kind,
  });

  if (!detected) {
    const ext = filenameExtension(sanitizedName);
    const declaredLooksSupported = Boolean(declaredNormalized || (ext && EXTENSION_TO_MIME[ext]));
    return {
      ok: false,
      missing: {
        kind: meta.kind,
        declaredMimeType: declaredBase ?? null,
        filename: sanitizedName ?? null,
        byteLength: bytes.length,
        reason: declaredLooksSupported ? 'MEDIA_CONTENT_MISMATCH' : 'MEDIA_TYPE_UNSUPPORTED',
        retryable: false,
      },
    };
  }

  if (
    !isCompatibleDeclaredAndDetected(declaredBase, declaredNormalized, detected)
    || !isCompatibleFilenameAndDetected(sanitizedName, detected)
  ) {
    return {
      ok: false,
      missing: {
        kind: meta.kind,
        declaredMimeType: declaredBase ?? null,
        filename: sanitizedName ?? null,
        byteLength: bytes.length,
        reason: 'MEDIA_CONTENT_MISMATCH',
        retryable: false,
      },
    };
  }

  const safeId = meta.messageId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'media';
  const finalFilename = sanitizedName ?? `whatsapp-${safeId}.${attachmentExtension(detected)}`;

  return {
    ok: true,
    attachment: {
      filename: finalFilename,
      mimeType: detected,
      declaredMimeType: declaredBase ?? null,
      byteLength: bytes.length,
      contentBase64: bytes.toString('base64'),
    },
  };
}
