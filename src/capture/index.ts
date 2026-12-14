import type { SseProviderAdapter } from '../providers/types';
import { CAPTURE_EVENT, PING_EVENT, READY_EVENT } from '../shared/messages';
import type { RequestCapture } from './request-capture';
import { installStreamHooks } from './stream-hooks';
import { installFetchHook } from './fetch-hook';

// Dispatch JSON metadata and isolate observer failures from the app.
function emit(name: string, value: unknown): void {
  try {
    window.dispatchEvent(new CustomEvent(name, { detail: JSON.stringify(value) }));
  } catch {}
}

// Install both sets of hooks once and answer readiness queries from the panel.
export function initializeCapture(
  provider: SseProviderAdapter,
  recordingGeneration: () => string | null | undefined,
  waitForRecording?: () => Promise<string | null>,
  onRecordingChanged?: (listener: () => void) => void,
): void {
  // A page-wide symbol survives repeated injection of the content script.
  const flag = Symbol.for('flux-sift.capture.v1');
  if (Reflect.get(window, flag)) return;
  Reflect.set(window, flag, true);

  // Both hooks use stream identity to follow a response without retaining finished streams.
  const captureByStream = new WeakMap<ReadableStream<unknown>, RequestCapture>();
  installStreamHooks(captureByStream, () => recordingGeneration() ?? null);
  // Keep the installed function so a later ping can detect replacement by the page.
  const fetchHook = installFetchHook(provider, captureByStream, recordingGeneration,
    (snapshot) => emit(CAPTURE_EVENT, snapshot), waitForRecording, onRecordingChanged);

  // Report whether the page still uses the installed fetch hook.
  function reportHookStatus() {
    emit(READY_EVENT, {
      version: '1.0.0',
      hook: window.fetch === fetchHook ? 'active' : 'replaced',
    });
  }
  window.addEventListener(PING_EVENT, reportHookStatus);
  reportHookStatus();
}
