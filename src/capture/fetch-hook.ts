import type { SseProviderAdapter } from '../providers/types';
import type { CaptureSnapshot } from '../shared/schema';
import { observePromise } from './observe-promise';
import { RequestCapture } from './request-capture';
import { hasRequestInitAccessor } from './request-init';

// Observe fetch settlement and register SSE bodies for subsequent application reads.
export function installFetchHook(
  provider: SseProviderAdapter,
  captureByStream: WeakMap<ReadableStream<unknown>, RequestCapture>,
  recordingGeneration: () => string | null,
  publish: (snapshot: CaptureSnapshot) => void,
): typeof fetch {
  // Forward with the original receiver, argument list and promise identity.
  const nativeFetch = window.fetch;
  // Request IDs are local to this installation and never include the conversation URL.
  let serial = 0;

  // Track matching requests while forwarding all fetch calls unchanged.
  function fetchHook(this: Window, ...args: Parameters<typeof fetch>): ReturnType<typeof fetch> {
    const generation = recordingGeneration();
    if (generation === null) return nativeFetch.apply(this, args);
    // Fetch inputs used for routing and abort detection.
    const [input, init] = args;
    // Provider route label, or null if the request is outside capture.
    let route: string | null = null;
    // The effective fetch signal distinguishes aborts from network failures.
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
    if (!route) return nativeFetch.apply(this, args);
    // Give each routed request its own clock, counters and SSE framer.
    const capture = new RequestCapture(`r${++serial}`, route, provider.terminalSseData, publish,
      () => recordingGeneration() === generation);
    capture.publish('pending');
    // Native fetch promise returned to the application.
    let promise: ReturnType<typeof fetch>;
    try {
      promise = nativeFetch.apply(this, args);
    } catch (error) {
      capture.finish({ kind: 'fetch-error' });
      throw error;
    }
    return observePromise(
      promise,
      (response) => {
        if (capture.finalized) return;
        // Sample at settlement before content-type parsing or provider code can delay the clock.
        const receivedAt = performance.now();
        // The adapter decides whether the body has framing we can measure.
        const protocol = provider.classifyResponseProtocol(response.headers.get('content-type'));
        capture.recordHeaders(response.status, protocol, receivedAt);
        if (!response.ok) {
          capture.finish({ kind: 'http-error' });
          return;
        }
        if (!response.body || protocol !== 'SSE') {
          capture.finish({ kind: 'unsupported-body' });
          return;
        }
        captureByStream.set(response.body, capture);
        capture.publish('headers');
        if (signal) {
          // Only finalize the observation when the application aborts.
          const onAbort = () => capture.finish({ kind: 'aborted' });
          if (signal.aborted) onAbort();
          else {
            signal.addEventListener('abort', onAbort, { once: true });
            capture.removeAbortListener = () => signal.removeEventListener('abort', onAbort);
          }
        }
      },
      () => capture.finish({ kind: signal?.aborted ? 'aborted' : 'fetch-error' }),
    );
  }
  window.fetch = fetchHook;

  return fetchHook;
}
