import type {
  ChatAttachmentMediaCategory,
  ChatAttachmentView,
  ChatConversationView,
  ChatDeliveryItemView,
  ChatManualNoteView,
  ChatMessageView,
} from '#/api/channels';
import type { PurchaseQuoteStatus } from '#/api/purchases';

export const CHAT_MAX_ATTACHMENTS = 3;
export const CHAT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const CHAT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;

export interface PendingChatAttachment {
  id: string;
  filename: string;
  mimeType: string;
  category: ChatAttachmentMediaCategory;
  size: number;
  dataBase64: string;
}

export interface RejectedChatAttachment {
  id: string;
  filename: string;
  size: number;
  mimeType: string;
  reason: string;
}

export const SUPPORTED_CHAT_MIME_TYPES = new Set<string>([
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
]);

export const SUPPORTED_QUOTE_MIME_TYPES = new Set<string>([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
]);

const MIME_ALIAS_MAP: Record<string, string> = {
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

const EXT_TO_MIME_MAP: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  aac: 'audio/aac',
  amr: 'audio/amr',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
};

export const CHAT_FILE_ACCEPT = [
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
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.txt',
  '.csv',
  '.zip',
  '.ogg',
  '.opus',
  '.mp3',
  '.m4a',
  '.wav',
  '.aac',
  '.amr',
  '.mp4',
  '.webm',
].join(',');

export const QUOTE_FILE_ACCEPT = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.txt',
  '.csv',
].join(',');

export function resolveFileMimeType(file: File): string {
  const raw = (file.type || '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (raw && raw !== 'application/octet-stream') {
    return MIME_ALIAS_MAP[raw] ?? raw;
  }
  const dot = file.name.lastIndexOf('.');
  if (dot > 0 && dot < file.name.length - 1) {
    const ext = file.name.slice(dot + 1).toLowerCase();
    if (EXT_TO_MIME_MAP[ext]) return EXT_TO_MIME_MAP[ext]!;
  }
  return raw;
}

export function mediaCategoryOf(mimeType: string | null | undefined, explicit?: ChatAttachmentMediaCategory): ChatAttachmentMediaCategory {
  if (explicit && explicit !== 'unknown') return explicit;
  const lower = (mimeType ?? '').toLowerCase();
  if (lower.startsWith('image/') || lower === 'image') return 'image';
  if (lower.startsWith('audio/') || lower === 'audio') return 'audio';
  if (lower.startsWith('video/') || lower === 'video') return 'video';
  if (lower) return 'document';
  return 'unknown';
}

export function mediaCategoryLabel(category: string | null | undefined): string {
  switch (category) {
    case 'image': return '图片';
    case 'audio': return '语音/音频';
    case 'video': return '视频';
    case 'document': return '文件';
    case 'sticker': return '贴纸';
    case 'location': return '位置';
    case 'contact': return '名片';
    default: return '附件';
  }
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '大小未知';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export async function fileToBase64(file: File): Promise<string> {
  const buffer = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < buffer.length; i += 0x8000) {
    binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export async function evaluateAttachmentsAppend(
  existing: PendingChatAttachment[],
  incoming: File[],
  options: { allowedMimes?: Set<string> } = {},
): Promise<{ accepted: PendingChatAttachment[]; rejected: RejectedChatAttachment[] }> {
  const allowed = options.allowedMimes ?? SUPPORTED_CHAT_MIME_TYPES;
  const accepted: PendingChatAttachment[] = [];
  const rejected: RejectedChatAttachment[] = [];
  let count = existing.length;
  let totalBytes = existing.reduce((sum, item) => sum + item.size, 0);

  for (const file of incoming) {
    const resolvedMime = resolveFileMimeType(file);
    if (file.size === 0) {
      rejected.push({
        id: crypto.randomUUID(),
        filename: file.name,
        size: file.size,
        mimeType: resolvedMime || '未知',
        reason: '文件为空（0 字节），无法发送',
      });
      continue;
    }
    if (!resolvedMime || !allowed.has(resolvedMime)) {
      rejected.push({
        id: crypto.randomUUID(),
        filename: file.name,
        size: file.size,
        mimeType: resolvedMime || '未知格式',
        reason: `不支持的文件格式（${resolvedMime || '无法识别扩展名'}）`,
      });
      continue;
    }
    if (file.size > CHAT_MAX_FILE_BYTES) {
      rejected.push({
        id: crypto.randomUUID(),
        filename: file.name,
        size: file.size,
        mimeType: resolvedMime,
        reason: `单件超出 10 MiB 上限（当前 ${formatBytes(file.size)}）`,
      });
      continue;
    }
    if (count >= CHAT_MAX_ATTACHMENTS) {
      rejected.push({
        id: crypto.randomUUID(),
        filename: file.name,
        size: file.size,
        mimeType: resolvedMime,
        reason: `超出单次最多 ${CHAT_MAX_ATTACHMENTS} 件附件上限`,
      });
      continue;
    }
    if (totalBytes + file.size > CHAT_MAX_TOTAL_BYTES) {
      rejected.push({
        id: crypto.randomUUID(),
        filename: file.name,
        size: file.size,
        mimeType: resolvedMime,
        reason: `加入后总大小超过 20 MiB 上限（当前已选 ${formatBytes(totalBytes)}）`,
      });
      continue;
    }

    let dataBase64: string;
    try {
      dataBase64 = await fileToBase64(file);
    } catch {
      rejected.push({
        id: crypto.randomUUID(),
        filename: file.name,
        size: file.size,
        mimeType: resolvedMime,
        reason: '文件读取失败，请检查原文件后重新选择',
      });
      continue;
    }
    accepted.push({
      id: crypto.randomUUID(),
      filename: file.name,
      mimeType: resolvedMime,
      category: mediaCategoryOf(resolvedMime),
      size: file.size,
      dataBase64,
    });
    count += 1;
    totalBytes += file.size;
  }

  return { accepted, rejected };
}

/**
 * 沿用服务端按当前成员权限解析的买方标题，避免未核实昵称覆盖已确认身份。
 */
export function peerDisplayTitle(conv: ChatConversationView): string {
  return (
    conv.peer?.title?.trim() ||
    conv.peer?.pushName?.trim() ||
    conv.peer?.maskedIdentifier?.trim() ||
    conv.peer?.stableShortCode?.trim() ||
    conv.channelDisplayName?.trim() ||
    'WhatsApp 会话'
  );
}

/**
 * 关联公司名（作为主标题下方的次级小字展示，严格去重避免与主标题重复）。
 */
export function peerCompanyLabel(conv: ChatConversationView): string {
  const company = conv.peer?.companyName?.trim() || '';
  if (!company) return '';
  const primary = peerDisplayTitle(conv).trim().toLowerCase();
  return company.toLowerCase() === primary ? '' : company;
}

/**
 * 副标题优先级：优先关联公司名，其次脱敏标识或短号，均与主标题去重。
 */
export function peerSubLabel(conv: ChatConversationView): string {
  const primary = peerDisplayTitle(conv).trim().toLowerCase();
  const company = peerCompanyLabel(conv);
  if (company) return company;
  const masked = conv.peer?.maskedIdentifier?.trim() || '';
  if (masked && masked.toLowerCase() !== primary) return masked;
  const shortCode = conv.peer?.stableShortCode?.trim() || '';
  if (shortCode && shortCode.toLowerCase() !== primary) return shortCode;
  return '';
}

export function messageTimestamp(message: ChatMessageView): string {
  return message.sentAt ?? message.createdAt;
}

export function messageDeliveryStatus(message: ChatMessageView): string {
  return message.deliveryStatus ?? message.status ?? '';
}

export function isIncomingMessage(message: ChatMessageView): boolean {
  return message.direction === 'incoming' || message.direction === 'inbound';
}

export function isOutgoingMessage(message: ChatMessageView): boolean {
  return message.direction === 'outgoing' || message.direction === 'outbound';
}

export function messageAuthorLabel(message: ChatMessageView, peerTitle?: string): string {
  if (isIncomingMessage(message)) {
    return peerTitle?.trim() || '对方';
  }
  if (message.origin === 'other_device') {
    return '我方其他设备';
  }
  if (message.origin === 'saas_web') {
    return message.authorDisplayName?.trim() || '我方（系统）';
  }
  return message.authorDisplayName?.trim() || '我方';
}

export function mergeMessagesById(existing: ChatMessageView[], incoming: ChatMessageView[]): ChatMessageView[] {
  const byId = new Map<string, ChatMessageView>();
  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }
  return Array.from(byId.values()).sort((a, b) => {
    const diff = new Date(messageTimestamp(a)).getTime() - new Date(messageTimestamp(b)).getTime();
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

export function mergeManualNotesById(
  existing: ChatManualNoteView[],
  incoming: ChatManualNoteView[],
): ChatManualNoteView[] {
  const byId = new Map<string, ChatManualNoteView>();
  for (const note of existing) byId.set(note.id, note);
  for (const note of incoming) byId.set(note.id, note);
  return Array.from(byId.values()).sort(
    (a, b) => new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime(),
  );
}

export type TimelineEntry =
  | { kind: 'message'; sortMs: number; id: string; message: ChatMessageView }
  | { kind: 'manual_note'; sortMs: number; id: string; note: ChatManualNoteView };

export function buildTimeline(
  messages: ChatMessageView[],
  manualNotes: ChatManualNoteView[],
): TimelineEntry[] {
  const entries: TimelineEntry[] = [
    ...messages.map((message) => ({
      kind: 'message' as const,
      sortMs: new Date(messageTimestamp(message)).getTime() || 0,
      id: `m:${message.id}`,
      message,
    })),
    ...manualNotes.map((note) => ({
      kind: 'manual_note' as const,
      sortMs: new Date(note.occurredAt).getTime() || 0,
      id: `n:${note.id}`,
      note,
    })),
  ];
  return entries.sort((a, b) => (a.sortMs !== b.sortMs ? a.sortMs - b.sortMs : a.id.localeCompare(b.id)));
}

export function initialsOf(name: string | null | undefined): string {
  const cleaned = (name ?? '').trim();
  if (!cleaned) return 'WA';
  const parts = cleaned.split(/\s+/);
  if (parts.length > 1 && parts.every(part => /^[A-Za-z]+$/.test(part))) {
    return (parts[0]![0]! + parts.at(-1)![0]!).toUpperCase();
  }
  const asciiWord = cleaned.match(/[A-Za-z0-9]+/);
  if (asciiWord && asciiWord[0]!.length >= 2 && cleaned.startsWith(asciiWord[0]!)) {
    return asciiWord[0]!.slice(0, 2).toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function formatStamp(raw: string | null | undefined): string {
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  if (sameDay) return `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  return `${dt.getFullYear()}/${pad(dt.getMonth() + 1)}/${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function formatMessageTime(raw: string | null | undefined): string {
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}/${pad(dt.getMonth() + 1)}/${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

export function formatBubbleClock(raw: string | null | undefined): string {
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function calendarDayKey(raw: string | null | undefined): string {
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return '';
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

export function formatDateDivider(raw: string | null | undefined): string {
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return '';
  const now = new Date();
  const todayKey = calendarDayKey(now.toISOString());
  const targetKey = calendarDayKey(raw);
  if (targetKey === todayKey) return '今天';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (targetKey === calendarDayKey(yesterday.toISOString())) return '昨天';
  if (dt.getFullYear() === now.getFullYear()) {
    return `${dt.getMonth() + 1}月${dt.getDate()}日`;
  }
  return `${dt.getFullYear()}年${dt.getMonth() + 1}月${dt.getDate()}日`;
}

export function formatDateTimeInTz(raw: string, timeZone: string): string {
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(dt);
  } catch {
    return formatStamp(raw);
  }
}

export function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

export const COMMON_TIME_ZONES: Array<{ label: string; value: string }> = [
  { label: '中国标准时间 (Asia/Shanghai)', value: 'Asia/Shanghai' },
  { label: 'UTC 协调世界时 (UTC)', value: 'UTC' },
  { label: '墨西哥城 (America/Mexico_City)', value: 'America/Mexico_City' },
  { label: '纽约/美东 (America/New_York)', value: 'America/New_York' },
  { label: '洛杉矶/美西 (America/Los_Angeles)', value: 'America/Los_Angeles' },
  { label: '伦敦 (Europe/London)', value: 'Europe/London' },
  { label: '柏林/中欧 (Europe/Berlin)', value: 'Europe/Berlin' },
  { label: '迪拜 (Asia/Dubai)', value: 'Asia/Dubai' },
  { label: '新加坡 (Asia/Singapore)', value: 'Asia/Singapore' },
  { label: '东京 (Asia/Tokyo)', value: 'Asia/Tokyo' },
  { label: '悉尼 (Australia/Sydney)', value: 'Australia/Sydney' },
  { label: '圣保罗 (America/Sao_Paulo)', value: 'America/Sao_Paulo' },
];

export function toLocalDateTimeInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function deliveryStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'submitted_to_device':
    case 'device_submitted':
    case 'submitted':
      return '已提交设备';
    case 'partially_submitted':
    case 'partial':
      return '部分已提交';
    case 'sent': return '已发送';
    case 'delivered': return '已送达';
    case 'read': return '已读';
    case 'accepted': return '已受理';
    case 'prepared': return '准备中';
    case 'pending': return '发送中';
    case 'queued': return '排队中';
    case 'processing': return '处理中';
    case 'action_required': return '待处理';
    case 'result_unknown':
    case 'unknown':
      return '结果待核';
    case 'not_attempted': return '未尝试发送';
    case 'failed': return '发送失败';
    case 'external_recorded': return '已补记外部发送';
    default: return status ?? '';
  }
}

export function deliveryItemTagColor(status: string): string {
  switch (status) {
    case 'submitted':
    case 'device_submitted':
    case 'external_recorded':
      return 'green';
    case 'pending':
    case 'accepted':
    case 'queued':
      return 'blue';
    case 'result_unknown':
    case 'unknown':
    case 'partial':
    case 'action_required':
      return 'orange';
    case 'failed':
      return 'red';
    default:
      return 'default';
  }
}

export function hasUncertainOrPartialDelivery(
  commandStatus: string | null | undefined,
  deliveryStatus: string | null | undefined,
  items: ChatDeliveryItemView[] | null | undefined,
): boolean {
  if (commandStatus === 'result_unknown' || deliveryStatus === 'result_unknown' || deliveryStatus === 'partially_submitted') {
    return true;
  }
  const list = items ?? [];
  if (list.some((item) => item.status === 'result_unknown')) return true;
  const hasSubmitted = list.some((item) => item.status === 'submitted');
  const hasIncomplete = list.some((item) => item.status === 'failed' || item.status === 'not_attempted');
  return hasSubmitted && hasIncomplete;
}

export type BubbleDeliveryVisualState = 'none' | 'pending' | 'sent' | 'failed' | 'warning';

export function bubbleDeliveryVisualState(message: ChatMessageView): BubbleDeliveryVisualState {
  if (!isOutgoingMessage(message)) return 'none';
  const st = messageDeliveryStatus(message);
  if (hasUncertainOrPartialDelivery(null, st, message.deliveryItems)) {
    return 'warning';
  }
  if (st === 'failed' || st === 'action_required') {
    return 'failed';
  }
  const items = message.deliveryItems ?? [];
  if (items.some((item) => item.status === 'failed')) {
    return 'failed';
  }
  if (
    st === 'submitted_to_device' ||
    st === 'device_submitted' ||
    st === 'submitted' ||
    st === 'sent' ||
    st === 'delivered' ||
    st === 'read' ||
    st === 'external_recorded'
  ) {
    return 'sent';
  }
  if (
    st === 'accepted' ||
    st === 'prepared' ||
    st === 'pending' ||
    st === 'queued' ||
    st === 'processing' ||
    st === 'submitting'
  ) {
    return 'pending';
  }
  return 'none';
}

export function shouldShowBubbleDeliveryItems(message: ChatMessageView): boolean {
  if (!isOutgoingMessage(message)) return false;
  const items = message.deliveryItems ?? [];
  if (!items.length) return false;
  return items.some((item) => item.status === 'failed' || item.status === 'result_unknown' || item.status === 'not_attempted');
}

export function missingAttachmentReasonLabel(reason: string | null | undefined): string {
  switch (reason) {
    case 'MEDIA_RETRY_CACHE_MISS':
      return '原文件已无法重取，请对方重新发送';
    case 'MEDIA_DOWNLOAD_FAILED':
    case 'download_failed':
      return '媒体下载失败';
    case 'MEDIA_TOO_LARGE':
    case 'oversize':
      return '文件超出 10 MiB 大小限制';
    case 'MEDIA_TYPE_UNSUPPORTED':
    case 'unsupported':
      return '暂不支持该文件格式';
    case 'MEDIA_CONTENT_MISMATCH':
      return '文件内容与声明格式不符';
    case 'MEDIA_UNSUPPORTED_MESSAGE_KIND':
      return '暂不支持接收此类消息附件';
    case 'missing':
      return '附件暂缺';
    default:
      return reason ? `附件不可用（${reason}）` : '附件暂不可用';
  }
}

export function isAttachmentUnavailable(att: ChatAttachmentView): boolean {
  return Boolean(att.availabilityStatus && att.availabilityStatus !== 'available');
}

export function quoteStatusMeta(
  status: PurchaseQuoteStatus | string,
  expired?: boolean,
): { label: string; color: string } {
  if (expired && (status === 'confirmed' || status === 'approved' || status === 'draft' || status === 'pending_approval')) {
    return { label: '已过期', color: 'default' };
  }
  switch (status) {
    case 'draft': return { label: '草稿', color: 'default' };
    case 'confirmed': return { label: '已确认', color: 'blue' };
    case 'pending_approval': return { label: '待管理员批准', color: 'orange' };
    case 'approved': return { label: '已批准', color: 'green' };
    case 'superseded': return { label: '已替代', color: 'default' };
    case 'revoked': return { label: '已撤销', color: 'red' };
    default: return { label: status, color: 'default' };
  }
}

export function recoveryActionLabel(action: string): string {
  switch (action) {
    case 'select_evidence_draft': return '选用核准资料稿';
    case 'attach_quote': return '关联单客报价';
    case 'select_quote': return '选择单客报价';
    case 'select_latest_quote': return '选用最新报价版本';
    case 'create_quote': return '新建单客报价';
    case 'create_quote_revision': return '基于此版新建修订';
    case 'confirm_quote': return '前往确认报价';
    case 'request_admin_approval': return '提交管理员审批';
    case 'add_attachment': return '添加附件';
    case 'sync_quote_attachments': return '同步报价专属附件';
    case 'rewrite': return '改写后重试';
    case 'refresh_session': return '刷新登录状态';
    default: return action;
  }
}
