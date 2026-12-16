import type { RequestMetrics } from "./metrics";

// Keep the producer’s response labels aligned with the values accepted by consumers.
const protocols = ['unknown', 'SSE', 'other'] as const;
// Protocol recorded before and after response headers.
export type ResponseProtocol = (typeof protocols)[number];

// Share the raw read modes with their decoded counterparts.
const streamReadModes = ['reader', 'iterator'] as const;
// Ways the application can consume a tracked stream.
export type StreamReadMode = (typeof streamReadModes)[number];
// Accept the full set of body observations, including reads through a decoder.
const modes = [
  'unread', ...streamReadModes, 'decoded',
  ...streamReadModes.map((mode) => `decoded-${mode}` as const),
] as const;
// Consumption method and whether a decoder sits upstream.
type BodyConsumptionMode = (typeof modes)[number];

// Use the same operation names for final outcomes and wire reasons.
const unsupportedBodyOperations = ['pipe-through', 'pipe-to', 'tee', 'clone', 'body-method'] as const;
// Native operations capture cannot follow.
type UnsupportedBodyOperation = (typeof unsupportedBodyOperations)[number];
// Reuse the outcome label that requires an operation reason.
const unsupportedConsumption = 'unsupported-consumption';

// List the only non-null reasons the capture hook can publish for each phase.
const phaseReasons = {
  [unsupportedConsumption]: unsupportedBodyOperations,
  complete: ['terminal-marker-abort', 'terminal-marker-cancel'],
  partial: ['iterator-released'],
} as const;
// Optional detail attached to a progress or final snapshot.
type CaptureReason = (typeof phaseReasons)[keyof typeof phaseReasons][number] | null;

// Keep in-flight phases available to consumers without treating them as final outcomes.
const progressPhases = ['pending', 'headers', 'streaming', 'partial'] as const;
// Snapshots emitted before a request is finalized.
type CaptureProgressPhase = (typeof progressPhases)[number];
// Separate outcomes that can be emitted without a reason from those that require one.
const finalPhasesWithoutReason = [
  'complete', 'unconfirmed-eof', 'fetch-error', 'http-error',
  'unsupported-body', 'aborted', 'cancelled', 'read-error',
] as const;
// Final outcomes that need no caller-supplied reason.
type FinalPhaseWithoutReason = (typeof finalPhasesWithoutReason)[number];

// Validate snapshots against all phases the capture producer can emit.
const phases = [...progressPhases, ...finalPhasesWithoutReason, unsupportedConsumption] as const;
// Lifecycle labels sent on the metrics event.
type CapturePhase = CaptureProgressPhase | CaptureOutcome['kind'];

// Keep active requests in session storage until the capture reports a final outcome.
export function isProgressPhase(phase: CapturePhase): phase is CaptureProgressPhase {
  return isOneOf(progressPhases, phase);
}

// Finalization input. Unsupported consumption requires a reason.
export type CaptureOutcome =
  | { kind: FinalPhaseWithoutReason }
  | { kind: typeof unsupportedConsumption; reason: UnsupportedBodyOperation };

// Metadata published to the panel for one request.
export interface CaptureSnapshot {
    // Identifier unique to the capture installation.
    id: string;
    // Order cumulative updates even when several have the same elapsed time.
    seq: number;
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
    metrics: RequestMetrics;
  }

// Narrow an untrusted value to the literals listed by the schema.
function isOneOf<T>(options: readonly T[], value: unknown): value is T {
  return options.some((option) => option === value);
}

// Allow field access only after checking the shape of incoming data.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Keep unavailable metrics distinct from invalid numbers.
function isMetric(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

// Mirror the producer’s phase and reason rules at the snapshot boundary.
function isCaptureReason(phase: CapturePhase, value: unknown): value is CaptureReason {
  if (value === null) return phase !== unsupportedConsumption && phase !== 'partial';

  switch (phase) {
    case unsupportedConsumption:
    case 'complete':
    case 'partial':
      return isOneOf<CaptureReason>(phaseReasons[phase], value);
    default:
      return false;
  }
}

// Counters measure whole units and may be unavailable on some read paths.
function isCounter(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
}

// Fetch uses zero for opaque responses and has no status before headers arrive.
function isHttpStatus(value: unknown): value is number | null {
  return value === null || value === 0 ||
    (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599);
}

// Give all snapshot consumers the same validation and metadata allowlist.
export function parseCaptureSnapshot(value: unknown): CaptureSnapshot | undefined {
  if (!isRecord(value)) return;
  // Read only snapshot fields that are allowed to cross into extension code.
  const { id, seq, phase, protocol, route, mode, reason, metrics } = value;
  if (
    typeof id !== 'string' || !/^r\d{1,10}$/.test(id) ||
    typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 ||
    !isOneOf(phases, phase) ||
    !isOneOf(protocols, protocol) ||
    !isOneOf(['conversation', 'conversation-f'], route) ||
    !isOneOf(modes, mode) ||
    !isCaptureReason(phase, reason) ||
    !isRecord(metrics)
  ) return;

  // Keep arbitrary nested data out of forwarded snapshots and exports.
  const { elapsedMs, headersMs, firstReadMs, firstEventMs, status, bodyBytes, chunks, sseEvents, decodedUnits } = metrics;
  const { firstVisibleTextMs = null } = metrics;
  if (
    !isMetric(firstVisibleTextMs) || !isMetric(elapsedMs) || !isMetric(headersMs) || !isMetric(firstReadMs) ||
    !isMetric(firstEventMs) || !isHttpStatus(status) || !isCounter(bodyBytes) ||
    !isCounter(chunks) || !isCounter(sseEvents) || !isCounter(decodedUnits)
  ) return;

  return {
    id, seq, phase, protocol, route, mode, reason,
    metrics: { elapsedMs, headersMs, firstReadMs, firstEventMs, firstVisibleTextMs, status, bodyBytes, chunks, sseEvents, decodedUnits },
  };
}
