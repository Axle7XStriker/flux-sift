import type { CaptureSnapshot } from "./schema";

// Window events carry JSON metadata between the page hook and the overlay.
export const CAPTURE_EVENT = 'flux-sift:capture:v1';
// The panel requests a fresh status when it mounts or the user checks the hook.
export const PING_EVENT = 'flux-sift:ping:v1';
// Capture answers with its version and whether its fetch wrapper is still installed.
export const READY_EVENT = 'flux-sift:ready:v1';

// Extension messages used by consumers of captured request metadata.
export type Message =
    | { type: "CAPTURE_SNAPSHOT"; payload: CaptureSnapshot }
    | { type: "SET_CAPTURING"; tabId: number; enabled: boolean }
    | { type: "GET_SNAPSHOT"; tabId: number }
    | { type: "CLEAR_HISTORY" }
    | { type: "EXPORT_HISTORY" };
