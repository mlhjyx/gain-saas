export const MESSAGE_ATTACHMENT_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'video/mp4', 'video/webm',
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/mp4',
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

export const MAX_MESSAGE_ATTACHMENTS = 3;
export const MAX_MESSAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES = 20 * 1024 * 1024;

const supportedTypes = new Set<string>(MESSAGE_ATTACHMENT_MIME_TYPES);
const maxBase64Length = Math.ceil(MAX_MESSAGE_ATTACHMENT_BYTES / 3) * 4;
const safeBase64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function parseMessageAttachments(attachmentsInput?: unknown): MessageAttachment[] {
  const raw = attachmentsInput === undefined ? [] : attachmentsInput;
  if (!Array.isArray(raw) || raw.length > MAX_MESSAGE_ATTACHMENTS) throw new Error('too many attachments');
  let totalBytes = 0;
  return raw.map((input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid attachment');
    const value = input as Record<string, unknown>;
    const mimeType = normalizeMimeType(value.mimeType);
    const filename = safeFilename(value.filename);
    const dataBase64 = value.dataBase64;
    if (!mimeType || !filename || typeof dataBase64 !== 'string' || !dataBase64 || dataBase64.length > maxBase64Length || !safeBase64.test(dataBase64)) throw new Error('invalid attachment');
    const bytes = Buffer.from(dataBase64, 'base64');
    if (!bytes.length || bytes.length > MAX_MESSAGE_ATTACHMENT_BYTES || bytes.toString('base64') !== dataBase64 || !hasExpectedSignature(bytes, mimeType)) throw new Error('invalid attachment');
    totalBytes += bytes.length;
    if (totalBytes > MAX_MESSAGE_ATTACHMENTS_TOTAL_BYTES) throw new Error('attachment total too large');
    return { bytes, mimeType, filename };
  });
}

export function normalizeMimeType(value: unknown): MessageAttachmentMimeType | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.split(';', 1)[0]?.trim().toLowerCase();
  return normalized && supportedTypes.has(normalized) ? normalized as MessageAttachmentMimeType : undefined;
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

function safeFilename(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const filename = value.trim();
  if (!filename || filename.length > 120 || filename.startsWith('.') || /[\\/\u0000-\u001f]/.test(filename)) return undefined;
  return filename;
}

function hasExpectedSignature(bytes: Buffer, mimeType: MessageAttachmentMimeType) {
  if (mimeType === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mimeType === 'image/png') return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mimeType === 'image/webp') return bytes.length >= 12 && bytes.subarray(0, 4).equals(Buffer.from('RIFF')) && bytes.subarray(8, 12).equals(Buffer.from('WEBP'));
  if (mimeType === 'image/gif') return bytes.length >= 6 && (bytes.subarray(0, 6).equals(Buffer.from('GIF87a')) || bytes.subarray(0, 6).equals(Buffer.from('GIF89a')));
  if (mimeType === 'video/mp4' || mimeType === 'audio/mp4') return bytes.length >= 12 && bytes.subarray(4, 8).equals(Buffer.from('ftyp'));
  if (mimeType === 'video/webm') return bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (mimeType === 'audio/ogg') return bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from('OggS'));
  if (mimeType === 'audio/wav') return bytes.length >= 12 && bytes.subarray(0, 4).equals(Buffer.from('RIFF')) && bytes.subarray(8, 12).equals(Buffer.from('WAVE'));
  if (mimeType === 'audio/mpeg') return bytes.length >= 2 && (bytes.subarray(0, 3).equals(Buffer.from('ID3')) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0));
  if (mimeType === 'application/pdf') return bytes.length >= 5 && bytes.subarray(0, 5).equals(Buffer.from('%PDF-'));
  if (mimeType === 'text/plain' || mimeType === 'text/csv') return !bytes.includes(0) && Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
  if (mimeType === 'application/msword' || mimeType === 'application/vnd.ms-excel' || mimeType === 'application/vnd.ms-powerpoint') {
    return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
  }
  return bytes.length >= 4 && bytes.subarray(0, 2).equals(Buffer.from('PK'));
}
