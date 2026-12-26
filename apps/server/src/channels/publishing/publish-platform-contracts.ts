import { MAX_PUBLISH_VIDEO_BYTES } from '../assets/publish-asset-media.js';

/** 平台正文/说明上限（单源，policy 与能力接口复用）。 */
export const MAX_FACEBOOK_TEXT_CODE_POINTS = 63_206;
export const MAX_LINKEDIN_TEXT_CODE_POINTS = 3_000;
export const MAX_LINKEDIN_IMAGES = 4;
export const MAX_LINKEDIN_IMAGE_BYTES = 5_000_000;
export const LINKEDIN_IMAGE_MIMES: readonly string[] = Object.freeze(['image/jpeg', 'image/png']);
export const MAX_X_TEXT_CODE_POINTS = 280;
/** TikTok 视频说明上限：2,200 个 UTF-16 码元。 */
export const MAX_TIKTOK_CAPTION_CODE_POINTS = 2_200;
/** TikTok 图片帖标题（tiktok_title）上限：90 个 UTF-16 码元（仅限图文，不作用于视频，超限拒绝不截断）。 */
export const MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS = 90;
export const MAX_INSTAGRAM_CAPTION_CODE_POINTS = 2_200;

/**
 * CH-R09 / 内容分发扩展：发布平台媒体底层合同。
 *
 * 这里的规则同时供两条路径使用：
 * - 受理期：只用素材的冻结元数据（mime/字节/宽高/时长）判定，不需要读整段媒体；
 * - 执行期：Worker 用已验证的真实字节重新判定 MP4 结构/编解码，作为双保险。
 *
 * 所有校验失败都抛 {@link PlatformContractError}，code 直接对应公开错误码，
 * 由 publish-batch-policy 映射为 HTTP 错误、由 Worker 映射为执行失败。
 */
export class PlatformContractError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export type ContractMediaKind = 'image' | 'video';

export type ContractMedia = Readonly<{
  kind: ContractMediaKind;
  mimeType: string;
  byteLength: number;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  videoCodec?: string | null;
  audioCodec?: string | null;
}>;

export const MAX_X_IMAGE_BYTES = 5_000_000;
/** TikTok 既有单图上限保持 10 MB；Instagram 首批静态图上限为 8 MB。 */
export const MAX_TIKTOK_IMAGE_BYTES = 10_000_000;
export const MAX_SOCIAL_IMAGE_BYTES = 8_000_000;
/** 已确认现行单视频上限为 100,000,000 字节，并与素材层常量取交集保持单源一致。 */
export const MAX_CONTRACT_VIDEO_BYTES = Math.min(MAX_PUBLISH_VIDEO_BYTES, 100_000_000);
export const MIN_VIDEO_DURATION_MS = 3_000;
export const MAX_VIDEO_DURATION_MS = 120_000;
export const X_IMAGE_MIMES: readonly string[] = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);
export const INSTAGRAM_IMAGE_MIMES: readonly string[] = Object.freeze(['image/jpeg', 'image/png']);
export const TIKTOK_IMAGE_MIMES: readonly string[] = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);
export const VIDEO_MIMES: readonly string[] = Object.freeze(['video/mp4']);

const xImageBytes = MAX_X_IMAGE_BYTES;
/** Instagram 静态图宽度范围（首批规格）。 */
const INSTAGRAM_MIN_WIDTH = 320;
const INSTAGRAM_MAX_WIDTH = 1_440;
/** 宽高比 2:3 至 1.91:1。 */
const INSTAGRAM_MIN_ASPECT = 2 / 3;
const INSTAGRAM_MAX_ASPECT = 1.91;
const ASPECT_EPSILON = 0.001;

function fail(code: string, message: string): never {
  throw new PlatformContractError(code, message);
}

export function imageCountError(message: string): never {
  fail('PUBLISH_MEDIA_LIMIT_EXCEEDED', message);
}

function mediaTypeError(message: string): never {
  fail('PUBLISH_MEDIA_TYPE_UNSUPPORTED', message);
}

function mediaBytesError(message: string): never {
  fail('PUBLISH_MEDIA_LIMIT_EXCEEDED', message);
}

function requireImage(asset: ContractMedia, mimes: readonly string[], maximumBytes: number, platform: string): void {
  if (asset.kind !== 'image' || !mimes.includes(asset.mimeType)) {
    mediaTypeError(platform + ' 图片格式不受支持');
  }
  if (!Number.isSafeInteger(asset.byteLength) || asset.byteLength < 1 || asset.byteLength > maximumBytes) {
    mediaBytesError(platform + ' 图片大小超过当前上限');
  }
}

function requireVideo(asset: ContractMedia, platform: string): void {
  if (asset.kind !== 'video' || !VIDEO_MIMES.includes(asset.mimeType)) {
    mediaTypeError(platform + ' 视频格式不受支持，当前仅开放 MP4');
  }
  if (!Number.isSafeInteger(asset.byteLength) || asset.byteLength < 12 || asset.byteLength > MAX_CONTRACT_VIDEO_BYTES) {
    mediaBytesError(platform + ' 视频大小超过当前上限');
  }
  const duration = asset.durationMs;
  if (duration === undefined || duration === null || !Number.isSafeInteger(duration)) {
    fail('PUBLISH_VIDEO_DURATION_INVALID', platform + ' 无法判定视频时长，请重新上传');
  }
  if (duration < MIN_VIDEO_DURATION_MS || duration > MAX_VIDEO_DURATION_MS) {
    fail('PUBLISH_VIDEO_DURATION_INVALID', platform + ' 视频时长必须在 3–120 秒之间');
  }
}

/** LinkedIn 公司主页首版与现有视频处理管线共用 MP4 约束。 */
export function assertLinkedInMedia(assets: readonly ContractMedia[]): 'text' | 'photos' | 'video' {
  if (!assets.length) return 'text';
  if (assets.some((asset) => asset.kind === 'video')) {
    if (assets.length !== 1) fail('PUBLISH_FORM_MEDIA_MISMATCH', 'LinkedIn 只支持单条视频，不能混投');
    requireVideo(assets[0]!, 'LinkedIn');
    return 'video';
  }
  if (assets.length > MAX_LINKEDIN_IMAGES) imageCountError('LinkedIn 图片最多 4 张');
  for (const asset of assets) requireImage(asset, LINKEDIN_IMAGE_MIMES, MAX_LINKEDIN_IMAGE_BYTES, 'LinkedIn');
  return 'photos';
}

/** X：0 张图 = 纯文本；1–4 张图；或单条 MP4。 */
export function assertXMedia(assets: readonly ContractMedia[]): 'text' | 'photos' | 'video' {
  if (!Array.isArray(assets)) mediaTypeError('X 素材列表无效');
  if (assets.length === 0) return 'text';
  if (assets.some((asset) => asset.kind === 'video')) {
    if (assets.length !== 1) fail('PUBLISH_FORM_MEDIA_MISMATCH', 'X 视频必须是单条 MP4，不能与图片或其他视频混投');
    requireVideo(assets[0]!, 'X');
    return 'video';
  }
  if (assets.length > 4) mediaBytesError('X 图片最多 4 张，不能自动拆分为串文');
  for (const asset of assets) requireImage(asset, X_IMAGE_MIMES, xImageBytes, 'X');
  return 'photos';
}

/** TikTok：旧单图合同或单条 MP4。 */
export function assertTikTokMedia(assets: readonly ContractMedia[]): 'photos' | 'video' {
  if (!Array.isArray(assets) || assets.length !== 1) {
    mediaTypeError('TikTok 必须且只能提交一项素材');
  }
  const asset = assets[0]!;
  if (asset.kind === 'video') {
    requireVideo(asset, 'TikTok');
    return 'video';
  }
  requireImage(asset, TIKTOK_IMAGE_MIMES, MAX_TIKTOK_IMAGE_BYTES, 'TikTok');
  return 'photos';
}

/** Instagram：单张静态图或单条 MP4 Reel。 */
export function assertInstagramMedia(assets: readonly ContractMedia[]): 'photos' | 'video' {
  if (!Array.isArray(assets) || assets.length !== 1) {
    mediaTypeError('Instagram 必须且只能提交一张图片或一条视频');
  }
  const asset = assets[0]!;
  if (asset.kind === 'video') {
    requireVideo(asset, 'Instagram');
    return 'video';
  }
  requireImage(asset, INSTAGRAM_IMAGE_MIMES, MAX_SOCIAL_IMAGE_BYTES, 'Instagram');
  if (!Number.isSafeInteger(asset.width) || !Number.isSafeInteger(asset.height)
    || (asset.width ?? 0) < 1 || (asset.height ?? 0) < 1) {
    fail('PUBLISH_IMAGE_DIMENSIONS_INVALID', 'Instagram 图片缺少可判定的宽高，请重新上传');
  }
  assertInstagramImageDimensions(asset.width!, asset.height!);
  return 'photos';
}

/** Instagram 静态图尺寸/宽高比合同；受理期和执行期共用。 */
export function assertInstagramImageDimensions(width: number, height: number): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    fail('PUBLISH_IMAGE_DIMENSIONS_INVALID', 'Instagram 图片缺少可判定的宽高，请重新上传');
  }
  if (width < INSTAGRAM_MIN_WIDTH || width > INSTAGRAM_MAX_WIDTH) {
    fail('PUBLISH_IMAGE_DIMENSIONS_INVALID', 'Instagram 图片宽度必须在 320–1440 像素之间');
  }
  const aspect = width / height;
  if (aspect < INSTAGRAM_MIN_ASPECT - ASPECT_EPSILON || aspect > INSTAGRAM_MAX_ASPECT + ASPECT_EPSILON) {
    fail('PUBLISH_IMAGE_DIMENSIONS_INVALID', 'Instagram 图片宽高比必须在 2:3 至 1.91:1 之间');
  }
}

/** Facebook 现役合同：纯文本、普通 Feed 单张静态图（≤4 MB）或单条视频（≤100,000,000 字节）；不含 Stories。 */
export function assertFacebookMedia(assets: readonly ContractMedia[], maximumBytes: number): 'text' | 'photos' | 'video' {
  if (!Array.isArray(assets)) mediaTypeError('Facebook 素材列表无效');
  if (assets.length === 0) return 'text';
  if (assets.length !== 1) {
    mediaTypeError('Facebook 当前仅开放纯文本、单张静态图或单条视频');
  }
  const asset = assets[0]!;
  if (asset.kind === 'video') {
    requireVideo(asset, 'Facebook');
    return 'video';
  }
  requireImage(asset, X_IMAGE_MIMES, maximumBytes, 'Facebook');
  return 'photos';
}

/** X 正文：≤280 码点规范化；绝不静默删改链接，未批准链接由策略层硬拦截。 */
export function normalizeXText(value: string): string {
  const text = normalizeCaption(value, MAX_X_TEXT_CODE_POINTS, 'X');
  return text;
}

export function xTextHasLink(text: string): boolean {
  return extractTextLinks(text).length > 0;
}

const URL_TOKEN_GLOBAL = /(?:https?:\/\/[^\s<>()[\]"']+|www\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)+(?:\/[^\s<>()[\]"']*)?|(?<![a-z\d.@-])(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+(?:[a-z]{2,63}|xn--[a-z\d]{2,59})(?:\/[^\s<>()[\]"']*)?\b)/giu;
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** 规范化企业官网域名（剥离协议、路径、端口与前导 www.，拒绝 IP 字面量与非法主机名）。 */
export function normalizeWebsiteHost(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/[),.;!?。，；！？]+$/u, '');
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./u, '').replace(/\.+$/u, '');
    if (!host || !host.includes('.') || IPV4_LITERAL.test(host) || host.includes(':')) return null;
    return host;
  } catch {
    return null;
  }
}

/** 提取正文中的全部链接候选项（跳过邮箱地址中的域名部分）。 */
export function extractTextLinks(text: string): string[] {
  const matches: string[] = [];
  for (const m of text.matchAll(URL_TOKEN_GLOBAL)) {
    const token = m[0];
    const start = m.index ?? 0;
    const prev = start > 0 ? text[start - 1] : '';
    if (prev === '@') continue;
    const cleaned = token.replace(/[),.;!?。，；！？]+$/u, '');
    if (cleaned) matches.push(cleaned);
  }
  return matches;
}

/**
 * S-126：当 X 经渠道验证支持链接时，仅允许携带最多 1 个当前空间已登记的企业官网链接。
 */
export function validateXOfficialWebsiteLink(
  text: string,
  allowedOfficialWebsiteHosts: readonly string[],
): { linkCount: number } {
  const links = extractTextLinks(text);
  if (links.length === 0) return { linkCount: 0 };
  if (links.length > 1) {
    fail('X_LINK_LIMIT_EXCEEDED', 'X 正文最多允许包含 1 个企业官网链接');
  }
  const allowed = allowedOfficialWebsiteHosts
    .map((host) => normalizeWebsiteHost(host))
    .filter((host): host is string => Boolean(host));
  if (allowed.length === 0) {
    fail('X_OFFICIAL_WEBSITE_LINK_ONLY', '请先在企业档案登记有效企业官网后，再在 X 正文中附带 1 个官网链接');
  }
  const linkHost = normalizeWebsiteHost(links[0]!);
  if (!linkHost) {
    fail('X_OFFICIAL_WEBSITE_LINK_ONLY', 'X 仅允许携带合法的企业官网链接（http/https）');
  }
  const matchesOfficial = allowed.some((official) => linkHost === official || linkHost.endsWith('.' + official));
  if (!matchesOfficial) {
    fail('X_OFFICIAL_WEBSITE_LINK_ONLY', 'X 仅允许携带当前空间已登记的企业官网链接，不支持第三方外链');
  }
  return { linkCount: 1 };
}

/** TikTok 视频说明：≤2200 个 UTF-16 码元（表情可能占两个），绝不静默截断。 */
export function normalizeTikTokCaption(value: string): string {
  if (typeof value !== 'string' || /\x00|\p{Surrogate}/u.test(value)) {
    fail('PLATFORM_CONSTRAINT_REJECTED', 'TikTok 说明无效');
  }
  const text = value.normalize('NFC').trim();
  if (text.length > MAX_TIKTOK_CAPTION_CODE_POINTS) {
    fail('PLATFORM_CONSTRAINT_REJECTED', 'TikTok 说明超过 2200 个 UTF-16 码元');
  }
  return text;
}

/** TikTok 图片帖标题（tiktok_title）：≤90 个 UTF-16 码元（表情可能占两个），超限硬拒绝、绝不静默截断。 */
export function normalizeTikTokPhotoTitle(value: string): string {
  if (typeof value !== 'string' || /\x00|\p{Surrogate}/u.test(value)) {
    fail('PLATFORM_CONSTRAINT_REJECTED', 'TikTok 说明无效');
  }
  const text = value.normalize('NFC').trim();
  if (text.length > MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS) {
    fail('PLATFORM_CONSTRAINT_REJECTED', 'TikTok 图片帖标题超过 90 个 UTF-16 码元');
  }
  return text;
}

/** Instagram 说明：≤2200 码点。 */
export function normalizeInstagramCaption(value: string): string {
  return normalizeCaption(value, MAX_INSTAGRAM_CAPTION_CODE_POINTS, 'Instagram');
}

const urlLike = /(?:https?:\/\/|www\.|(?<![a-z\d.@-])(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+(?:[a-z]{2,63}|xn--[a-z\d]{2,59})\b)/iu;

function normalizeCaption(value: string, maximum: number, platform: string): string {
  if (typeof value !== 'string' || /\x00|\p{Surrogate}/u.test(value)) {
    fail('PLATFORM_CONSTRAINT_REJECTED', platform + ' 说明无效');
  }
  const text = value.normalize('NFC').trim();
  let codePoints = 0;
  for (const _character of text) if (++codePoints > maximum) {
    fail('PLATFORM_CONSTRAINT_REJECTED', platform + ' 说明超过码点限制');
  }
  return text;
}

// ---------------------------------------------------------------------------
// 执行期视频字节合同：流式 MP4 结构解析（不把整段视频读入内存）。
// ---------------------------------------------------------------------------

export type ParsedMp4 = Readonly<{
  durationMs: number | null;
  width: number | null;
  height: number | null;
  videoFormats: readonly string[];
  audioFormats: readonly string[];
  hasVideoTrack: boolean;
  hasAudioTrack: boolean;
}>;

export type VideoStreamMetadata = Readonly<{
  mimeType: string;
  byteLength: number;
  parsed: ParsedMp4;
}>;

const H264_FORMATS = new Set(['avc1', 'avc3']);
const AAC_FORMATS = new Set(['mp4a']);
const KNOWN_VIDEO_FORMATS = new Set(['avc1', 'avc3', 'hev1', 'hvc1', 'vp08', 'vp09', 'av01', 'jpeg', 'png ', 'ap4h']);
const KNOWN_AUDIO_FORMATS = new Set(['mp4a', 'ac-3', 'ec-3', 'Opus', 'opus', 'mp3 ', 'alac']);

/**
 * 执行期视频统一合同：
 * - MP4/H.264 视频轨（avc1/avc3）；
 * - 有音轨时必须是 AAC（mp4a）；
 * - 3–120 秒、≤100,000,000 字节。
 */
export function assertVideoStreamContract(metadata: VideoStreamMetadata): void {
  const { mimeType, byteLength, parsed } = metadata;
  if (!VIDEO_MIMES.includes(mimeType) || !Number.isSafeInteger(byteLength)
    || byteLength < 12 || byteLength > MAX_CONTRACT_VIDEO_BYTES) {
    fail('PUBLISH_MEDIA_TYPE_UNSUPPORTED', '视频格式或大小不符合当前合同');
  }
  if (!parsed.hasVideoTrack || parsed.videoFormats.length === 0) {
    fail('PUBLISH_VIDEO_CODEC_INVALID', '视频缺少可识别的视频轨');
  }
  if (!parsed.videoFormats.every((format) => H264_FORMATS.has(format))) {
    fail('PUBLISH_VIDEO_CODEC_INVALID', '视频编码必须是 H.264（avc1/avc3）');
  }
  if (parsed.hasAudioTrack && (parsed.audioFormats.length === 0
    || !parsed.audioFormats.every((format) => AAC_FORMATS.has(format)))) {
    fail('PUBLISH_VIDEO_CODEC_INVALID', '视频音轨必须使用 AAC 编码');
  }
  if (parsed.durationMs === null || parsed.durationMs < MIN_VIDEO_DURATION_MS
    || parsed.durationMs > MAX_VIDEO_DURATION_MS) {
    fail('PUBLISH_VIDEO_DURATION_INVALID', '视频时长必须在 3–120 秒之间');
  }
}

interface Mp4Track {
  handler: string | null;
  formats: string[];
  width: number | null;
  height: number | null;
}

interface Mp4Frame {
  type: string;
  remaining: number;
  mode: 'container' | 'skip' | 'capture';
  capture: Buffer[];
  captured: number;
  captureLimit: number;
  track: Mp4Track | null;
}

const containerTypes = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
const captureTypes: Readonly<Record<string, number>> = { mvhd: 128, hdlr: 1_024, stsd: 262_144 };
const maximumDepth = 32;
const maximumTracks = 16;
const maximumBoxes = 100_000;

function invalidMp4(message: string): never {
  fail('PUBLISH_VIDEO_INVALID', message);
}

/**
 * 增量 MP4 box 解析器。只保留 box 头部与少量感兴趣 box 的载荷，
 * 其余（如 mdat）直接跳过，因此内存占用与文件大小无关。
 *
 * 用法：把对象存储读到的字节块依次 feed，然后调用 finish()。
 */
export class Mp4Inspector {
  private pending: Buffer = Buffer.alloc(0);
  private readonly stack: Mp4Frame[] = [];
  private readonly tracks: Mp4Track[] = [];
  private moovSeen = false;
  private durationMs: number | null = null;
  private boxes = 0;
  private finished = false;

  feed(chunk: Buffer): void {
    if (this.finished) invalidMp4('MP4 解析状态无效');
    if (!Buffer.isBuffer(chunk)) invalidMp4('MP4 数据无效');
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    this.drain();
  }

  finish(): ParsedMp4 {
    if (this.finished) invalidMp4('MP4 解析状态无效');
    this.finished = true;
    if (this.pending.length !== 0 || this.stack.length !== 0) invalidMp4('MP4 结构不完整');
    if (!this.moovSeen) invalidMp4('MP4 缺少 moov 结构');

    const videoTracks = this.tracks.filter((track) => track.handler === 'vide'
      || track.formats.some((format) => KNOWN_VIDEO_FORMATS.has(format)));
    const audioTracks = this.tracks.filter((track) => track.handler === 'soun'
      || track.formats.some((format) => KNOWN_AUDIO_FORMATS.has(format)));
    const videoFormats = videoTracks.flatMap((track) => track.formats);
    const audioFormats = audioTracks.flatMap((track) => track.formats);
    const firstVideo = videoTracks[0];
    return {
      durationMs: this.durationMs,
      width: firstVideo?.width ?? null,
      height: firstVideo?.height ?? null,
      videoFormats,
      audioFormats,
      hasVideoTrack: videoTracks.length > 0,
      hasAudioTrack: audioTracks.length > 0,
    };
  }

  private drain(): void {
    let offset = 0;
    for (;;) {
      const frame = this.stack.at(-1);
      if (!frame) {
        if (this.pending.length - offset < 8) break;
        const header = this.readBoxHeader(offset);
        if (!header) break;
        offset += header.headerLength;
        this.boxes += 1;
        if (this.boxes > maximumBoxes) invalidMp4('MP4 结构过于复杂');
        if (header.type === 'moov') this.moovSeen = true;
        this.pushFrame(header.type, header.payloadLength, null);
        if (header.payloadLength === 0) this.completeFrame();
        continue;
      }
      if (this.stack.length > maximumDepth) invalidMp4('MP4 嵌套过深');

      if (frame.mode === 'container') {
        if (frame.remaining < 1) invalidMp4('MP4 容器尺寸无效');
        if (this.pending.length - offset < 8) break;
        const header = this.readBoxHeader(offset);
        if (!header) break;
        if (header.headerLength + header.payloadLength > frame.remaining) invalidMp4('MP4 子 box 尺寸越界');
        offset += header.headerLength;
        frame.remaining -= header.headerLength + header.payloadLength;
        this.boxes += 1;
        if (this.boxes > maximumBoxes) invalidMp4('MP4 结构过于复杂');
        const isTrack = header.type === 'trak';
        const track = isTrack ? this.newTrack() : frame.track;
        this.pushFrame(header.type, header.payloadLength, track);
        if (header.payloadLength === 0) this.completeFrame();
        // header 也可能没有完全消费：当 pending 不足时 readBoxHeader 返回 null，上面已 break。
        continue;
      }

      const available = this.pending.length - offset;
      if (available <= 0) break;
      if (frame.mode === 'capture') {
        const take = Math.min(available, frame.remaining);
        const source = this.pending.subarray(offset, offset + take);
        offset += take;
        frame.remaining -= take;
        if (frame.captured + take > frame.captureLimit) invalidMp4('MP4 元数据 box 过大');
        frame.capture.push(Buffer.from(source));
        frame.captured += take;
      } else {
        const take = Math.min(available, frame.remaining);
        offset += take;
        frame.remaining -= take;
      }
      if (frame.remaining === 0) this.completeFrame();
    }
    this.pending = offset === 0 ? this.pending : this.pending.subarray(offset);
  }

  private readBoxHeader(offset: number): { type: string; headerLength: number; payloadLength: number } | null {
    if (this.pending.length - offset < 8) return null;
    const size = this.pending.readUInt32BE(offset);
    const type = this.pending.toString('binary', offset + 4, offset + 8);
    if (!/^[\x20-\xff]{4}$/.test(type)) invalidMp4('MP4 box 类型无效');
    if (size === 0) invalidMp4('MP4 box 长度无效');
    if (size === 1) {
      if (this.pending.length - offset < 16) return null;
      const large = this.pending.readBigUInt64BE(offset + 8);
      if (large < 16n || large > BigInt(Number.MAX_SAFE_INTEGER)) invalidMp4('MP4 box 长度无效');
      const payloadLength = Number(large) - 16;
      return { type, headerLength: 16, payloadLength };
    }
    if (size < 8) invalidMp4('MP4 box 长度无效');
    return { type, headerLength: 8, payloadLength: size - 8 };
  }

  private newTrack(): Mp4Track {
    if (this.tracks.length >= maximumTracks) invalidMp4('MP4 轨道过多');
    const track: Mp4Track = { handler: null, formats: [], width: null, height: null };
    this.tracks.push(track);
    return track;
  }

  private pushFrame(
    type: string, payloadLength: number, inheritedTrack: Mp4Track | null,
  ): void {
    const mode: Mp4Frame['mode'] = containerTypes.has(type)
      ? 'container'
      : captureTypes[type] !== undefined ? 'capture' : 'skip';
    this.stack.push({
      type,
      remaining: payloadLength,
      mode,
      capture: [],
      captured: 0,
      captureLimit: captureTypes[type] ?? 0,
      track: inheritedTrack,
    });
  }

  private completeFrame(): void {
    const frame = this.stack.at(-1);
    if (!frame || frame.remaining !== 0) invalidMp4('MP4 结构状态无效');
    this.stack.pop();
    if (frame.mode === 'capture') this.onCaptured(frame, Buffer.concat(frame.capture, frame.captured));
    // 容器在最后一个子 box 完成后闭合（叶子完成时父容器 remaining 归零）。
    for (;;) {
      const parent = this.stack.at(-1);
      if (!parent || parent.mode !== 'container' || parent.remaining !== 0) break;
      this.stack.pop();
    }
  }

  private onCaptured(frame: Mp4Frame, payload: Buffer): void {
    if (frame.type === 'mvhd') {
      this.parseMvhd(payload);
      return;
    }
    if (frame.type === 'hdlr') {
      if (payload.length < 12) invalidMp4('MP4 hdlr 结构无效');
      if (frame.track) frame.track.handler = payload.toString('ascii', 8, 12);
      return;
    }
    if (frame.type === 'stsd') this.parseStsd(payload, frame.track);
  }

  private parseMvhd(payload: Buffer): void {
    if (payload.length < 4) invalidMp4('MP4 mvhd 结构无效');
    const version = payload[0];
    let timescale: number;
    let duration: number;
    if (version === 1) {
      if (payload.length < 32) invalidMp4('MP4 mvhd 结构无效');
      timescale = payload.readUInt32BE(20);
      duration = Number(payload.readBigUInt64BE(24));
    } else {
      if (payload.length < 20) invalidMp4('MP4 mvhd 结构无效');
      timescale = payload.readUInt32BE(12);
      duration = payload.readUInt32BE(16);
    }
    if (timescale < 1 || duration < 1) {
      this.durationMs = null;
      return;
    }
    this.durationMs = Math.round((duration / timescale) * 1_000);
  }

  private parseStsd(payload: Buffer, track: Mp4Track | null): void {
    if (!track || payload.length < 8) invalidMp4('MP4 stsd 结构无效');
    const count = payload.readUInt32BE(4);
    if (count < 1 || count > 32) invalidMp4('MP4 stsd 条目数无效');
    let offset = 8;
    for (let index = 0; index < count; index += 1) {
      if (payload.length - offset < 8) invalidMp4('MP4 stsd 条目不完整');
      const entrySize = payload.readUInt32BE(offset);
      const format = payload.toString('ascii', offset + 4, offset + 8);
      if (entrySize < 8 || offset + entrySize > payload.length) invalidMp4('MP4 stsd 条目尺寸无效');
      track.formats.push(format);
      if (KNOWN_VIDEO_FORMATS.has(format) && entrySize >= 36 && payload.length - offset >= 36) {
        const width = payload.readUInt16BE(offset + 32);
        const height = payload.readUInt16BE(offset + 34);
        if (width > 0 && height > 0) {
          track.width = width;
          track.height = height;
        }
      }
      offset += entrySize;
      if ((offset & 1) === 1) offset += 1;
    }
  }
}

// 保持既有对外导出的稳定类型/约束，供后续合同复用时使用。
export function contractReferenceValid(value: unknown): boolean {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

export function isTikTokDraftReceipt(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.inbox_fallback === true || record.fallback_to_inbox === true || record.draft === true
    || record.v_inbox_file === true
    || record.status === 'draft' || record.status === 'DRAFT' || record.post_mode === 'INBOX';
}
