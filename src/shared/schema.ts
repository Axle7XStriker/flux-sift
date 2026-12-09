import type { RequestMetrics } from "./metrics";

// Keep the producer’s response labels aligned with the values accepted by consumers.
const protocols = ['unknown', 'SSE', 'other'] as const;
export type ResponseProtocol = (typeof protocols)[number];

// Share the raw read modes with their decoded counterparts.
const streamReadModes = ['reader', 'iterator'] as const;
export type StreamReadMode = (typeof streamReadModes)[number];
// Accept the full set of body observations, including reads through a decoder.
const modes = [
  'unread', ...streamReadModes, 'decoded',
  ...streamReadModes.map((mode) => `decoded-${mode}` as const),
] as const;
type BodyConsumptionMode = (typeof modes)[number];

// Use the same operation names for final outcomes and wire reasons.
const unsupportedBodyOperations = ['pipe-through', 'pipe-to', 'tee', 'clone', 'body-method'] as const;
type UnsupportedBodyOperation = (typeof unsupportedBodyOperations)[number];
// Allow consumers to distinguish unsupported operations from interruptions.
const reasons = [
  null, ...unsupportedBodyOperations,
  'terminal-marker-abort', 'terminal-marker-cancel', 'iterator-released',
] as const;
type CaptureReason = (typeof reasons)[number];

// Keep in-flight phases available to consumers without treating them as final outcomes.
const progressPhases = ['pending', 'headers', 'streaming', 'partial'] as const;
// Separate outcomes that can be emitted without a reason from those that require one.
const finalPhasesWithoutReason = [
  'complete', 'unconfirmed-eof', 'fetch-error', 'http-error',
  'unsupported-body', 'aborted', 'cancelled', 'read-error',
] as const;
// Reuse the outcome label that requires an operation reason.
const unsupportedConsumption = 'unsupported-consumption';
// Validate snapshots against all phases the capture producer can emit.
const phases = [...progressPhases, ...finalPhasesWithoutReason, unsupportedConsumption] as const;
type CapturePhase = (typeof phases)[number];

export type CaptureOutcome =
  | { kind: (typeof finalPhasesWithoutReason)[number] }
  | { kind: typeof unsupportedConsumption; reason: UnsupportedBodyOperation };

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

// Give all snapshot consumers the same validation and metadata allowlist.
export function parseCaptureSnapshot(value: unknown): CaptureSnapshot | undefined {
  if (!isRecord(value)) return;
  // Read only snapshot fields that are allowed to cross into extension code.
  const { id, phase, protocol, route, mode, reason, metrics } = value;
  if (
    typeof id !== 'string' || !/^r\d{1,10}$/.test(id) ||
    !isOneOf(phases, phase) ||
    !isOneOf(protocols, protocol) ||
    !isOneOf(['conversation', 'conversation-f'], route) ||
    !isOneOf(modes, mode) ||
    !isOneOf(reasons, reason) ||
    !isRecord(metrics)
  ) return;

  // Keep arbitrary nested data out of forwarded snapshots and exports.
  const { elapsedMs, headersMs, firstReadMs, firstEventMs, status, bodyBytes, chunks, sseEvents, decodedUnits } = metrics;
  if (
    !isMetric(elapsedMs) || !isMetric(headersMs) || !isMetric(firstReadMs) ||
    !isMetric(firstEventMs) || !isMetric(status) || !isMetric(bodyBytes) ||
    !isMetric(chunks) || !isMetric(sseEvents) || !isMetric(decodedUnits)
  ) return;

  return {
    id, phase, protocol, route, mode, reason,
    metrics: { elapsedMs, headersMs, firstReadMs, firstEventMs, status, bodyBytes, chunks, sseEvents, decodedUnits },
  };
}
