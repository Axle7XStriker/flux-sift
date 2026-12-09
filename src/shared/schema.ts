import type { RequestMetrics } from "./metrics";

// Protocol recorded before and after response headers.
export type ResponseProtocol = 'unknown' | 'SSE' | 'other';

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
    metrics: RequestMetrics;
  }
