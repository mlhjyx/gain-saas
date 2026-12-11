import { createInflate, Inflate } from 'node:zlib';
import type { PublishImageMime } from './publish-asset-media.js';

export type ImageDimensions = Readonly<{ mimeType: PublishImageMime; width: number; height: number }>;
const MAX_VALIDATED_DIMENSION = 16_384;
const MAX_VALIDATED_PIXELS = 40_000_000;
const MAX_VALIDATED_ROW_BYTES = 128 * 1024;

interface FormatValidator {
  feed(bytes: Buffer): Promise<void>;
  finish(): Promise<ImageDimensions | undefined>;
  dispose?(): void;
}

function updateCrc32(crc: number, bytes: Buffer): number {
  let next = crc;
  for (const byte of bytes) {
    next ^= byte;
    for (let bit = 0; bit < 8; bit += 1) next = (next >>> 1) ^ (0xedb88320 & -(next & 1));
  }
  return next;
}

class PngValidator implements FormatValidator {
  private pending = Buffer.alloc(0);
  private state: 'signature' | 'chunk-header' | 'chunk-data' | 'chunk-crc' | 'done' | 'invalid' = 'signature';
  private chunkType = '';
  private chunkLength = 0;
  private chunkRemaining = 0;
  private chunkCrc = 0xffffffff;
  private chunkDataPrefix = Buffer.alloc(0);
  private sawHeader = false;
  private sawData = false;
  private dataEnded = false;
  private sawPalette = false;
  private width = 0;
  private height = 0;
  private bitDepth = 0;
  private colorType = 0;
  private interlace = 0;
  private inflate?: Inflate;
  private compressedBytes = 0;
  private inflateFailed = false;
  private rowBytes = 0;
  private bytesPerPixel = 0;
  private scanlineIndex = 0;
  private scanlineRemaining = 0;
  private scanlineFilter = 0;
  private currentRow = Buffer.alloc(0);
  private previousRow = Buffer.alloc(0);
  private paletteEntries = 0;

  async feed(bytes: Buffer) {
    let input = bytes;
    while (input.byteLength > 0 && this.state !== 'invalid') {
      if (this.state === 'done') return this.invalidate();
      if (this.state === 'signature') {
        const [value, rest] = this.take(input, 8);
        input = rest;
        if (!value) return;
        if (!value.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return this.invalidate();
        this.state = 'chunk-header';
        continue;
      }
      if (this.state === 'chunk-header') {
        const [header, rest] = this.take(input, 8);
        input = rest;
        if (!header) return;
        this.chunkLength = header.readUInt32BE(0);
        this.chunkRemaining = this.chunkLength;
        this.chunkType = header.subarray(4, 8).toString('ascii');
        const knownCritical = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
        if (!/^[A-Za-z]{4}$/.test(this.chunkType)
          || (!this.sawHeader && (this.chunkType !== 'IHDR' || this.chunkRemaining !== 13))
          || (this.sawHeader && this.chunkType === 'IHDR')
          || (this.chunkType[0] === this.chunkType[0]?.toUpperCase() && !knownCritical.has(this.chunkType))
          || (this.chunkType === 'PLTE' && (this.sawPalette || this.sawData))
          || (this.chunkType === 'IDAT' && (this.dataEnded || this.chunkRemaining === 0 || (this.colorType === 3 && !this.sawPalette)))
          || (this.chunkType === 'IEND' && (this.chunkRemaining !== 0 || !this.sawData))) return this.invalidate();
        this.chunkCrc = updateCrc32(0xffffffff, header.subarray(4, 8));
        this.chunkDataPrefix = Buffer.alloc(0);
        if (this.sawData && this.chunkType !== 'IDAT' && this.chunkType !== 'IEND') this.dataEnded = true;
        this.state = this.chunkRemaining === 0 ? 'chunk-crc' : 'chunk-data';
        continue;
      }
      if (this.state === 'chunk-data') {
        const length = Math.min(input.byteLength, this.chunkRemaining);
        const part = input.subarray(0, length);
        input = input.subarray(length);
        this.chunkCrc = updateCrc32(this.chunkCrc, part);
        if (this.chunkDataPrefix.byteLength < 768) {
          this.chunkDataPrefix = Buffer.concat([this.chunkDataPrefix, part.subarray(0, 768 - this.chunkDataPrefix.byteLength)]);
        }
        if (this.chunkType === 'IDAT') await this.writeInflate(part);
        this.chunkRemaining -= length;
        if (this.chunkRemaining === 0) this.state = 'chunk-crc';
        continue;
      }
      const [crcBytes, rest] = this.take(input, 4);
      input = rest;
      if (!crcBytes) return;
      if (crcBytes.readUInt32BE(0) !== ((this.chunkCrc ^ 0xffffffff) >>> 0)) return this.invalidate();
      if (this.chunkType === 'IHDR') {
        if (!this.acceptHeader()) return this.invalidate();
      } else if (this.chunkType === 'IDAT') {
        this.sawData = true;
      } else if (this.chunkType === 'PLTE') {
        if (this.colorType === 0 || this.colorType === 4 || this.chunkDataPrefix.byteLength !== this.chunkLength
          || this.chunkDataPrefix.byteLength < 3 || this.chunkDataPrefix.byteLength > 768 || this.chunkDataPrefix.byteLength % 3 !== 0
          || (this.colorType === 3 && this.chunkDataPrefix.byteLength / 3 > 2 ** this.bitDepth)) return this.invalidate();
        this.paletteEntries = this.chunkDataPrefix.byteLength / 3;
        this.sawPalette = true;
      }
      this.state = this.chunkType === 'IEND' ? 'done' : 'chunk-header';
    }
  }

  async finish() {
    if (this.state === 'invalid' || this.inflateFailed || this.inflate?.destroyed) return undefined;
    if (this.inflate) {
      try {
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            this.inflate?.off('end', onEnd);
            this.inflate?.off('error', onError);
            this.inflate?.off('close', onClose);
          };
          const onEnd = () => { cleanup(); resolve(); };
          const onError = (error: Error) => { cleanup(); reject(error); };
          const onClose = () => { cleanup(); reject(new Error('PNG inflater closed before completion.')); };
          this.inflate?.once('close', onClose);
          this.inflate?.once('end', onEnd);
          this.inflate?.once('error', onError);
          this.inflate?.end();
        });
      } catch {
        this.inflateFailed = true;
      }
    }
    return this.state === 'done' && this.sawHeader && this.sawData && !this.inflateFailed && this.inflate?.bytesWritten === this.compressedBytes
      && this.scanlineIndex === this.height && this.scanlineRemaining === 0
      ? { mimeType: 'image/png' as const, width: this.width, height: this.height }
      : undefined;
  }

  private acceptHeader() {
    if (this.chunkDataPrefix.byteLength !== 13) return false;
    this.width = this.chunkDataPrefix.readUInt32BE(0);
    this.height = this.chunkDataPrefix.readUInt32BE(4);
    this.bitDepth = this.chunkDataPrefix[8];
    this.colorType = this.chunkDataPrefix[9];
    this.interlace = this.chunkDataPrefix[12];
    const depths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
    if (!this.width || !this.height || this.width > MAX_VALIDATED_DIMENSION || this.height > MAX_VALIDATED_DIMENSION
      || this.width * this.height > MAX_VALIDATED_PIXELS || !depths[this.colorType]?.includes(this.bitDepth)
      || this.chunkDataPrefix[10] !== 0 || this.chunkDataPrefix[11] !== 0 || this.interlace !== 0) return false;
    const channels: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
    this.rowBytes = Math.ceil(this.width * channels[this.colorType] * this.bitDepth / 8);
    this.bytesPerPixel = Math.max(1, Math.ceil(channels[this.colorType] * this.bitDepth / 8));
    if (!this.rowBytes || this.rowBytes > MAX_VALIDATED_ROW_BYTES) return false;
    this.currentRow = Buffer.alloc(this.rowBytes);
    this.previousRow = Buffer.alloc(this.rowBytes);
    this.inflate = createInflate();
    this.inflate.on('data', (decoded: Buffer) => this.acceptScanlines(decoded));
    this.inflate.on('error', () => { this.inflateFailed = true; });
    this.sawHeader = true;
    return true;
  }

  private acceptScanlines(decoded: Buffer) {
    let offset = 0;
    while (offset < decoded.byteLength && !this.inflateFailed) {
      if (this.scanlineRemaining === 0) {
        if (this.scanlineIndex >= this.height || decoded[offset] > 4) {
          this.inflateFailed = true;
          this.inflate?.destroy();
          return;
        }
        this.scanlineFilter = decoded[offset];
        this.scanlineRemaining = this.rowBytes;
        offset += 1;
      }
      const length = Math.min(this.scanlineRemaining, decoded.byteLength - offset);
      const rowOffset = this.rowBytes - this.scanlineRemaining;
      decoded.copy(this.currentRow, rowOffset, offset, offset + length);
      this.scanlineRemaining -= length;
      offset += length;
      if (this.scanlineRemaining === 0) {
        if (!this.acceptRow()) {
          this.inflateFailed = true;
          this.inflate?.destroy();
          return;
        }
        const completed = this.currentRow;
        this.currentRow = this.previousRow;
        this.previousRow = completed;
        this.scanlineIndex += 1;
      }
    }
  }

  private acceptRow() {
    for (let index = 0; index < this.rowBytes; index += 1) {
      const encoded = this.currentRow[index];
      const left = index >= this.bytesPerPixel ? this.currentRow[index - this.bytesPerPixel] : 0;
      const above = this.previousRow[index];
      const upperLeft = index >= this.bytesPerPixel ? this.previousRow[index - this.bytesPerPixel] : 0;
      if (this.scanlineFilter === 1) this.currentRow[index] = (encoded + left) & 0xff;
      else if (this.scanlineFilter === 2) this.currentRow[index] = (encoded + above) & 0xff;
      else if (this.scanlineFilter === 3) this.currentRow[index] = (encoded + Math.floor((left + above) / 2)) & 0xff;
      else if (this.scanlineFilter === 4) this.currentRow[index] = (encoded + this.paeth(left, above, upperLeft)) & 0xff;
    }
    if (this.colorType !== 3) return true;
    const mask = (1 << this.bitDepth) - 1;
    for (let pixel = 0; pixel < this.width; pixel += 1) {
      const bitOffset = pixel * this.bitDepth;
      const value = (this.currentRow[Math.floor(bitOffset / 8)] >> (8 - this.bitDepth - (bitOffset % 8))) & mask;
      if (value >= this.paletteEntries) return false;
    }
    return true;
  }

  private paeth(left: number, above: number, upperLeft: number) {
    const estimate = left + above - upperLeft;
    const leftDistance = Math.abs(estimate - left);
    const aboveDistance = Math.abs(estimate - above);
    const upperLeftDistance = Math.abs(estimate - upperLeft);
    if (leftDistance <= aboveDistance && leftDistance <= upperLeftDistance) return left;
    return aboveDistance <= upperLeftDistance ? above : upperLeft;
  }

  private async writeInflate(part: Buffer) {
    if (!this.inflate || this.inflateFailed) return this.invalidate();
    try {
      this.compressedBytes += part.byteLength;
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          this.inflate?.off('error', onError);
          this.inflate?.off('close', onClose);
        };
        const onError = (error: Error) => { cleanup(); reject(error); };
        const onClose = () => { cleanup(); reject(new Error('PNG inflater closed before accepting input.')); };
        this.inflate?.once('error', onError);
        this.inflate?.once('close', onClose);
        this.inflate?.write(part, (error?: Error | null) => {
          cleanup();
          if (error) reject(error); else resolve();
        });
      });
    } catch {
      this.inflateFailed = true;
      this.invalidate();
    }
  }

  dispose(): void { this.inflate?.destroy(); }

  private invalidate() {
    this.state = 'invalid';
    this.dispose();
  }

  private take(input: Buffer, length: number): [Buffer | undefined, Buffer] {
    if (this.pending.byteLength === 0 && input.byteLength >= length) return [input.subarray(0, length), input.subarray(length)];
    const consumed = input.subarray(0, Math.min(length - this.pending.byteLength, input.byteLength));
    this.pending = Buffer.concat([this.pending, consumed]);
    const rest = input.subarray(consumed.byteLength);
    if (this.pending.byteLength < length) return [undefined, rest];
    const value = this.pending;
    this.pending = Buffer.alloc(0);
    return [value, rest];
  }
}

class JpegValidator implements FormatValidator {
  private bytesSeen = 0;
  private state: 'soi' | 'marker-prefix' | 'marker-code' | 'length-high' | 'length-low' | 'segment' | 'entropy' | 'entropy-marker' | 'done' | 'invalid' = 'soi';
  private marker = 0;
  private segmentRemaining = 0;
  private segment = Buffer.alloc(0);
  private sawSof = false;
  private sawSos = false;
  private componentIds = new Set<number>();
  private componentQuantizationTables = new Set<number>();
  private quantizationTables = new Set<number>();
  private dcHuffmanTables = new Set<number>();
  private acHuffmanTables = new Set<number>();
  private restartInterval = 0;
  private nextRestart = 0;
  private entropyBytes = 0;
  private entropySinceRestart = 0;
  private width = 0;
  private height = 0;
  private readonly sofMarkers = new Set([0xc0]);
  private readonly unsupportedSofMarkers = new Set([0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

  async feed(bytes: Buffer) {
    for (const byte of bytes) {
      if (this.state === 'invalid') return;
      if (this.state === 'done') return this.invalidate();
      if (this.state === 'soi') {
        const expected = this.bytesSeen === 0 ? 0xff : 0xd8;
        if (byte !== expected) this.invalidate();
        this.bytesSeen += 1;
        if (this.bytesSeen === 2) this.state = 'marker-prefix';
      } else if (this.state === 'marker-prefix') {
        this.state = byte === 0xff ? 'marker-code' : 'invalid';
      } else if (this.state === 'marker-code') {
        if (byte === 0xff) continue;
        if (byte === 0x00 || byte === 0xd8 || byte === 0xd9 || byte === 0x01 || (byte >= 0xd0 && byte <= 0xd7)
          || this.unsupportedSofMarkers.has(byte)) return this.invalidate();
        this.marker = byte;
        this.state = 'length-high';
      } else if (this.state === 'length-high') {
        this.segmentRemaining = byte << 8;
        this.state = 'length-low';
      } else if (this.state === 'length-low') {
        this.segmentRemaining = (this.segmentRemaining | byte) - 2;
        this.segment = Buffer.alloc(0);
        if (this.segmentRemaining < 0
          || ((this.sofMarkers.has(this.marker) || this.marker === 0xda || this.marker === 0xdd) && this.segmentRemaining > 64)
          || ((this.marker === 0xdb || this.marker === 0xc4) && this.segmentRemaining > 1_024)) return this.invalidate();
        if (this.segmentRemaining === 0) this.finishSegment();
        else this.state = 'segment';
      } else if (this.state === 'segment') {
        if (this.sofMarkers.has(this.marker) || this.marker === 0xda || this.marker === 0xdd || this.marker === 0xdb || this.marker === 0xc4) {
          this.segment = Buffer.concat([this.segment, Buffer.of(byte)]);
        }
        this.segmentRemaining -= 1;
        if (this.segmentRemaining === 0) this.finishSegment();
      } else if (this.state === 'entropy') {
        if (byte === 0xff) this.state = 'entropy-marker';
        else { this.entropyBytes += 1; this.entropySinceRestart += 1; }
      } else if (this.state === 'entropy-marker') {
        if (byte === 0xff) continue;
        if (byte === 0x00) {
          this.entropyBytes += 1; this.entropySinceRestart += 1; this.state = 'entropy';
        } else if (byte >= 0xd0 && byte <= 0xd7) {
          if (!this.restartInterval || !this.entropySinceRestart || byte !== 0xd0 + this.nextRestart) return this.invalidate();
          this.nextRestart = (this.nextRestart + 1) & 7;
          this.entropySinceRestart = 0;
          this.state = 'entropy';
        } else if (byte === 0xd9) {
          if (!this.entropyBytes || !this.entropySinceRestart) return this.invalidate();
          this.state = 'done';
        } else return this.invalidate();
      }
    }
  }

  async finish() {
    return this.state === 'done' && this.sawSof && this.sawSos && this.entropyBytes > 0
      ? { mimeType: 'image/jpeg' as const, width: this.width, height: this.height }
      : undefined;
  }

  private finishSegment() {
    if (this.sofMarkers.has(this.marker)) {
      const components = this.segment[5];
      if (this.sawSof || this.segment.byteLength !== 6 + 3 * components || this.segment[0] !== 8 || components < 1 || components > 4) return this.invalidate();
      this.height = this.segment.readUInt16BE(1);
      this.width = this.segment.readUInt16BE(3);
      if (!this.width || !this.height) return this.invalidate();
      for (let index = 0; index < components; index += 1) {
        const id = this.segment[6 + index * 3];
        const sampling = this.segment[7 + index * 3];
        const quantizationTable = this.segment[8 + index * 3];
        if (this.componentIds.has(id) || (sampling >> 4) < 1 || (sampling >> 4) > 4 || (sampling & 15) < 1 || (sampling & 15) > 4
          || quantizationTable > 3) return this.invalidate();
        this.componentIds.add(id);
        this.componentQuantizationTables.add(quantizationTable);
      }
      this.sawSof = true;
    } else if (this.marker === 0xdb) {
      if (!this.acceptQuantizationTables()) return this.invalidate();
    } else if (this.marker === 0xc4) {
      if (!this.acceptHuffmanTables()) return this.invalidate();
    } else if (this.marker === 0xdd) {
      if (this.segment.byteLength !== 2) return this.invalidate();
      this.restartInterval = this.segment.readUInt16BE(0);
      if (!this.restartInterval) return this.invalidate();
    } else if (this.marker === 0xda) {
      const components = this.segment[0];
      if (!this.sawSof || this.sawSos || components !== this.componentIds.size || this.segment.byteLength !== 1 + 2 * components + 3
        || [...this.componentQuantizationTables].some((table) => !this.quantizationTables.has(table))) return this.invalidate();
      const scanIds = new Set<number>();
      for (let index = 0; index < components; index += 1) {
        const id = this.segment[1 + index * 2];
        const tables = this.segment[2 + index * 2];
        if (!this.componentIds.has(id) || scanIds.has(id)
          || !this.dcHuffmanTables.has(tables >> 4) || !this.acHuffmanTables.has(tables & 15)) return this.invalidate();
        scanIds.add(id);
      }
      const spectral = 1 + 2 * components;
      const ss = this.segment[spectral]; const se = this.segment[spectral + 1]; const approximation = this.segment[spectral + 2];
      if (ss !== 0 || se !== 63 || approximation !== 0) return this.invalidate();
      this.sawSos = true;
      this.state = 'entropy';
      return;
    }
    this.state = 'marker-prefix';
  }

  private acceptQuantizationTables() {
    let offset = 0;
    while (offset < this.segment.byteLength) {
      const descriptor = this.segment[offset];
      const precision = descriptor >> 4;
      const id = descriptor & 15;
      if (precision !== 0 || id > 3 || this.quantizationTables.has(id)) return false;
      const valueBytes = 1;
      const end = offset + 1 + 64 * valueBytes;
      if (end > this.segment.byteLength) return false;
      for (let valueOffset = offset + 1; valueOffset < end; valueOffset += valueBytes) {
        const value = valueBytes === 1 ? this.segment[valueOffset] : this.segment.readUInt16BE(valueOffset);
        if (value === 0) return false;
      }
      this.quantizationTables.add(id);
      offset = end;
    }
    return offset === this.segment.byteLength && offset > 0;
  }

  private acceptHuffmanTables() {
    let offset = 0;
    while (offset < this.segment.byteLength) {
      if (offset + 17 > this.segment.byteLength) return false;
      const descriptor = this.segment[offset];
      const tableClass = descriptor >> 4;
      const id = descriptor & 15;
      const target = tableClass === 0 ? this.dcHuffmanTables : this.acHuffmanTables;
      if (tableClass > 1 || id > 3 || target.has(id)) return false;
      let symbolCount = 0;
      let availableCodes = 1;
      for (let length = 1; length <= 16; length += 1) {
        const count = this.segment[offset + length];
        symbolCount += count;
        availableCodes = availableCodes * 2 - count;
        if (availableCodes < 0) return false;
      }
      if (symbolCount < 1 || symbolCount > 256 || availableCodes === 0 || offset + 17 + symbolCount > this.segment.byteLength) return false;
      const symbols = this.segment.subarray(offset + 17, offset + 17 + symbolCount);
      if (tableClass === 0) {
        if (symbols.some((symbol) => symbol > 11)) return false;
      } else if (symbols.some((symbol) => symbol !== 0 && symbol !== 0xf0
        && ((symbol & 15) < 1 || (symbol & 15) > 10))) return false;
      target.add(id);
      offset += 17 + symbolCount;
    }
    return offset === this.segment.byteLength && offset > 0;
  }

  private invalidate() { this.state = 'invalid'; }
}

class WebpValidator implements FormatValidator {
  private pending = Buffer.alloc(0);
  private state: 'riff' | 'chunk-header' | 'chunk-data' | 'padding' | 'done' | 'invalid' = 'riff';
  private totalLength = 0;
  private seenLength = 0;
  private chunkType = '';
  private chunkLength = 0;
  private chunkRemaining = 0;
  private chunkPrefix = Buffer.alloc(0);
  private sawExtended = false;
  private sawImage = false;
  private sawAlpha = false;
  private sawIccp = false;
  private sawExif = false;
  private sawXmp = false;
  private extendedFlags = 0;
  private chunkIndex = 0;
  private width = 0;
  private height = 0;
  private imageWidth = 0;
  private imageHeight = 0;

  async feed(bytes: Buffer): Promise<void> {
    let input = bytes;
    while (input.byteLength > 0 && this.state !== 'invalid') {
      if (this.state === 'done') { this.invalidate(); return; }
      if (this.state === 'riff') {
        const [header, rest] = this.take(input, 12); input = rest;
        if (!header) return;
        if (header.subarray(0, 4).toString('ascii') !== 'RIFF' || header.subarray(8, 12).toString('ascii') !== 'WEBP') { this.invalidate(); return; }
        this.totalLength = header.readUInt32LE(4) + 8;
        if (this.totalLength < 20) { this.invalidate(); return; }
        this.seenLength = 12; this.state = 'chunk-header'; continue;
      }
      if (this.state === 'chunk-header') {
        if (this.seenLength === this.totalLength) { this.state = 'done'; continue; }
        const [header, rest] = this.take(input, 8); input = rest;
        if (!header) return;
        this.chunkType = header.subarray(0, 4).toString('ascii');
        this.chunkLength = header.readUInt32LE(4); this.chunkRemaining = this.chunkLength; this.chunkPrefix = Buffer.alloc(0); this.seenLength += 8;
        if (this.seenLength + this.chunkLength + (this.chunkLength & 1) > this.totalLength) { this.invalidate(); return; }
        if (this.chunkRemaining === 0) {
          if (!this.finishChunk()) return;
          this.chunkIndex += 1; this.state = (this.chunkLength & 1) ? 'padding' : 'chunk-header';
        } else this.state = 'chunk-data';
        continue;
      }
      if (this.state === 'chunk-data') {
        const length = Math.min(input.byteLength, this.chunkRemaining); const part = input.subarray(0, length); input = input.subarray(length);
        if (this.chunkPrefix.byteLength < 16) this.chunkPrefix = Buffer.concat([this.chunkPrefix, part.subarray(0, 16 - this.chunkPrefix.byteLength)]);
        this.chunkRemaining -= length; this.seenLength += length;
        if (this.chunkRemaining === 0) {
          if (!this.finishChunk()) return;
          this.chunkIndex += 1; this.state = (this.chunkLength & 1) ? 'padding' : 'chunk-header';
        }
        continue;
      }
      if (input[0] !== 0) { this.invalidate(); return; }
      input = input.subarray(1); this.seenLength += 1; this.state = 'chunk-header';
    }
  }

  async finish() {
    if (this.state === 'chunk-header' && this.seenLength === this.totalLength) this.state = 'done';
    const featuresMatch = !this.sawExtended || (((this.extendedFlags & 0x20) !== 0) === this.sawIccp
      && ((this.extendedFlags & 0x10) !== 0) === this.sawAlpha
      && ((this.extendedFlags & 0x08) !== 0) === this.sawExif
      && ((this.extendedFlags & 0x04) !== 0) === this.sawXmp);
    return this.state === 'done' && this.sawImage && featuresMatch
      && (!this.sawExtended || (this.width === this.imageWidth && this.height === this.imageHeight))
      ? { mimeType: 'image/webp' as const, width: this.width, height: this.height }
      : undefined;
  }

  private finishChunk() {
    if (this.chunkType === 'VP8X') {
      if (this.chunkIndex !== 0 || this.sawExtended || this.sawImage || this.chunkLength !== 10 || this.chunkPrefix.byteLength < 10
        || (this.chunkPrefix[0] & 0xc3) !== 0 || this.chunkPrefix.subarray(1, 4).some((byte) => byte !== 0)) return this.invalidate();
      this.sawExtended = true; this.extendedFlags = this.chunkPrefix[0];
      this.width = this.chunkPrefix.readUIntLE(4, 3) + 1; this.height = this.chunkPrefix.readUIntLE(7, 3) + 1;
    } else if (this.chunkType === 'VP8 ') {
      if (this.sawImage || this.chunkLength < 11 || this.chunkPrefix.byteLength < 10 || (!this.sawExtended && this.chunkIndex !== 0)
        || (this.sawExtended && this.sawAlpha && this.chunkIndex < 2) || !this.chunkPrefix.subarray(3, 6).equals(Buffer.from([0x9d, 0x01, 0x2a]))) return this.invalidate();
      const tag = this.chunkPrefix.readUIntLE(0, 3); const partitionLength = tag >>> 5;
      if ((tag & 1) !== 0 || ((tag >>> 1) & 7) > 3 || ((tag >>> 4) & 1) !== 1 || partitionLength < 1 || 10 + partitionLength >= this.chunkLength) return this.invalidate();
      this.imageWidth = this.chunkPrefix.readUInt16LE(6) & 0x3fff; this.imageHeight = this.chunkPrefix.readUInt16LE(8) & 0x3fff;
      if (!this.imageWidth || !this.imageHeight) return this.invalidate();
      this.sawImage = true;
      if (!this.sawExtended) { this.width = this.imageWidth; this.height = this.imageHeight; }
    } else if (this.chunkType === 'VP8L') {
      return this.invalidate();
    } else if (this.chunkType === 'ALPH') {
      if (!this.sawExtended || this.sawAlpha || this.sawImage || this.chunkLength < 1) return this.invalidate();
      this.sawAlpha = true;
    } else if (this.chunkType === 'ICCP') {
      if (!this.sawExtended || this.sawIccp || this.sawImage || this.chunkLength < 1) return this.invalidate();
      this.sawIccp = true;
    } else if (this.chunkType === 'EXIF') {
      if (!this.sawExtended || this.sawExif || !this.sawImage || this.chunkLength < 1) return this.invalidate();
      this.sawExif = true;
    } else if (this.chunkType === 'XMP ') {
      if (!this.sawExtended || this.sawXmp || !this.sawImage || this.chunkLength < 1) return this.invalidate();
      this.sawXmp = true;
    } else if (this.chunkType === 'ANIM' || this.chunkType === 'ANMF') return this.invalidate();
    return true;
  }

  private invalidate() { this.state = 'invalid'; return false; }
  private take(input: Buffer, length: number): [Buffer | undefined, Buffer] {
    if (this.pending.byteLength === 0 && input.byteLength >= length) return [input.subarray(0, length), input.subarray(length)];
    const consumed = input.subarray(0, Math.min(length - this.pending.byteLength, input.byteLength)); this.pending = Buffer.concat([this.pending, consumed]);
    const rest = input.subarray(consumed.byteLength); if (this.pending.byteLength < length) return [undefined, rest];
    const value = this.pending; this.pending = Buffer.alloc(0); return [value, rest];
  }
}

export class ImageStreamValidator {
  private format?: FormatValidator;
  private prefix = Buffer.alloc(0);

  async feed(bytes: Buffer) {
    if (!this.format) {
      const needed = Math.min(12 - this.prefix.byteLength, bytes.byteLength);
      this.prefix = Buffer.concat([this.prefix, bytes.subarray(0, needed)]);
      if (this.prefix.byteLength >= 2 && this.prefix[0] === 0xff && this.prefix[1] === 0xd8) this.format = new JpegValidator();
      else if (this.prefix.byteLength >= 8 && this.prefix.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) this.format = new PngValidator();
      else if (this.prefix.byteLength >= 12) this.format = new WebpValidator();
      if (!this.format) return;
      await this.format.feed(this.prefix); this.prefix = Buffer.alloc(0);
      if (needed < bytes.byteLength) await this.format.feed(bytes.subarray(needed));
      return;
    }
    await this.format.feed(bytes);
  }

  async finish() { return this.format?.finish(); }

  dispose(): void { this.format?.dispose?.(); }
}
