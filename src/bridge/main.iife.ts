import './index';
import { RECORDING_EVENT, type Message, type WorkerResponse } from '../shared/messages';
import { isRecord } from '../shared/schema';

let generation: string | null = null;
let revision = 0;

window.addEventListener(RECORDING_EVENT, (event) => {
  // Answer the synchronous query before page listeners can see or change it.
  event.stopImmediatePropagation();
  if (event instanceof FocusEvent && event.relatedTarget instanceof Text && chrome.runtime.id) {
    event.relatedTarget.data = generation ?? '';
  }
}, { capture: true });

async function refreshRecordingState() {
  const requestedAt = ++revision;
  const response: WorkerResponse | undefined = await chrome.runtime.sendMessage({
    type: 'GET_CAPTURE_STATE',
  } satisfies Message).catch(() => undefined);
  if (requestedAt !== revision) return;
  generation = response?.ok && 'generation' in response ? response.generation : null;
}

chrome.runtime.onMessage.addListener((message: unknown, sender, acknowledge) => {
  if (sender.id !== chrome.runtime.id || !isRecord(message) || message.type !== 'CAPTURE_STATE' ||
      (message.generation !== null && typeof message.generation !== 'string')) return;
  revision++;
  generation = message.generation;
  acknowledge();
});

window.addEventListener('pagehide', () => {
  revision++;
  generation = null;
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) void refreshRecordingState();
});
void refreshRecordingState();
