import type { Message, WorkerResponse } from '../shared/messages';

// Limit the panel to the worker's control and query messages.
type PanelMessage = Exclude<Message, { type: 'CAPTURE_SNAPSHOT' | 'GET_CAPTURE_STATE' }>;

// Keep the panel's application state tied to the worker's snapshot contract.
export type PanelSnapshot = Extract<WorkerResponse, { capturing: boolean }>;

// Use Chrome runtime messaging as the sole source of recording state and metadata.
export async function send(message: PanelMessage) {
  // Surface worker or delivery errors through the same UI error path.
  const response: WorkerResponse | undefined = await chrome.runtime.sendMessage(message);
  if (!response) throw new Error('FluxSift did not receive a response.');
  if (!response.ok) throw new Error(response.error);
  return response;
}

// Load global history alongside the current tab's recording state and active requests.
export async function getSnapshot(tabId: number): Promise<PanelSnapshot> {
  // Ensure a command acknowledgement cannot be rendered as application state.
  const response = await send({ type: 'GET_SNAPSHOT', tabId });
  if (!('capturing' in response)) throw new Error('Missing recording state.');
  return response;
}

// Retrieve the worker's sanitized history at the time of export.
export async function downloadHistory(): Promise<void> {
  // Check that the worker returned history before creating a download.
  const response = await send({ type: 'EXPORT_HISTORY' });
  if (!('history' in response)) throw new Error('Missing export history.');

  // Use a local URL so exporting sends no network request.
  const url = URL.createObjectURL(new Blob(
    [JSON.stringify({ history: response.history }, null, 2)],
    { type: 'application/json' },
  ));
  // Start a download from the extension page without requesting downloads permission.
  const link = document.createElement('a');
  link.href = url;
  link.download = 'flux-sift-history.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
