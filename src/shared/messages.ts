import type { CaptureSnapshot } from "./schema";

// Window events carry JSON metadata from the page hook to the isolated bridge.
export const CAPTURE_EVENT = 'flux-sift:capture:v1';
// Capture diagnostics can request the current hook status.
export const PING_EVENT = 'flux-sift:ping:v1';
// Capture answers with its version and whether its fetch wrapper is still installed.
export const READY_EVENT = 'flux-sift:ready:v1';

// Extension messages used by consumers of captured request metadata.
export type Message =
    | { type: "CAPTURE_SNAPSHOT"; payload: CaptureSnapshot; retryGeneration?: string }
    | { type: "SET_CAPTURING"; tabId: number; enabled: boolean }
    | { type: "GET_SNAPSHOT"; tabId: number }
    | { type: "CLEAR_HISTORY" }
    | { type: "EXPORT_HISTORY" };

// Chrome supplies the tab and document scope. The worker assigns the recording generation.
export interface RequestRecord {
    // Associate the request with its tab’s recording controls.
    tabId: number;
    // Distinguish requests whose page-local IDs repeat after navigation.
    documentId: string;
    // Bind the request to the recording that admitted it.
    generation: string;
    // Keep the latest allowlisted metrics and lifecycle state with the request identity.
    snapshot: CaptureSnapshot;
}

// Give extension clients explicit outcomes for commands, queries, and exports.
export type WorkerResponse =
    | { ok: false; error: string; retryGeneration?: string }
    | { ok: true }
    | { ok: true; capturing: boolean; active: RequestRecord[]; history: RequestRecord[] }
    | { ok: true; history: RequestRecord[] };
