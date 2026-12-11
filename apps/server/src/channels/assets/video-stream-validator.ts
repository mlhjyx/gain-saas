/**
 * 首批发布视频校验：流式读取 ISO BMFF（MP4）box，不把媒体负载读入内存。
 *
 * 只缓存 box 头和一份有上限的 `moov`，因此可接受 `moov` 位于文件尾部（`ftyp + mdat + moov`）。
 * 只有以下字段全部可交叉核对时才返回元数据，否则视为无法解析：
 * ftyp 结构、唯一 moov、mvhd 时长（3–120 秒）、唯一的 H.264/AVC 视频轨道、
 * 所有音轨都是 AAC、以及可信的显示宽高。时长上限是首批建议值，平台级策略可在此基础上再收紧。
 *
 * 校验失败时 `finish()` 返回 undefined，由调用方统一映射为 ASSET_VALIDATION_FAILED。
 */

export type PublishVideoCodec = 'h264';
export type PublishAudioCodec = 'aac';

export type VideoMetadata = Readonly<{
  mimeType: 'video/mp4';
  durationMs: number;
  videoCodec: PublishVideoCodec;
  audioCodec?: PublishAudioCodec;
  width: number;
  height: number;
}>;

export const MIN_PUBLISH_VIDEO_DURATION_MS = 3_000;
export const MAX_PUBLISH_VIDEO_DURATION_MS = 120_000;
export const MAX_VIDEO_DIMENSION = 16_384;
/** moov 可能包含较长的 sample table；上限之外的 moov 无法可信解析，按资源保护拒绝。 */
export const MAX_MOOV_CACHE_BYTES = 32 * 1024 * 1024;

const maxFtypCacheBytes = 4_096;
const trackDurationDriftMs = 1_000;
const trackDurationDriftRatio = 0.02;

type BoxView = Readonly<{
  type: string;
  /** box 负载（跳过 size/type/largesize 头）的起止位置。 */
  payloadStart: number;
  payloadEnd: number;
  /** box 总长度结束位置，用于同层迭代。 */
  boxEnd: number;
}>;
type ParsedSample = Readonly<{
  videoCodec?: PublishVideoCodec;
  audioCodec?: PublishAudioCodec;
  width?: number;
  height?: number;
}>;
type ParsedTrack = Readonly<{
  handler: string;
  durationMs?: number;
  width?: number;
  height?: number;
  sample?: ParsedSample;
}>;

const boxTypePattern = /^[\u0020-\u007e]{4}$/;
const leadingBoxes = new Set(['free', 'skip', 'wide']);
const h264SampleEntries = new Set(['avc1', 'avc3']);
const aacObjectTypes = new Set([0x40, 0x66, 0x67, 0x68]);

class Mp4StructureError extends Error {
  constructor() {
    super('MP4_STRUCTURE_INVALID');
  }
}

function fail(): never {
  throw new Mp4StructureError();
}

export class VideoStreamValidator {
  private header = Buffer.alloc(0);
  private headerTarget = 8;
  private headerParsed = false;
  private boxType = '';
  private payloadRemaining = 0;
  private capturing = false;
  private captured: Buffer[] = [];
  private capturedBytes = 0;
  private ftypSeen = false;
  private moov?: Buffer;
  private invalidated = false;

  /** 增量消费任意切片；内部只保留当前 box 头与 moov，mdat 等负载直接丢弃。 */
  feed(bytes: Buffer): void {
    if (this.invalidated) return;
    let offset = 0;
    while (offset < bytes.byteLength && !this.invalidated) {
      if (!this.headerParsed) {
        const take = Math.min(this.headerTarget - this.header.byteLength, bytes.byteLength - offset);
        this.header = Buffer.concat([this.header, bytes.subarray(offset, offset + take)]);
        offset += take;
        if (this.header.byteLength < this.headerTarget) return;
        if (!this.beginBox()) return;
        continue;
      }
      const take = Math.min(this.payloadRemaining, bytes.byteLength - offset);
      if (take > 0) {
        if (this.capturing) this.captureChunk(bytes.subarray(offset, offset + take));
        offset += take;
        this.payloadRemaining -= take;
      }
      if (this.payloadRemaining === 0) {
        if (!this.completeBox()) return;
        this.headerParsed = false;
        this.header = Buffer.alloc(0);
        this.headerTarget = 8;
      }
    }
  }

  /** 流结束后调用；结构不完整、字段不可信或越界时返回 undefined。 */
  finish(): VideoMetadata | undefined {
    if (this.invalidated) return undefined;
    this.invalidated = true;
    // headerParsed=true 表示仍处于某个 box 负载中：只有“长度到文件尾”的最后一个 box 可以在此结束。
    // headerParsed=false 时若残留部分 box 头，说明文件被截断。
    if (this.headerParsed) {
      if (this.payloadRemaining !== Number.POSITIVE_INFINITY) return undefined;
    } else if (this.header.byteLength !== 0) {
      return undefined;
    }
    if (!this.ftypSeen || !this.moov) return undefined;
    return parseMoov(this.moov);
  }

  dispose(): void {
    this.invalidated = true;
    this.captured = [];
    this.capturedBytes = 0;
    this.moov = undefined;
  }

  private beginBox(): boolean {
    const size32 = this.header.readUInt32BE(0);
    let totalHeader = 8;
    let size = size32;
    if (size32 === 1) {
      if (this.header.byteLength < 16) {
        this.headerTarget = 16;
        return true;
      }
      totalHeader = 16;
      const largeSize = this.header.readBigUInt64BE(8);
      if (largeSize > BigInt(Number.MAX_SAFE_INTEGER)) return this.invalidate();
      size = Number(largeSize);
    }
    const type = this.header.toString('ascii', 4, 8);
    if (!boxTypePattern.test(type)) return this.invalidate();
    if (size32 === 0) size = Number.POSITIVE_INFINITY;
    else if (size < totalHeader) return this.invalidate();

    const payloadLength = size === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : size - totalHeader;
    if (!this.ftypSeen && type !== 'ftyp' && !leadingBoxes.has(type)) return this.invalidate();
    if (type === 'ftyp') {
      if (this.ftypSeen) return this.invalidate();
      // ftyp 负载 = major_brand(4) + minor_version(4) + compatible_brands(4n)。
      if (!Number.isFinite(payloadLength) || payloadLength < 8 || payloadLength > maxFtypCacheBytes
        || (payloadLength - 8) % 4 !== 0) return this.invalidate();
      this.capturing = true;
    } else if (type === 'moov') {
      if (!this.ftypSeen || this.moov || !Number.isFinite(payloadLength) || payloadLength < 8
        || payloadLength > MAX_MOOV_CACHE_BYTES) return this.invalidate();
      this.capturing = true;
    } else {
      this.capturing = false;
    }
    this.boxType = type;
    this.payloadRemaining = payloadLength;
    this.headerParsed = true;
    this.header = Buffer.alloc(0);
    this.headerTarget = 8;
    return true;
  }

  private captureChunk(chunk: Buffer): void {
    const limit = this.boxType === 'moov' ? MAX_MOOV_CACHE_BYTES : maxFtypCacheBytes;
    if (this.capturedBytes + chunk.byteLength > limit) {
      this.invalidate();
      return;
    }
    this.captured.push(chunk);
    this.capturedBytes += chunk.byteLength;
  }

  private completeBox(): boolean {
    if (this.capturing) {
      const bytes = Buffer.concat(this.captured, this.capturedBytes);
      this.captured = [];
      this.capturedBytes = 0;
      if (this.boxType === 'ftyp') {
        // major_brand 必须是可打印 ASCII，否则不是可识别的 ISO BMFF 文件；
        // 从扩展名/Content-Type 冒充 MP4 的 QuickTime 容器（major brand 'qt  '）不在首批范围内。
        if (bytes.byteLength < 8 || !/^[\u0020-\u007e]{4}$/.test(bytes.toString('ascii', 0, 4))
          || bytes.toString('ascii', 0, 4) === 'qt  ') {
          return this.invalidate();
        }
        this.ftypSeen = true;
      } else {
        this.moov = bytes;
      }
    }
    this.capturing = false;
    return true;
  }

  private invalidate(): false {
    this.invalidated = true;
    this.captured = [];
    this.capturedBytes = 0;
    return false;
  }
}

function parseMoov(moov: Buffer): VideoMetadata | undefined {
  try {
    const children = readBoxes(moov, 0, moov.byteLength);
    const durationMs = parseMvhdDuration(requireBox(children, 'mvhd'), moov);
    if (durationMs < MIN_PUBLISH_VIDEO_DURATION_MS || durationMs > MAX_PUBLISH_VIDEO_DURATION_MS) fail();

    const tracks = children.filter((box) => box.type === 'trak').map((box) => parseTrack(moov, box));
    const videos = tracks.filter((track) => track.handler === 'vide');
    if (videos.length !== 1) fail();
    const video = videos[0]!;
    if (video.sample?.videoCodec !== 'h264' || video.durationMs === undefined) fail();
    const drift = Math.abs(video.durationMs - durationMs);
    if (drift > Math.max(trackDurationDriftMs, durationMs * trackDurationDriftRatio)) fail();
    const width = video.width;
    const height = video.height;
    if (!width || !height || width > MAX_VIDEO_DIMENSION || height > MAX_VIDEO_DIMENSION) fail();

    let audioCodec: PublishAudioCodec | undefined;
    for (const track of tracks.filter((item) => item.handler === 'soun')) {
      if (track.sample?.audioCodec !== 'aac') fail();
      audioCodec = 'aac';
    }
    return {
      mimeType: 'video/mp4',
      durationMs,
      videoCodec: 'h264',
      ...(audioCodec ? { audioCodec } : {}),
      width,
      height,
    };
  } catch {
    return undefined;
  }
}

function parseTrack(buffer: Buffer, box: BoxView): ParsedTrack {
  const children = readBoxes(buffer, box.payloadStart, box.payloadEnd);
  const mdiaBox = requireBox(children, 'mdia');
  const mdia = readBoxes(buffer, mdiaBox.payloadStart, mdiaBox.payloadEnd);
  const handler = parseHandler(requireBox(mdia, 'hdlr'), buffer);
  if (handler !== 'vide' && handler !== 'soun') return { handler };
  const durationMs = parseMdhdDuration(requireBox(mdia, 'mdhd'), buffer);
  const minfBox = requireBox(mdia, 'minf');
  const minf = readBoxes(buffer, minfBox.payloadStart, minfBox.payloadEnd);
  const stblBox = requireBox(minf, 'stbl');
  const stbl = readBoxes(buffer, stblBox.payloadStart, stblBox.payloadEnd);
  const sample = parseStsd(buffer, requireBox(stbl, 'stsd'));
  if (handler === 'vide') {
    if (sample.videoCodec !== 'h264' || !sample.width || !sample.height) fail();
    const tkhd = findBox(children, 'tkhd');
    const display = tkhd ? parseTkhdDimensions(tkhd, buffer) : undefined;
    // 优先使用 tkhd 的显示尺寸（手机竖拍等旋转已反映在宽高里），缺失时退回编码尺寸。
    const width = display?.width || sample.width;
    const height = display?.height || sample.height;
    if (!width || !height) fail();
    return { handler, durationMs, width, height, sample };
  }
  if (sample.audioCodec !== 'aac') fail();
  return { handler, durationMs, sample };
}

function parseHandler(box: BoxView, buffer: Buffer): string {
  if (box.payloadEnd - box.payloadStart < 12) fail();
  // FullBox version/flags(4) + pre_defined(4) + handler_type(4)
  return buffer.toString('ascii', box.payloadStart + 8, box.payloadStart + 12);
}

function parseMvhdDuration(box: BoxView, buffer: Buffer): number {
  const start = fullBoxFieldsStart(box, buffer, 16, 28);
  if (buffer[box.payloadStart] === 0) {
    return durationToMs(buffer.readUInt32BE(start + 8), buffer.readUInt32BE(start + 12));
  }
  return durationToMs(buffer.readUInt32BE(start + 16), buffer.readBigUInt64BE(start + 20));
}

function parseMdhdDuration(box: BoxView, buffer: Buffer): number {
  const start = fullBoxFieldsStart(box, buffer, 16, 28);
  if (buffer[box.payloadStart] === 0) {
    return durationToMs(buffer.readUInt32BE(start + 8), buffer.readUInt32BE(start + 12));
  }
  return durationToMs(buffer.readUInt32BE(start + 16), buffer.readBigUInt64BE(start + 20));
}

/** 校验 FullBox 版本并返回字段起点；v0/v1 的最小字段长度不同。 */
function fullBoxFieldsStart(box: BoxView, buffer: Buffer, v0Length: number, v1Length: number): number {
  if (box.payloadEnd - box.payloadStart < 4) fail();
  const version = buffer[box.payloadStart]!;
  const start = box.payloadStart + 4;
  if (version === 0) {
    if (box.payloadEnd - start < v0Length) fail();
    return start;
  }
  if (version === 1) {
    if (box.payloadEnd - start < v1Length) fail();
    return start;
  }
  fail();
}

function durationToMs(timescale: number, duration: number | bigint): number {
  if (!timescale) fail();
  const value = typeof duration === 'bigint' ? Number(duration) : duration;
  if (!Number.isSafeInteger(value) || value <= 0) fail();
  const ms = Math.round(value * 1_000 / timescale);
  if (!Number.isSafeInteger(ms)) fail();
  return ms;
}

function parseTkhdDimensions(box: BoxView, buffer: Buffer): { width: number; height: number } {
  if (box.payloadEnd - box.payloadStart < 4) fail();
  const version = buffer[box.payloadStart]!;
  const start = box.payloadStart + 4;
  if (version === 0) {
    if (box.payloadEnd - start < 80) fail();
    return fixed16Dimensions(buffer, start + 72);
  }
  if (version === 1) {
    if (box.payloadEnd - start < 92) fail();
    return fixed16Dimensions(buffer, start + 84);
  }
  fail();
}

function fixed16Dimensions(buffer: Buffer, offset: number): { width: number; height: number } {
  return {
    width: buffer.readUInt32BE(offset) >>> 16,
    height: buffer.readUInt32BE(offset + 4) >>> 16,
  };
}

function parseStsd(buffer: Buffer, box: BoxView): ParsedSample {
  if (box.payloadEnd - box.payloadStart < 8) fail();
  if (buffer[box.payloadStart] !== 0) fail();
  const count = buffer.readUInt32BE(box.payloadStart + 4);
  if (count < 1) fail();
  const entries = readBoxes(buffer, box.payloadStart + 8, box.payloadEnd);
  if (entries.length !== count) fail();
  return parseSampleEntry(buffer, entries[0]!);
}

function parseSampleEntry(buffer: Buffer, entry: BoxView): ParsedSample {
  if (h264SampleEntries.has(entry.type)) return parseVideoSampleEntry(buffer, entry);
  if (entry.type === 'mp4a') return parseAudioSampleEntry(buffer, entry);
  fail();
}

function parseVideoSampleEntry(buffer: Buffer, entry: BoxView): ParsedSample {
  // VisualSampleEntry 固定部分 78 字节（含 8 字节 SampleEntry 头），其后是 avcC 等扩展 box。
  if (entry.payloadEnd - entry.payloadStart < 78) fail();
  const width = buffer.readUInt16BE(entry.payloadStart + 24);
  const height = buffer.readUInt16BE(entry.payloadStart + 26);
  if (!width || !height || width > MAX_VIDEO_DIMENSION || height > MAX_VIDEO_DIMENSION) fail();
  const children = readBoxes(buffer, entry.payloadStart + 78, entry.payloadEnd);
  const avcC = requireBox(children, 'avcC');
  // AVCDecoderConfigurationRecord: configurationVersion 必须为 1。
  if (avcC.payloadEnd - avcC.payloadStart < 5 || buffer[avcC.payloadStart] !== 1) fail();
  return { videoCodec: 'h264', width, height };
}

function parseAudioSampleEntry(buffer: Buffer, entry: BoxView): ParsedSample {
  // AudioSampleEntry 固定部分 28 字节（含 8 字节 SampleEntry 头），其后是 esds 等扩展 box。
  if (entry.payloadEnd - entry.payloadStart < 28) fail();
  if (buffer.readUInt16BE(entry.payloadStart + 8) !== 0) fail();
  const channelCount = buffer.readUInt16BE(entry.payloadStart + 16);
  const sampleSize = buffer.readUInt16BE(entry.payloadStart + 18);
  const sampleRate = buffer.readUInt32BE(entry.payloadStart + 24) >>> 16;
  if (!channelCount || !sampleSize || !sampleRate) fail();
  const children = readBoxes(buffer, entry.payloadStart + 28, entry.payloadEnd);
  const objectType = parseEsdsObjectType(requireBox(children, 'esds'), buffer);
  if (!aacObjectTypes.has(objectType)) fail();
  return { audioCodec: 'aac' };
}

/** 解析 esds 的 ES_Descriptor → DecoderConfigDescriptor，取出 objectTypeIndication。 */
function parseEsdsObjectType(esds: BoxView, buffer: Buffer): number {
  if (esds.payloadEnd - esds.payloadStart < 4 || buffer[esds.payloadStart] !== 0) fail();
  const es = readDescriptor(buffer, esds.payloadStart + 4, esds.payloadEnd);
  if (es.tag !== 0x03 || es.end - es.start < 3) fail();
  let cursor = es.start + 2;
  const flags = buffer[cursor]!;
  cursor += 1;
  if (flags & 0x80) cursor += 2;
  if (flags & 0x40) {
    if (cursor >= es.end) fail();
    cursor += 1 + buffer[cursor]!;
  }
  if (flags & 0x20) cursor += 2;
  if (cursor > es.end) fail();
  while (cursor < es.end) {
    const descriptor = readDescriptor(buffer, cursor, es.end);
    if (descriptor.tag === 0x04) {
      if (descriptor.end - descriptor.start < 1) fail();
      return buffer[descriptor.start]!;
    }
    cursor = descriptor.next;
  }
  fail();
}

function readDescriptor(buffer: Buffer, offset: number, end: number) {
  if (offset >= end) fail();
  const tag = buffer[offset]!;
  let cursor = offset + 1;
  let length = 0;
  for (let index = 0; ; index += 1) {
    if (cursor >= end || index === 4) fail();
    const byte = buffer[cursor]!;
    cursor += 1;
    length = (length << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) break;
  }
  if (cursor + length > end) fail();
  return { tag, start: cursor, end: cursor + length, next: cursor + length };
}

function readBoxes(buffer: Buffer, start: number, end: number): BoxView[] {
  const boxes: BoxView[] = [];
  let offset = start;
  while (offset < end) {
    const box = readBoxAt(buffer, offset, end);
    boxes.push(box);
    offset = box.boxEnd;
  }
  return boxes;
}

function readBoxAt(buffer: Buffer, offset: number, end: number): BoxView {
  if (end - offset < 8) fail();
  const size32 = buffer.readUInt32BE(offset);
  const type = buffer.toString('ascii', offset + 4, offset + 8);
  if (!boxTypePattern.test(type)) fail();
  let headerSize = 8;
  let size = size32;
  if (size32 === 1) {
    if (end - offset < 16) fail();
    const largeSize = buffer.readBigUInt64BE(offset + 8);
    if (largeSize < 16n || largeSize > BigInt(end - offset)) fail();
    size = Number(largeSize);
    headerSize = 16;
  } else if (size32 === 0) {
    size = end - offset;
  } else if (size32 < 8) fail();
  if (size < headerSize || size > end - offset) fail();
  return {
    type,
    payloadStart: offset + headerSize,
    payloadEnd: offset + size,
    boxEnd: offset + size,
  };
}

function findBox(boxes: readonly BoxView[], type: string): BoxView | undefined {
  let found: BoxView | undefined;
  for (const box of boxes) {
    if (box.type !== type) continue;
    if (found) fail();
    found = box;
  }
  return found;
}

function requireBox(boxes: readonly BoxView[], type: string): BoxView {
  const box = findBox(boxes, type);
  if (!box) fail();
  return box;
}
