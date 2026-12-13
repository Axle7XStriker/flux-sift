import type { RequestCapture } from './request-capture';
import { installResponseBodyHooks } from './response-body-hooks';
import { installStreamReadHooks } from './stream-read-hooks';

// Let fetch and every body consumer find the same request, including after UTF-8 decoding.
export function installStreamHooks(
  captureByStream: WeakMap<ReadableStream<unknown>, RequestCapture>,
  recordingGeneration: () => string | null,
): void {
  installStreamReadHooks(captureByStream);
  installResponseBodyHooks(captureByStream, recordingGeneration);

  // Transform and branching methods live on the prototype shared by all application streams.
  const readableStreamProto = ReadableStream.prototype;
  const decoderPrototype = typeof TextDecoderStream === 'undefined' ? undefined : TextDecoderStream.prototype;
  const decoderEncoding = decoderPrototype && Object.getOwnPropertyDescriptor(decoderPrototype, 'encoding')?.get;
  const decoderIgnoreBom = decoderPrototype && Object.getOwnPropertyDescriptor(decoderPrototype, 'ignoreBOM')?.get;
  // Delegate to the previous methods once per call so all native results and failures propagate.
  const original = {
    pipeThrough: readableStreamProto.pipeThrough,
    pipeTo: readableStreamProto.pipeTo,
    tee: readableStreamProto.tee,
  };

  // Transfer observation to an unread UTF-8 decoder output when possible.
  readableStreamProto.pipeThrough = function <R>(
    this: ReadableStream<unknown>,
    ...args: [ReadableWritablePair<R, unknown>, StreamPipeOptions?]
  ) {
    // Inspect the transform but forward the original argument tuple.
    const [transform] = args;
    // Look up the source stream before the native transform locks it.
    const state = captureByStream.get(this);
    // Result stream created by the native transform.
    const out: ReadableStream<R> = Reflect.apply(original.pipeThrough, this, args);
    if (state && !state.finalized) {
      if (state.mode === 'unread' && decoderEncoding && decoderIgnoreBom) {
        // The native getters brand-check the transform without invoking its own properties.
        try {
          if (decoderEncoding.call(transform) === 'utf-8') {
            const decoderKeepsBom: boolean = decoderIgnoreBom.call(transform);
            captureByStream.delete(this);
            captureByStream.set(out, state);
            state.setDecoded(decoderKeepsBom);
            return out;
          }
        } catch {
          // Other transforms do not have decoder state.
        }
      }
      state.finish({ kind: 'unsupported-consumption', reason: 'pipe-through' });
    }
    return out;
  };

  // Let the pipe run natively and mark its consumption unsupported.
  readableStreamProto.pipeTo = function (...args) {
    // The source stream identifies the request whose reads are being redirected.
    const state = captureByStream.get(this);
    // A rejected pipe on a locked stream leaves its current reader in control.
    const wasLocked = state && this.locked;
    // Return the pipe promise so application code still sees its result.
    const promise = original.pipeTo.apply(this, args);
    // Only report unsupported consumption for a tracked request.
    if (state && !wasLocked && this.locked) {
      state.finish({ kind: 'unsupported-consumption', reason: 'pipe-to' });
    }
    return promise;
  };

  // Let the application split the stream and stop measuring that body.
  readableStreamProto.tee = function (...args) {
    // Keep the two native branches intact.
    const out = original.tee.apply(this, args);
    // Only report unsupported consumption for a tracked request.
    const state = captureByStream.get(this);
    if (state) state.finish({ kind: 'unsupported-consumption', reason: 'tee' });
    return out;
  };
}
