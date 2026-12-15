import { renderRequests } from './request-view';
import { downloadHistory, getSnapshot, send } from './worker-client';

// Fail during initialization if the HTML entry point loses a required control.
function element<T extends HTMLElement>(id: string, type: { new (): T }): T {
  // Check the element type so control-specific properties are available.
  const target = document.getElementById(id);
  if (!(target instanceof type)) throw new Error(`Missing panel element: ${id}`);
  return target;
}

// Bind the HTML controls once so refreshes can preserve focus and selection.
const record = element('record', HTMLButtonElement);
// Download history on demand from the worker.
const exportButton = element('export', HTMLButtonElement);
// Clear persisted history and stop recording from one control.
const clear = element('clear', HTMLButtonElement);
const clearConfirmation = element('clear-confirmation', HTMLDialogElement);
// Show recording state for the active tab.
const status = element('status', HTMLParagraphElement);
// Report failed worker requests next to the controls.
const error = element('error', HTMLParagraphElement);
// Keep a stable list control so users can navigate it with the keyboard.
const requests = element('requests', HTMLSelectElement);
// Display measurements for the selected request.
const details = element('details', HTMLElement);
// Explain the empty list before capture and after clearing.
const empty = element('empty', HTMLParagraphElement);

// Keep tab events from other Chrome windows from changing this panel's scope.
const panelWindow = chrome.windows.getCurrent();
// Capture the tab and recording state together so a toggle only targets the displayed tab.
let recording: { tabId: number; enabled: boolean } | undefined;
// Track available data to keep export and clear controls consistent during commands.
let hasHistory = false;
// Enable clearing once the worker has reported its state.
let hasSnapshot = false;
// Serialize UI commands so a second click cannot race an outstanding worker operation.
let commandPending = false;
// Coalesce notifications that arrive while the panel is reading a snapshot.
let pendingRefresh: Promise<void> | undefined;
// Request another snapshot if state changes during a read.
let refreshRequested = false;
// Discard responses for a tab that is no longer current.
let tabRevision = 0;
// Remember which failure a successful snapshot can clear.
let errorSource: 'refresh' | 'command' | undefined;

// Update enablement when a snapshot arrives or a command starts or finishes.
function updateControls() {
  record.disabled = commandPending || !recording;
  exportButton.disabled = commandPending || !hasHistory;
  clear.disabled = commandPending || !hasSnapshot;
}

// Make browser and worker errors visible without replacing request details.
function showError(cause: unknown, source: typeof errorSource) {
  errorSource = source;
  error.textContent = cause instanceof Error ? cause.message : 'FluxSift could not complete the operation.';
  error.hidden = false;
}

// Re-read worker state after a tab change or storage invalidation.
function refresh(): Promise<void> {
  refreshRequested = true;
  pendingRefresh ??= refreshSnapshots().finally(() => {
    pendingRefresh = undefined;
    updateControls();
  });
  return pendingRefresh;
}

// Serialize reads while allowing tab changes to invalidate a response in flight.
async function refreshSnapshots() {
  while (refreshRequested) {
    refreshRequested = false;
    // Remember which tab selection this read belongs to.
    const revision = tabRevision;
    try {
      // Query this window's active tab even if another Chrome window has focus.
      const { id: windowId } = await panelWindow;
      // Chrome supplies the tab's URL on supported hosts through host permissions.
      const [tab] = await chrome.tabs.query({ windowId, active: true });
      if (tab?.id === undefined) {
        recording = undefined;
        status.textContent = 'No active tab.';
        continue;
      }

      // Fetch a coherent view of recording, live requests, and completed history.
      const snapshot = await getSnapshot(tab.id);
      // A queued refresh will read the new tab after a switch.
      if (revision !== tabRevision) continue;
      // Only ChatGPT tabs can start recording, while history remains available everywhere.
      const supported = isChatGPT(tab.url);
      recording = supported ? { tabId: tab.id, enabled: snapshot.capturing } : undefined;
      hasHistory = snapshot.history.length > 0;
      hasSnapshot = true;
      record.textContent = snapshot.capturing && supported ? 'Stop recording' : 'Start recording';
      status.textContent = supported
        ? (snapshot.capturing ? 'Recording · ChatGPT' : 'Recording off · ChatGPT')
        : 'Open ChatGPT to record requests.';
      renderRequests({ requests, details, empty, active: supported ? snapshot.active : [], history: snapshot.history });
      if (errorSource === 'refresh') error.hidden = true;
    } catch (cause) {
      // Preserve the last known state and let queued invalidations retry the read.
      if (revision === tabRevision) showError(cause, 'refresh');
    }
  }
}

// Run each control through the same error handling and state refresh.
async function run(command: () => Promise<unknown>) {
  commandPending = true;
  error.hidden = true;
  updateControls();
  try {
    await command();
    await refresh();
  } catch (cause) {
    showError(cause, 'command');
  } finally {
    commandPending = false;
    updateControls();
  }
}

// Match Chrome's content-script origin even when the URL includes userinfo.
function isChatGPT(url: string | undefined): boolean {
  if (!url) return false;
  // Read both fields because a blob URL can inherit ChatGPT's origin.
  const { protocol, origin } = new URL(url);
  return protocol === 'https:' && origin === 'https://chatgpt.com';
}

record.addEventListener('click', () => {
  // Preserve the displayed intent while checking that the tab is still eligible.
  const target = recording;
  if (!target) return;
  void run(async () => {
    // Chrome can commit a new document before delivering its navigation event.
    const tab = await chrome.tabs.get(target.tabId);
    if (recording?.tabId === target.tabId && recording.enabled === target.enabled && tab.active && isChatGPT(tab.url)) {
      await send({ type: 'SET_CAPTURING', tabId: target.tabId, enabled: !target.enabled });
    }
  });
});
exportButton.addEventListener('click', () => void run(downloadHistory));
clear.addEventListener('click', () => {
  clearConfirmation.returnValue = '';
  clearConfirmation.showModal();
});
clearConfirmation.addEventListener('close', () => {
  if (clearConfirmation.returnValue === 'clear') {
    void run(() => send({ type: 'CLEAR_HISTORY' }));
  }
});

// Disable the previous tab's recording control as soon as Chrome switches tabs.
async function refreshWindow(windowId: number) {
  if ((await panelWindow).id !== windowId) return;
  tabRevision += 1;
  recording = undefined;
  status.textContent = 'Loading recording state…';
  updateControls();
  await refresh();
}

chrome.tabs.onActivated.addListener(({ windowId }) => void refreshWindow(windowId));
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (tab.active && (change.url || change.status === 'complete')) void refreshWindow(tab.windowId);
});
// Refresh when a navigation hides the new URL from the tabs API.
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId !== 0) return;
  void chrome.tabs.get(tabId).then((tab) => {
    if (tab.active) return refreshWindow(tab.windowId);
  }, () => {
    // A closed tab is handled by the activation event for its replacement.
  });
});
// Use storage changes as invalidation signals and read actual data through the worker.
chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === 'session' && changes.recordings) || (area === 'local' && changes.history)) void refresh();
});
void refresh();
