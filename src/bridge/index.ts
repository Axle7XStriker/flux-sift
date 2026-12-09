import { CAPTURE_EVENT, type Message } from '../shared/messages';
import { parseCaptureSnapshot } from '../shared/schema';

// Receive capture events from the page world, which cannot call extension messaging directly.
window.addEventListener(CAPTURE_EVENT, (event) => {
  if (!(event instanceof CustomEvent) || typeof event.detail !== 'string') return;

  // Treat decoded page data as unknown until the snapshot validator accepts it.
  let value: unknown;
  try {
    value = JSON.parse(event.detail);
  } catch {
    return;
  }

  // Keep malformed data and extra page fields out of extension messages.
  const snapshot = parseCaptureSnapshot(value);
  if (!snapshot) return;

  // Send the validated snapshot using the service worker’s shared message contract.
  const message = { type: 'CAPTURE_SNAPSHOT', payload: snapshot } satisfies Message;
  // Send immediately so a request's pending snapshot enters the worker queue first.
  try {
    void chrome.runtime.sendMessage(message).catch(() => {});
  } catch {
    // The document can outlive the extension context after a reload.
  }
});
