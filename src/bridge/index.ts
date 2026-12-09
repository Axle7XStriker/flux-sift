import { CAPTURE_EVENT, type Message, type WorkerResponse } from '../shared/messages';
import { isProgressPhase, parseCaptureSnapshot } from '../shared/schema';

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
  // Send starts immediately. Only final snapshots need a second delivery attempt.
  void forwardSnapshot(message);
});

// Retry a final snapshot once when the worker cannot acknowledge its storage write.
async function forwardSnapshot(message: Extract<Message, { type: 'CAPTURE_SNAPSHOT' }>): Promise<void> {
  const final = !isProgressPhase(message.payload.phase);
  for (let attempt = 0; attempt < (final ? 2 : 1); attempt++) {
    try {
      const response: WorkerResponse | undefined = await chrome.runtime.sendMessage(message);
      if (response && (response.ok || response.error !== 'Storage operation failed')) return;
    } catch {
      // A worker restart can close the response channel before the reply arrives.
    }
    if (final && attempt === 0) await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
