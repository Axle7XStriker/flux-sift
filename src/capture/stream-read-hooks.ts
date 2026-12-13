import type { RequestCapture } from './request-capture';
import { observePromise } from './observe-promise';

// Attach observers to application reads and cancellation without acquiring a reader ourselves.
export function installStreamReadHooks(
  captureByStream: WeakMap<ReadableStream<unknown>, RequestCapture>,
): void {
  // All streams on the page share this prototype, including streams returned by decoders.
  const readableStreamProto = ReadableStream.prototype;
  // Delegate to the methods installed when capture began to preserve receivers, arguments and results.
  const original = {
    getReader: readableStreamProto.getReader,
    values: readableStreamProto.values,
    iterator: readableStreamProto[Symbol.asyncIterator],
    cancel: readableStreamProto.cancel,
  };
  // Avoid counting a read twice if the application receives an already observed reader.
  const wrappedReaders = new WeakMap<ReadableStreamReader<unknown>, { released: boolean; releaseObserved: boolean }>();
  // The two iterator factories may return the same object.
  const wrappedIterators = new WeakSet<ReturnType<ReadableStream<unknown>['values']>>();

  // Require a provider marker to confirm completion at EOF.
  function observeRead(
    state: RequestCapture,
    result: ReadableStreamReadResult<unknown> | IteratorResult<unknown, unknown>,
    iteratorRead = false,
  ): void {
    if (state.finalized) return;
    if (result.done) {
      if (iteratorRead || !state.cancellationPending) {
        state.finish({ kind: state.terminalMarkerSeen ? 'complete' : 'unconfirmed-eof' });
      }
    } else state.recordChunk(result.value);
  }

  // Keep native cancellation results and record their outcome.
  function observeCancellation<T>(state: RequestCapture, promise: Promise<T>): Promise<T> {
    if (state.cancellationPending || state.finalized) return promise;
    state.cancellationPending = true;
    return observePromise(
      promise,
      () => state.finish({ kind: 'cancelled' }),
      () => state.finish({ kind: 'read-error' }),
    );
  }

  for (const prototype of [ReadableStreamDefaultReader.prototype, ReadableStreamBYOBReader.prototype]) {
    const releaseLock = prototype.releaseLock;
    prototype.releaseLock = function (this: ReadableStreamReader<unknown>) {
      const lock = wrappedReaders.get(this);
      if (lock) {
        lock.released = true;
        // An already rejected closed promise runs before this marker. Release rejects it after the marker.
        queueMicrotask(() => { lock.releaseObserved = true; });
      }
      releaseLock.call(this);
    };
  }

  // Preserve the native default and BYOB overloads.
  function getReader(this: ReadableStream<unknown>, options: { mode: 'byob' }): ReadableStreamBYOBReader;
  function getReader(this: ReadableStream<unknown>): ReadableStreamDefaultReader<unknown>;
  function getReader(
    this: ReadableStream<unknown>,
    options?: ReadableStreamGetReaderOptions,
  ): ReadableStreamReader<unknown>;

  // Instrument readers only when their source belongs to a tracked request.
  function getReader(
    this: ReadableStream<unknown>,
    ...args: [ReadableStreamGetReaderOptions?]
  ): ReadableStreamReader<unknown> {
    // Return the exact reader chosen by the native default or BYOB overload.
    const reader = original.getReader.apply(this, args);
    // Ignore readers for streams outside provider capture.
    const state = captureByStream.get(this);
    if (!state || state.finalized || wrappedReaders.has(reader)) return reader;
    const lock = { released: false, releaseObserved: false };
    wrappedReaders.set(reader, lock);
    state.setMode('reader');

    // Call the original read so default and BYOB readers retain their native semantics.
    const read = reader.read;
    // Use the reader's own cancellation method so its promise and rejection propagate.
    const cancel = reader.cancel;
    // Observe source errors even if the application never issues another read.
    observePromise(reader.closed, () => {}, () => {
      if (!lock.releaseObserved) state.finish({ kind: 'read-error' });
    });
    // Observe a read after the native reader settles.
    reader.read = function (this: ReadableStreamReader<unknown>, ...readArgs: unknown[]) {
      // Native read promise, including BYOB results.
      const promise: Promise<ReadableStreamReadResult<unknown>> = Reflect.apply(read, this, readArgs);
      if (this !== reader || lock.released) return promise;
      return observePromise(
        promise,
        (result) => observeRead(state, result),
        () => {}, // Argument errors can reject native reads without failing the body.
      );
    };
    // Observe cancellation through this reader.
    reader.cancel = function (...cancelArgs) {
      // Tap the cancellation result only when this reader still owns the lock.
      const promise = cancel.apply(this, cancelArgs);
      return this === reader && !lock.released
        ? observeCancellation(state, promise) : promise;
    };
    return reader;
  }
  readableStreamProto.getReader = getReader;

  // Observe either native iterator factory while preserving its options.
  function wrapIterator(native: typeof readableStreamProto.values): typeof readableStreamProto.values {
    // Wrap one iterator created by the application.
    return function <R>(this: ReadableStream<R>, ...args: Parameters<typeof native>): ReturnType<ReadableStream<R>['values']> {
      // Leave unrelated streams and their options entirely to the original factory.
      const state = captureByStream.get(this);
      if (!state || state.finalized) return Reflect.apply(native, this, args);

      // Record the policy when the native factory reads it, including an inherited getter.
      let preventCancel = false;
      const [options] = args;
      if (options !== null && (typeof options === 'object' || typeof options === 'function')) {
        args[0] = new Proxy(options, {
          get(target, key) {
            // Run getters with their original receiver and return the original value for validation.
            const value = Reflect.get(target, key, target);
            if (key === 'preventCancel') preventCancel = Boolean(value);
            return value;
          },
        });
      }
      // Return the application's native iterator, including its early-return behavior.
      const it: ReturnType<ReadableStream<R>['values']> = Reflect.apply(native, this, args);
      if (wrappedIterators.has(it)) return it;
      wrappedIterators.add(it);
      state.setMode('iterator');

      // Advance the native iterator exactly once for each application request.
      const next = it.next;
      // Some iterators expose an explicit early-return operation.
      const stop = it.return;
      let returning = false;
      // Observe one application-driven iterator step.
      it.next = function (...nextArgs) {
        const promise = next.apply(this, nextArgs);
        if (this !== it || returning) return promise;
        return observePromise(
          promise,
          (result) => observeRead(state, result, true),
          () => state.finish({ kind: 'read-error' }),
        );
      };
      if (stop) {
        // Track early exit and preserve preventCancel behavior.
        it.return = function (...returnArgs) {
          const promise = stop.apply(this, returnArgs);
          if (this !== it || returning) return promise;
          returning = true;
          if (!preventCancel) return observeCancellation(state, promise);
          return observePromise(
            promise,
            () => {
              if (!state.finalized) state.publish('partial', 'iterator-released');
            },
            () => state.finish({ kind: 'read-error' }),
          );
        };
      }
      return it;
    };
  }

  if (original.values) readableStreamProto.values = wrapIterator(original.values);
  if (original.iterator) readableStreamProto[Symbol.asyncIterator] = wrapIterator(original.iterator);

  // Observe cancellation performed directly on the stream.
  readableStreamProto.cancel = function (...args) {
    // Only tracked streams can contribute a cancellation outcome.
    const state = captureByStream.get(this);
    // A locked stream rejects direct cancellation while its reader stays active.
    const wasLocked = state && this.locked;
    // Preserve the native cancellation promise even for untracked streams.
    const promise = original.cancel.apply(this, args);
    // Associate a direct cancellation with the source request.
    return state && !wasLocked ? observeCancellation(state, promise) : promise;
  };
}
