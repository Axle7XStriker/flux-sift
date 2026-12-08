import { hasRequestInitAccessor } from './request-init';
import type { CaptureOutcome, CaptureSnapshot, SseProviderAdapter, StreamReadMode } from './types';

// Mutable request metrics and framing state, owned by one observed response.
interface CaptureState
  extends Pick<
    CaptureSnapshot,
    | 'id'
    | 'route'
    | 'mode'
    | 'reason'
    | 'protocol'
    | 'status'
    | 'headers'
    | 'firstRead'
    | 'firstEvent'
    | 'bytes'
    | 'decodedUnits'
  > {
  // Monotonic timestamp at fetch entry.
  startedAt: number;
  // Number of non-empty application reads.
  chunks: number;
  // Number of complete SSE frames with a data field.
  events: number;
  // Monotonic timestamp of the most recent streaming snapshot.
  lastStreamingSnapshotAt: number;
  // Current SSE line length across chunks.
  lineLen: number;
  // Whether the current prefix still matches the SSE data field.
  matchesDataFieldPrefix: boolean;
  // Whether the line still matches the marker with a separator space.
  matchesSpacedMarker: boolean;
  // Whether the line still matches the marker without a separator space.
  matchesUnspacedMarker: boolean;
  // Whether the current frame has no data, only the marker, or ordinary data.
  frameDataKind: 'empty' | 'marker' | 'data';
  // Whether any complete frame contained the terminal marker.
  terminalMarkerSeen: boolean;
  // Whether an immediately following LF belongs to the same line ending.
  prevCR: boolean;
  // Matched UTF-8 BOM prefix length, or null after the initial check.
  bomPrefixLength: number | null;
  // Whether the final snapshot has already been published.
  finalized: boolean;
  // Wait for an initiated cancellation before interpreting a pending read's EOF.
  cancellationPending: boolean;
  // Removes the abort listener when the request finishes.
  removeAbortListener?: () => void;
}

// Native stream iterator type used to track wrapped iterators.
type StreamIterator = ReturnType<ReadableStream<unknown>['values']>;
// Argument tuple forwarded to the original fetch.
type FetchArgs = Parameters<typeof fetch>;

// Install one observer in the page world using the supplied provider rules.
export function initializeCapture(provider: SseProviderAdapter): void {
  // Observe existing app consumption. Never clone, tee, drain or transmit a body.
  // Shared symbol that prevents duplicate installation in this page.
  const FLAG = Symbol.for('flux-sift.capture.v1');
  if (Reflect.get(window, FLAG)) return;
  Reflect.set(window, FLAG, true);

  // Prototype shared by the application streams the observer sees.
  const readableStreamProto = ReadableStream.prototype;
  // Prototype shared by the application responses.
  const responseProto = Response.prototype;
  // Original methods used to preserve native calls and return values.
  const original = {
    fetch: window.fetch,
    getReader: readableStreamProto.getReader,
    cancel: readableStreamProto.cancel,
    values: readableStreamProto.values,
    iterator: readableStreamProto[Symbol.asyncIterator],
    pipeThrough: readableStreamProto.pipeThrough,
    pipeTo: readableStreamProto.pipeTo,
    tee: readableStreamProto.tee,
    clone: responseProto.clone,
  };

  // Map each response or decoded stream to the same request record.
  const captureByStream = new WeakMap<ReadableStream<unknown>, CaptureState>();
  // Remember readers already wrapped.
  const wrappedReaders = new WeakSet<ReadableStreamReader<unknown>>();
  // Remember iterators already wrapped.
  const wrappedIterators = new WeakSet<StreamIterator>();
  // DOM event name for capture snapshots.
  const channel = 'flux-sift:metrics:v1';
  // Per-page sequence used to identify requests.
  let serial = 0;
  // Measure rounded milliseconds relative to one request.
  const elapsed = (state: CaptureState): number => Math.round(performance.now() - state.startedAt);

  // Dispatch JSON metadata and isolate observer failures from the app.
  function emit(name: string, value: unknown): void {
    try {
      window.dispatchEvent(new CustomEvent(name, { detail: JSON.stringify(value) }));
    } catch {}
  }

  // Copy public metrics into a snapshot without including framing state.
  function publishSnapshot(state: CaptureState, phase: CaptureSnapshot['phase'], reason = state.reason) {
    emit(channel, {
      id: state.id,
      phase,
      elapsed: elapsed(state),
      headers: state.headers,
      firstRead: state.firstRead,
      firstEvent: state.firstEvent,
      status: state.status,
      bytes: state.bytes,
      decodedUnits: state.decodedUnits,
      chunks: state.chunks,
      events: state.events,
      protocol: state.protocol,
      route: state.route,
      mode: state.mode,
      reason,
    } satisfies CaptureSnapshot);
  }

  // Publish at most one final snapshot and release the abort listener.
  function finalizeCapture(state: CaptureState, end: CaptureOutcome): void {
    if (state.finalized) return;
    // Lifecycle outcome and transport reason can differ after a terminal marker.
    let phase: CaptureSnapshot['phase'] = end.kind;
    // Preserve the operation that stopped unsupported consumption.
    let reason: CaptureSnapshot['reason'] = end.kind === 'unsupported-consumption' ? end.reason : null;
    if (state.terminalMarkerSeen && (phase === 'aborted' || phase === 'cancelled')) {
      reason = phase === 'aborted' ? 'terminal-marker-abort' : 'terminal-marker-cancel';
      phase = 'complete';
    }
    state.finalized = true;
    state.reason = reason;
    state.removeAbortListener?.();
    publishSnapshot(state, phase);
  }

  // Compare against the provider's fixed marker without retaining payload text.
  const markerWithSpace = `data: ${provider.terminalSseData}`;
  // Alternate SSE encoding of the same marker.
  const markerWithoutSpace = `data:${provider.terminalSseData}`;
  // UTF-8 byte order mark allowed only at the start of the body.
  const bom = [0xef, 0xbb, 0xbf];

  // Commit an SSE line, count any completed frame, and reset line matching.
  function finishSseLine(state: CaptureState) {
    if (state.lineLen === 0) {
      if (state.frameDataKind !== 'empty') {
        state.events++;
        state.firstEvent ??= elapsed(state);
        state.terminalMarkerSeen ||= state.frameDataKind === 'marker';
      }
      state.frameDataKind = 'empty';
    } else if (state.matchesDataFieldPrefix && state.lineLen >= 4) {
      // A marker counts only when it is the frame's sole data line.
      const isMarkerLine =
        (state.matchesSpacedMarker && state.lineLen === markerWithSpace.length) ||
        (state.matchesUnspacedMarker && state.lineLen === markerWithoutSpace.length);
      state.frameDataKind = state.frameDataKind === 'empty' && isMarkerLine ? 'marker' : 'data';
    }
    state.lineLen = 0;
    state.matchesDataFieldPrefix = true;
    state.matchesSpacedMarker = true;
    state.matchesUnspacedMarker = true;
  }

  // Consume one byte or UTF-16 unit without buffering its text.
  function consumeSseUnit(state: CaptureState, unit: number) {
    if (unit === 10 && state.prevCR) {
      state.prevCR = false;
      return;
    }
    state.prevCR = false;
    if (unit === 13 || unit === 10) {
      finishSseLine(state);
      state.prevCR = unit === 13;
    } else {
      // Position in the line before consuming this unit.
      const i = state.lineLen++;
      if (i < 5 && unit !== 'data:'.charCodeAt(i)) state.matchesDataFieldPrefix = false;
      if (unit !== markerWithSpace.charCodeAt(i)) state.matchesSpacedMarker = false;
      if (unit !== markerWithoutSpace.charCodeAt(i)) state.matchesUnspacedMarker = false;
    }
  }

  // SSE allows one initial UTF-8 BOM. Recognize it across chunk boundaries.
  function consumeRawByte(state: CaptureState, byte: number) {
    // Copy the prefix length before ending BOM detection. A mismatch must be replayed as data.
    const prefixLength = state.bomPrefixLength;
    if (prefixLength !== null) {
      if (byte === bom[prefixLength]) {
        state.bomPrefixLength = prefixLength === bom.length - 1 ? null : prefixLength + 1;
        return;
      }
      state.bomPrefixLength = null;
      for (const prefixByte of bom.slice(0, prefixLength)) consumeSseUnit(state, prefixByte);
    }
    consumeSseUnit(state, byte);
  }

  // Account for an application read and feed its data into the framer.
  function recordBodyChunk(state: CaptureState, value: unknown) {
    if (state.finalized) return;
    // Distinguish decoded strings from raw buffer views.
    const isText = typeof value === 'string';
    if (isText ? !value.length : !(ArrayBuffer.isView(value) && value.byteLength)) return;
    state.firstRead ??= elapsed(state);
    state.chunks++;
    if (isText) {
      state.bytes = null;
      state.decodedUnits = (state.decodedUnits ?? 0) + value.length;
      for (let i = 0; i < value.length; i++) {
        // Next UTF-16 unit for matching the SSE framing literals.
        const unit = value.charCodeAt(i);
        if (state.bomPrefixLength !== null) {
          state.bomPrefixLength = null;
          if (unit === 0xfeff) continue;
        }
        consumeSseUnit(state, unit);
      }
    } else if (ArrayBuffer.isView(value)) {
      state.bytes = (state.bytes ?? 0) + value.byteLength;
      for (const unit of new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
        consumeRawByte(state, unit);
    }
    // Throttle progress events while always reporting the first observed chunk.
    const readTime = performance.now();
    if (state.chunks === 1 || readTime - state.lastStreamingSnapshotAt >= 100) {
      state.lastStreamingSnapshotAt = readTime;
      publishSnapshot(state, 'streaming');
    }
  }

  // Tap promise settlement and return the original promise to the caller.
  function observePromise<T>(p: Promise<T>, onOK: (value: T) => void, onErr: () => void): Promise<T> {
    p.then(
      (v) => {
        try {
          onOK(v);
        } catch {}
      },
      () => {
        try {
          onErr();
        } catch {}
      },
    );
    return p;
  }

  // Record the consumption method while preserving any decoded prefix.
  function setMode(state: CaptureState, mode: StreamReadMode) {
    state.mode = state.mode.startsWith('decoded') ? `decoded-${mode}` : mode;
  }

  // Track matching requests while forwarding all fetch calls unchanged.
  function fetchHook(this: Window, ...args: FetchArgs): ReturnType<typeof fetch> {
    // Fetch inputs used for routing and abort detection.
    const [input, init] = args;
    // Provider route label, or null if the request is outside capture.
    let route: string | null = null;
    let signal: AbortSignal | null | undefined;
    try {
      if (!hasRequestInitAccessor(init, 'signal')) {
        // Only undefined inherits the input Request's signal. Null explicitly replaces it.
        const overrideSignal = init?.signal;
        signal =
          overrideSignal === undefined && input instanceof Request ? input.signal : overrideSignal;
        route = provider.matchRequestRoute(input, init, document.baseURI);
      }
    } catch {
      // If request inspection fails, still let the browser handle the request.
    }
    if (!route) return original.fetch.apply(this, args);
    // Independent metrics and parser state for this request.
    const state: CaptureState = {
      id: `r${++serial}`,
      route,
      mode: 'unread',
      reason: null,
      protocol: 'unknown',
      status: null,
      startedAt: performance.now(),
      headers: null,
      firstRead: null,
      firstEvent: null,
      bytes: 0,
      decodedUnits: null,
      chunks: 0,
      events: 0,
      lastStreamingSnapshotAt: 0,
      lineLen: 0,
      matchesDataFieldPrefix: true,
      matchesSpacedMarker: true,
      matchesUnspacedMarker: true,
      frameDataKind: 'empty',
      terminalMarkerSeen: false,
      prevCR: false,
      bomPrefixLength: 0,
      finalized: false,
      cancellationPending: false,
    };
    publishSnapshot(state, 'pending');
    // Native fetch promise returned to the application.
    let promise: ReturnType<typeof fetch>;
    try {
      promise = original.fetch.apply(this, args);
    } catch (error) {
      finalizeCapture(state, { kind: 'fetch-error' });
      throw error;
    }
    return observePromise(
      promise,
      (response) => {
        state.headers = elapsed(state);
        state.status = response.status;
        state.protocol = provider.classifyResponseProtocol(response.headers.get('content-type'));
        if (!response.ok) {
          finalizeCapture(state, { kind: 'http-error' });
          return;
        }
        if (!response.body || state.protocol !== 'SSE') {
          finalizeCapture(state, { kind: 'unsupported-body' });
          return;
        }
        captureByStream.set(response.body, state);
        publishSnapshot(state, 'headers');
        if (signal) {
          // Only finalize the observation when the application aborts.
          const onAbort = () => finalizeCapture(state, { kind: 'aborted' });
          if (signal.aborted) onAbort();
          else {
            signal.addEventListener('abort', onAbort, { once: true });
            state.removeAbortListener = () => signal.removeEventListener('abort', onAbort);
          }
        }
      },
      () => finalizeCapture(state, { kind: signal?.aborted ? 'aborted' : 'fetch-error' }),
    );
  }
  window.fetch = fetchHook;

  // Require a provider marker to confirm completion at EOF.
  function observeRead(
    state: CaptureState,
    result: ReadableStreamReadResult<unknown> | IteratorResult<unknown, unknown>,
  ): void {
    if (result.done) {
      if (!state.cancellationPending) {
        finalizeCapture(state, { kind: state.terminalMarkerSeen ? 'complete' : 'unconfirmed-eof' });
      }
    } else recordBodyChunk(state, result.value);
  }

  // Keep native cancellation results and record their outcome.
  function observeCancellation(state: CaptureState, promise: Promise<void>): Promise<void> {
    state.cancellationPending = true;
    return observePromise(
      promise,
      () => finalizeCapture(state, { kind: 'cancelled' }),
      () => finalizeCapture(state, { kind: 'read-error' }),
    );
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
    // Native reader and the capture record for its source stream.
    const reader = original.getReader.apply(this, args);
    const state = captureByStream.get(this);
    if (!state || state.finalized || wrappedReaders.has(reader)) return reader;
    wrappedReaders.add(reader);
    setMode(state, 'reader');

    // Save reader methods before replacing them.
    const read = reader.read;
    const cancel = reader.cancel;
    const releaseLock = reader.releaseLock;
    let released = false;
    reader.releaseLock = function (this: ReadableStreamReader<unknown>) {
      releaseLock.call(this);
      if (this === reader) released = true;
    };
    // Observe a read after the native reader settles.
    reader.read = function (this: ReadableStreamReader<unknown>, ...readArgs: unknown[]) {
      // Native read promise, including BYOB results.
      const promise: Promise<ReadableStreamReadResult<unknown>> = Reflect.apply(read, this, readArgs);
      if (this !== reader || released) return promise;
      return observePromise(
        promise,
        (result) => observeRead(state, result),
        () => {
          if (!released) finalizeCapture(state, { kind: 'read-error' });
        },
      );
    };
    // Observe cancellation through this reader.
    reader.cancel = function (...cancelArgs) {
      const promise = cancel.apply(this, cancelArgs);
      return this === reader && !released ? observeCancellation(state, promise) : promise;
    };
    return reader;
  }
  readableStreamProto.getReader = getReader;

  // Observe either native iterator factory while preserving its options.
  function wrapIterator(native: typeof readableStreamProto.values): typeof readableStreamProto.values {
    // Wrap one iterator created by the application.
    return function <R>(this: ReadableStream<R>, ...args: Parameters<typeof native>) {
      // Iterator options determine whether returning cancels the stream.
      const [options] = args;
      // Native iterator and the associated request, if any.
      const it: ReturnType<ReadableStream<R>['values']> = Reflect.apply(native, this, args);
      const state = captureByStream.get(this);
      if (!state || state.finalized || wrappedIterators.has(it)) return it;
      wrappedIterators.add(it);
      setMode(state, 'iterator');

      // Save iterator methods before wrapping them.
      const next = it.next;
      const stop = it.return;
      // Observe one application-driven iterator step.
      it.next = function (...nextArgs) {
        return observePromise(
          next.apply(this, nextArgs),
          (result) => observeRead(state, result),
          () => finalizeCapture(state, { kind: 'read-error' }),
        );
      };
      if (stop) {
        // Track early exit and preserve preventCancel behavior.
        it.return = function (...returnArgs) {
          return observePromise(
            stop.apply(this, returnArgs),
            () => {
              if (!options?.preventCancel) finalizeCapture(state, { kind: 'cancelled' });
              else if (!state.finalized) publishSnapshot(state, 'partial', 'iterator-released');
            },
            () => finalizeCapture(state, { kind: 'read-error' }),
          );
        };
      }
      return it;
    };
  }

  if (original.values) readableStreamProto.values = wrapIterator(original.values);
  if (original.iterator) readableStreamProto[Symbol.asyncIterator] = wrapIterator(original.iterator);
  // Native TextDecoderStream preserves event framing. Observe only downstream
  // app reads; raw bytes cannot be recovered, so explicitly mark unavailable.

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
      if (
        typeof TextDecoderStream !== 'undefined' &&
        transform instanceof TextDecoderStream &&
        transform.encoding === 'utf-8' &&
        state.mode === 'unread'
      ) {
        captureByStream.delete(this);
        captureByStream.set(out, state);
        state.mode = 'decoded';
        state.bytes = null;
        state.decodedUnits = 0;
        publishSnapshot(state, 'headers');
      } else finalizeCapture(state, { kind: 'unsupported-consumption', reason: 'pipe-through' });
    }
    return out;
  };

  // Let the pipe run natively and mark its consumption unsupported.
  readableStreamProto.pipeTo = function (...args) {
    const state = captureByStream.get(this);
    const wasLocked = state && this.locked;
    // Return the pipe promise so application code still sees its result.
    const promise = original.pipeTo.apply(this, args);
    // Only report unsupported consumption for a tracked request.
    if (state && !wasLocked && this.locked) {
      finalizeCapture(state, { kind: 'unsupported-consumption', reason: 'pipe-to' });
    }
    return promise;
  };

  // Let the application split the stream and stop measuring that body.
  readableStreamProto.tee = function (...args) {
    // Keep the two native branches intact.
    const out = original.tee.apply(this, args);
    // Only report unsupported consumption for a tracked request.
    const state = captureByStream.get(this);
    if (state) finalizeCapture(state, { kind: 'unsupported-consumption', reason: 'tee' });
    return out;
  };

  // Let the application clone the response and stop measuring that body.
  responseProto.clone = function (...args) {
    // Identify the original body before cloning can replace it.
    const state = this.body && captureByStream.get(this.body);
    // Return the native clone to the application.
    const out = original.clone.apply(this, args);
    if (state) finalizeCapture(state, { kind: 'unsupported-consumption', reason: 'clone' });
    return out;
  };

  // Observe whole-body methods without reading the body independently.
  function wrapBodyMethod<R>(native: (this: Response) => Promise<R>) {
    // Delegate a whole-body read to its native method.
    return function (this: Response, ...args: []) {
      // Capture status belongs to the body the app is about to consume.
      const state = this.body && captureByStream.get(this.body);
      const wasUsed = state && this.bodyUsed;
      // Preserve the native read promise and its rejection.
      const promise = native.apply(this, args);
      if (state && !wasUsed && this.bodyUsed) {
        finalizeCapture(state, { kind: 'unsupported-consumption', reason: 'body-method' });
      }
      return promise;
    };
  }

  responseProto.text = wrapBodyMethod(responseProto.text);
  responseProto.json = wrapBodyMethod(responseProto.json);
  responseProto.arrayBuffer = wrapBodyMethod(responseProto.arrayBuffer);
  responseProto.blob = wrapBodyMethod(responseProto.blob);
  responseProto.formData = wrapBodyMethod(responseProto.formData);
  if (typeof responseProto.bytes === 'function')
    responseProto.bytes = wrapBodyMethod(responseProto.bytes);

  // Observe cancellation performed directly on the stream.
  readableStreamProto.cancel = function (...args) {
    const state = captureByStream.get(this);
    const wasLocked = state && this.locked;
    // Preserve the native cancellation promise even for untracked streams.
    const promise = original.cancel.apply(this, args);
    // Associate a direct cancellation with the source request.
    return state && !wasLocked ? observeCancellation(state, promise) : promise;
  };

  // Report whether the page still uses the installed fetch hook.
  function reportHookStatus() {
    emit('flux-sift:ready:v1', {
      version: '1.0.0',
      hook: window.fetch === fetchHook ? 'active' : 'replaced',
    });
  }
  window.addEventListener('flux-sift:ping:v1', reportHookStatus);
  reportHookStatus();
}
