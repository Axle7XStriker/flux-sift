import './index';
import { RECORDING_CHANGED_EVENT, RECORDING_EVENT, RECORDING_PENDING, type Message, type WorkerResponse } from '../shared/messages';
import { isRecord } from '../shared/schema';

let generation: string | null | undefined;
let revision = 0;

function setGeneration(value: typeof generation) {
  if (generation === value) return;
  const hadActiveRecording = typeof generation === 'string';
  generation = value;
  if (hadActiveRecording) window.dispatchEvent(new Event(RECORDING_CHANGED_EVENT));
}

function recordingToken(value: string | null, enabledAt: unknown): string | null {
  return value && typeof enabledAt === 'number' ? `${enabledAt}:${value}` : null;
}

window.addEventListener(RECORDING_EVENT, (event) => {
  // Answer the synchronous query before page listeners can see or change it.
  event.stopImmediatePropagation();
  if (event instanceof FocusEvent && event.relatedTarget instanceof Text && chrome.runtime.id) {
    event.relatedTarget.data = generation === undefined ? RECORDING_PENDING : generation ?? '';
  }
}, { capture: true });

async function refreshRecordingState() {
  const requestedAt = ++revision;
  setGeneration(undefined);
  let delay = 25;
  while (requestedAt === revision && chrome.runtime.id) {
    const response: WorkerResponse | undefined = await chrome.runtime.sendMessage({
      type: 'GET_CAPTURE_STATE',
    } satisfies Message).catch(() => undefined);
    if (requestedAt !== revision) return;
    if (response?.ok && 'generation' in response) {
      setGeneration(recordingToken(response.generation, response.enabledAt));
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 1000);
  }
}

chrome.runtime.onMessage.addListener((message: unknown, sender, acknowledge) => {
  if (sender.id !== chrome.runtime.id || !isRecord(message) || message.type !== 'CAPTURE_STATE' ||
      (message.generation !== null && typeof message.generation !== 'string')) return;
  revision++;
  setGeneration(recordingToken(message.generation, message.enabledAt));
  acknowledge(true);
});

window.addEventListener('pagehide', () => {
  revision++;
  setGeneration(null);
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) void refreshRecordingState();
});
void refreshRecordingState();
