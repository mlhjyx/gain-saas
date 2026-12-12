import { createHash } from 'node:crypto';
import { addAbortSignal, Transform, type Readable } from 'node:stream';
import { AssetValidationError, type DeclaredAsset } from './publish-asset-media.js';

/** Bounds the incoming stream without letting object-storage failures consume the rest of the HTTP body. */
export function meterAssetUpload(source: Readable, declared: DeclaredAsset, signal: AbortSignal) {
  const hash = createHash('sha256');
  let size = 0;
  let invalid = false;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (!Buffer.isBuffer(chunk) || chunk.length > declared.byteLength - size) {
        invalid = true;
        return done(new AssetValidationError());
      }
      size += chunk.length;
      hash.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      if (size !== declared.byteLength || hash.digest('hex') !== declared.sha256Hex) {
        invalid = true;
        return done(new AssetValidationError());
      }
      done();
    },
  });
  const relayError = (error: Error) => stream.destroy(error);
  const onEarlyClose = () => {
    if (!source.readableEnded) stream.destroy(new Error('ASSET_UPLOAD_ABORTED'));
  };
  source.once('error', relayError);
  source.once('close', onEarlyClose);
  addAbortSignal(signal, stream);
  source.pipe(stream);
  return {
    stream,
    invalid: () => invalid,
    close() {
      source.unpipe(stream);
      source.removeListener('error', relayError);
      source.removeListener('close', onEarlyClose);
      stream.destroy();
    },
  };
}
