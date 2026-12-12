import { CAPTURE_EVENT, type Message, type WorkerResponse } from '../shared/messages';
import { isProgressPhase, parseCaptureSnapshot } from '../shared/schema';

// Starts are admitted in document order. Updates wait only for their own start.
const admitting = new Map<string, Promise<void>>();
let lastAdmission: Promise<void> | undefined;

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
  if (snapshot.phase === 'pending') {
    const previous = lastAdmission;
    const admission = (previous ? previous.then(() => forwardSnapshot(message)) : forwardSnapshot(message))
      .finally(() => {
        if (admitting.get(snapshot.id) === admission) admitting.delete(snapshot.id);
        if (lastAdmission === admission) lastAdmission = undefined;
      });
    admitting.set(snapshot.id, admission);
    lastAdmission = admission;
  } else {
    const admission = admitting.get(snapshot.id);
    if (admission) void admission.then(() => forwardSnapshot(message));
    else void forwardSnapshot(message);
  }
});

// Retry the start and final snapshots when the worker cannot acknowledge them.
async function forwardSnapshot(message: Extract<Message, { type: 'CAPTURE_SNAPSHOT' }>): Promise<void> {
  const start = message.payload.phase === 'pending';
  const retry = start || !isProgressPhase(message.payload.phase);
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
    try {
      const response: WorkerResponse | undefined = await chrome.runtime.sendMessage(message);
      if (response && (response.ok || response.error !== 'Storage operation failed')) return;
      if (start && response && !response.ok && response.retryGeneration) {
        message = { ...message, retryGeneration: response.retryGeneration };
      }
    } catch {
      // A worker restart can close the response channel before the reply arrives.
    }
    if (start && !message.retryGeneration) return;
    if (retry && attempt === 0) await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
