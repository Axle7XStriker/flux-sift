// Protocol recorded before and after response headers.
type ResponseProtocol = 'unknown' | 'SSE' | 'other';

// Provider rules needed to observe an SSE fetch.
export interface SseProviderAdapter {
  // Return a safe route label for a supported request.
  matchRequestRoute(
    requestInput: RequestInfo | URL,
    requestInit: RequestInit | undefined,
    pageBaseUrl: string,
  ): string | null;
  // Select SSE framing from the response content type.
  classifyResponseProtocol(contentType: string | null): Exclude<ResponseProtocol, 'unknown'>;
  // Fixed data payload that marks a complete provider response.
  readonly terminalSseData: string;
}
// Ways the application can consume a tracked stream.
export type StreamReadMode = 'reader' | 'iterator';
// Consumption method and whether a decoder sits upstream.
type BodyConsumptionMode = 'unread' | StreamReadMode | 'decoded' | `decoded-${StreamReadMode}`;
// Native operations capture cannot follow.
type UnsupportedBodyOperation = 'pipe-through' | 'pipe-to' | 'tee' | 'clone' | 'body-method';
// Optional detail attached to a progress or final snapshot.
type CaptureReason =
  | UnsupportedBodyOperation
  | 'terminal-marker-abort'
  | 'terminal-marker-cancel'
  | 'iterator-released'
  | null;
// Snapshots emitted before a request is finalized.
type CaptureProgressPhase = 'pending' | 'headers' | 'streaming' | 'partial';
// Final outcomes that need no caller-supplied reason.
type FinalPhaseWithoutReason =
  | 'complete'
  | 'unconfirmed-eof'
  | 'fetch-error'
  | 'http-error'
  | 'unsupported-body'
  | 'aborted'
  | 'cancelled'
  | 'read-error';
// Finalization input. Unsupported consumption requires a reason.
export type CaptureOutcome =
  | { kind: FinalPhaseWithoutReason }
  | { kind: 'unsupported-consumption'; reason: UnsupportedBodyOperation };

// Lifecycle labels sent on the metrics event.
type CapturePhase = CaptureProgressPhase | CaptureOutcome['kind'];

// Metadata published to the panel for one request.
export interface CaptureSnapshot {
  // Identifier unique to the capture installation.
  id: string;
  // Request lifecycle at emission time.
  phase: CapturePhase;
  // Response protocol once known.
  protocol: ResponseProtocol;
  // Provider-supplied route label.
  route: string;
  // How the application is reading the body.
  mode: BodyConsumptionMode;
  // Detail for an interruption, alternate consumption, or terminal marker.
  reason: CaptureReason;
  // Milliseconds since the observed fetch began.
  elapsed: number | null;
  // Milliseconds until response headers arrived.
  headers: number | null;
  // Milliseconds until a non-empty app read.
  firstRead: number | null;
  // Milliseconds until a complete SSE data frame.
  firstEvent: number | null;
  // HTTP response status when available.
  status: number | null;
  // Raw body bytes if observable.
  bytes: number | null;
  // Non-empty reads observed so far.
  chunks: number | null;
  // Complete SSE data frames observed so far.
  events: number | null;
  // UTF-16 units observed on decoded streams.
  decodedUnits: number | null;
}
