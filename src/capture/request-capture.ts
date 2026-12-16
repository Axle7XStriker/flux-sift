import type { CaptureOutcome, CaptureSnapshot, ResponseProtocol, StreamReadMode } from '../shared/schema';
import type { SseProviderAdapter } from '../providers/types';
import { SseFramer } from './sse-framer';

// One request record follows a response through fetch, reads, decoding and cancellation.
export class RequestCapture {
  // Anchor every published duration to fetch entry on the same monotonic clock.
  private readonly startedAt = performance.now();
  // Number snapshots within this request so the worker can reject stale deliveries.
  private seq = 0;
  // Space progress notifications apart during high-frequency reads.
  private lastStreamingSnapshotAt = 0;
  // The parser owns framing state across chunk boundaries for this response alone.
  private readonly framer: SseFramer;
  // Headers determine whether subsequent reads can be measured as SSE.
  private protocol: ResponseProtocol = 'unknown';
  // Counters start at zero. Timing fields stay null until the corresponding event occurs.
  private readonly metrics: Omit<CaptureSnapshot['metrics'], 'sseEvents' | 'elapsedMs'> & { chunks: number } = {
    headersMs: null,
    firstReadMs: null,
    firstEventMs: null,
    firstVisibleTextMs: null,
    status: null,
    bodyBytes: 0,
    decodedUnits: null,
    chunks: 0,
  };
  // Stream hooks consult the current mode before transferring observation to a decoder.
  mode: CaptureSnapshot['mode'] = 'unread';
  // Competing completion paths must emit only one final snapshot.
  private finished = false;
  get finalized(): boolean {
    return this.finished;
  }

  // A pending read can reach EOF before its cancellation promise settles.
  cancellationPending = false;
  // Release the request signal's reference to this capture when it finishes.
  removeAbortListener: (() => void) | undefined;

  private release(): void {
    this.finished = true;
    this.framer.stopCheckingText();
    this.removeAbortListener?.();
    this.removeAbortListener = undefined;
  }

  // Bind the safe route label, page-local ID and publication callback to this request.
  constructor(
    private readonly id: string,
    private readonly route: string,
    provider: SseProviderAdapter,
    private readonly emit: (snapshot: CaptureSnapshot) => void,
  ) {
    this.framer = new SseFramer(provider.terminalSseData, provider.createVisibleTextDetector?.());
  }

  // The stream hook consults framing before classifying an EOF.
  get terminalMarkerSeen(): boolean {
    return this.framer.terminalMarkerSeen;
  }

  // Quantize observed timings to milliseconds for publication.
  private elapsed(at = performance.now()): number {
    return Math.round(at - this.startedAt);
  }

  // Capture the response metadata before selecting a final outcome or observing its body.
  recordHeaders(status: number, protocol: ResponseProtocol, receivedAt: number): void {
    this.metrics.headersMs = this.elapsed(receivedAt);
    this.metrics.status = status;
    this.protocol = protocol;
  }

  // Preserve the upstream decoder when the app selects a reader or iterator.
  setMode(mode: StreamReadMode): void {
    this.mode = this.mode.startsWith('decoded') ? `decoded-${mode}` : mode;
  }

  // Once the decoder owns the byte stream, only downstream text units are observable.
  setDecoded(decoderKeepsBom: boolean): void {
    if (!decoderKeepsBom) this.framer.skipBomCheck();
    this.mode = 'decoded';
    this.metrics.bodyBytes = null;
    this.metrics.decodedUnits = 0;
    this.publish('headers');
  }

  // Count and frame only nonempty chunks that the application has already read.
  recordChunk(value: unknown): void {
    if (this.finalized) return;
    const observedAt = performance.now();
    if (typeof value === 'string') {
      if (!value.length) return;
      this.metrics.firstReadMs ??= this.elapsed(observedAt);
      this.metrics.bodyBytes = null;
      this.metrics.decodedUnits = (this.metrics.decodedUnits ?? 0) + value.length;
      this.framer.consumeText(value);
    } else if (ArrayBuffer.isView(value) && value.byteLength) {
      this.metrics.firstReadMs ??= this.elapsed(observedAt);
      this.metrics.bodyBytes = (this.metrics.bodyBytes ?? 0) + value.byteLength;
      this.framer.consumeBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    } else return;
    this.metrics.chunks++;
    if (this.framer.sseEvents > 0) this.metrics.firstEventMs ??= this.elapsed(observedAt);
    const firstVisibleText = this.metrics.firstVisibleTextMs === null && this.framer.visibleTextSeen;
    if (firstVisibleText) this.metrics.firstVisibleTextMs = this.elapsed(observedAt);

    if (this.metrics.chunks === 1 || firstVisibleText || observedAt - this.lastStreamingSnapshotAt >= 100) {
      this.lastStreamingSnapshotAt = observedAt;
      this.publish('streaming');
    }
  }

  // Publish an independent snapshot so later reads cannot change previously emitted metrics.
  publish(phase: CaptureSnapshot['phase'], reason: CaptureSnapshot['reason'] = null): void {
    this.emit({
      id: this.id,
      seq: ++this.seq,
      route: this.route,
      protocol: this.protocol,
      mode: this.mode,
      phase,
      reason,
      metrics: { ...this.metrics, sseEvents: this.framer.sseEvents, elapsedMs: this.elapsed() },
    });
  }

  // A provider marker confirms completion even if the application subsequently aborts or cancels.
  finish(outcome: CaptureOutcome): void {
    if (this.finalized) return;
    this.release();
    if (this.terminalMarkerSeen && (outcome.kind === 'aborted' || outcome.kind === 'cancelled')) {
      this.publish('complete', outcome.kind === 'aborted' ? 'terminal-marker-abort' : 'terminal-marker-cancel');
    } else {
      this.publish(outcome.kind, outcome.kind === 'unsupported-consumption' ? outcome.reason : null);
    }
  }
}
