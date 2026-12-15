import type { CaptureSnapshot } from "./schema";

// Window events carry JSON metadata from the page hook to the isolated bridge.
export const CAPTURE_EVENT = 'flux-sift:capture:v1';
// Capture diagnostics can request the current hook status.
export const PING_EVENT = 'flux-sift:ping:v1';
// Capture answers with its version and whether its fetch wrapper is still installed.
export const READY_EVENT = 'flux-sift:ready:v1';

// Extension messages used by consumers of captured request metadata.
export type Message =
    | { type: "CAPTURE_SNAPSHOT"; payload: CaptureSnapshot }
    | { type: "GET_SNAPSHOT"; tabId: number }
    | { type: "CLEAR_HISTORY" }
    | { type: "EXPORT_HISTORY" };

// Chrome supplies the tab and document scope.
export interface RequestRecord {
    tabId: number;
    // Distinguish requests whose page-local IDs repeat after navigation.
    documentId: string;
    // Keep the latest allowlisted metrics and lifecycle state with the request identity.
    snapshot: CaptureSnapshot;
}

// Give extension clients explicit outcomes for commands, queries, and exports.
export type WorkerResponse =
    | { ok: false; error: string }
    | { ok: true }
    | { ok: true; active: RequestRecord[]; history: RequestRecord[] }
    | { ok: true; history: RequestRecord[] };
