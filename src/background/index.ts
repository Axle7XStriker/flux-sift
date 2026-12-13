import type { CaptureState, Message, RequestRecord, WorkerResponse } from '../shared/messages';
import { isProgressPhase, isRecord, parseCaptureSnapshot } from '../shared/schema';

// Group each tab’s recording controls and request state for session storage.
interface TabRecording {
  // Reject messages from a document after its tab commits another navigation.
  documentId?: string;
  // Give each enabled recording a distinct identity so old requests cannot join a new recording.
  generation: string | null;
  revocationPending?: boolean;
  enabledAt?: number;
  // Remember admitted request IDs per document so replayed starts cannot recreate records.
  lastStarted: Record<string, number>;
  // Keep the latest snapshot for each unfinished request across worker restarts.
  active: Record<string, RequestRecord>;
}

// Keep recording controls and in-flight requests isolated by tab.
type Recordings = Record<string, TabRecording>;

// Bound persistent storage even when recording stays on for long sessions.
const historyLimit = 200;
// Share one queue across capture and control commands so they see consistent storage state.
let queue: Promise<unknown> = Promise.resolve();

// Chrome can dispatch another message while a storage write is in flight.
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  // Return this operation’s outcome without letting its failure block the next command.
  const result = queue.then(operation);
  queue = result.catch(() => {});
  return result;
}

// Read transient state from Chrome so a newly started worker can resume recording.
async function readRecordings(): Promise<Recordings> {
  // Treat a fresh browser session as having no opted-in tabs.
  const { recordings } = await chrome.storage.session.get<{ recordings?: Recordings }>('recordings');
  return recordings ?? {};
}

// Read the durable history used by the snapshot and export commands.
async function readHistory(): Promise<RequestRecord[]> {
  const { history } = await chrome.storage.local.get<{ history?: unknown }>('history');
  if (!Array.isArray(history)) return [];

  // Rebuild stored records from allowed fields so malformed entries cannot block newer captures.
  const records: RequestRecord[] = [];
  for (const entry of history) {
    // Keep only finalized, allowlisted records in the durable history.
    const record = parseStoredRequest(entry);
    if (!record || isProgressPhase(record.snapshot.phase)) continue;
    records.push(record);
    if (records.length === historyLimit) break;
  }
  return records;
}

// Validate metadata loaded from storage before exposing it in worker replies.
function parseStoredRequest(entry: unknown): RequestRecord | undefined {
  if (!isRecord(entry)) return;
  // Read only the identity and snapshot fields the worker owns.
  const { tabId, documentId, generation } = entry;
  // Reuse capture validation to reject incomplete or obsolete metrics.
  const snapshot = parseCaptureSnapshot(entry.snapshot);
  if (!isTabId(tabId) || typeof documentId !== 'string' || !documentId ||
      typeof generation !== 'string' || !generation || !snapshot) return;
  return { tabId, documentId, generation, snapshot };
}

// Distinguish identical page-local request IDs across tabs, documents, and recording generations.
function requestKey({ tabId, documentId, generation, snapshot }: RequestRecord): string {
  return JSON.stringify([tabId, documentId, generation, snapshot.id]);
}

// Reject invalid tab scopes before they can address recording state.
function isTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Acknowledge commands that have no data to return, including harmless duplicate events.
const ok = { ok: true } as const;

function captureTab(sender: chrome.runtime.MessageSender): number | undefined {
  const { tab, documentId } = sender;
  if (sender.id === chrome.runtime.id && sender.origin === 'https://chatgpt.com' &&
      isTabId(tab?.id) && documentId && sender.frameId === 0) return tab.id;
}

function captureState(recording?: TabRecording): CaptureState {
  const generation = recording?.generation ?? null;
  const enabledAt = recording?.enabledAt;
  return { type: 'CAPTURE_STATE', generation, ...(enabledAt !== undefined && { enabledAt }) };
}

async function notifyCapture(tabId: number, state: CaptureState): Promise<boolean> {
  const acknowledged: unknown = await chrome.tabs.sendMessage(tabId, state, { frameId: 0 }).catch(() => false);
  if (acknowledged === true) return true;
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => undefined);
  return frame === null || Boolean(frame && new URL(frame.url).origin !== 'https://chatgpt.com');
}

async function confirmRevocations(recordings: Recordings, onlyTabId?: number): Promise<boolean> {
  const pending = Object.entries(recordings).filter(([tabId, recording]) =>
    recording.revocationPending && (onlyTabId === undefined || Number(tabId) === onlyTabId));
  if (!pending.length) return true;
  await Promise.all(pending.map(async ([tabId, recording]) => {
    if (await notifyCapture(Number(tabId), captureState())) delete recording.revocationPending;
  }));
  await chrome.storage.session.set({ recordings });
  return pending.every(([, recording]) => !recording.revocationPending);
}

const revocationError = { ok: false, error: 'Could not confirm recording stopped. Try again.' } as const;

function scopeRecordingToDocument(recording: TabRecording, documentId: string): void {
  recording.documentId = documentId;
  recording.active = Object.fromEntries(
    Object.entries(recording.active).filter(([, record]) => record.documentId === documentId),
  );
  const lastStarted = recording.lastStarted[documentId];
  recording.lastStarted = lastStarted === undefined ? {} : { [documentId]: lastStarted };
}

// Apply a validated command against the worker-owned recording and history state.
async function handleMessage(message: Message, sender: chrome.runtime.MessageSender): Promise<WorkerResponse> {
  switch (message.type) {
    case 'GET_CAPTURE_STATE': {
      const tabId = captureTab(sender);
      const { documentId } = sender;
      if (tabId === undefined || !documentId) return { ok: false, error: 'Invalid capture sender' };
      const recordings = await readRecordings();
      const recording = recordings[tabId];
      if (recording?.generation && recording.documentId !== documentId) {
        // A successful state read can recover a navigation whose storage update failed.
        const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
        if (frame?.documentId !== documentId) return { ok: true, ...captureState() };
        scopeRecordingToDocument(recording, documentId);
        await chrome.storage.session.set({ recordings });
      }
      return { ok: true, ...captureState(recording) };
    }
    case 'CAPTURE_SNAPSHOT': {
      // Use Chrome’s sender identity to scope capture events independently of the page payload.
      const tabId = captureTab(sender);
      const { documentId } = sender;
      if (tabId === undefined || !documentId) {
        return { ok: false, error: 'Invalid capture sender' };
      }

      // Load the current recording state inside the queue before making a decision.
      const recordings = await readRecordings();
      // Require the sender’s tab to have opted in before retaining metadata.
      const recording = recordings[tabId];
      if (!recording?.generation || (recording.documentId && recording.documentId !== documentId)) return ok;


      // Use the sanitized snapshot produced by runtime validation.
      const { payload: snapshot } = message;
      // Attach worker-owned identity to the metadata before it enters storage.
      const record = { tabId, documentId, generation: recording.generation, snapshot };
      // Address the same request on every snapshot and when moving it into history.
      const key = requestKey(record);
      // Require prior admission and compare sequence numbers before accepting updates.
      const previous = recording.active[key];

      if (snapshot.phase === 'pending') {
        // A delayed start belongs to the recording that was enabled when the bridge saw it.
        if (message.publishedAt !== undefined && recording.enabledAt !== undefined &&
            message.publishedAt < recording.enabledAt) return ok;
        // The capture hook assigns increasing request IDs within each document.
        const serial = Number(snapshot.id.slice(1));
        if (snapshot.seq !== 1 || serial <= (recording.lastStarted[documentId] ?? 0)) return ok;
        recording.lastStarted[documentId] = serial;
        recording.active[key] = record;
      } else {
        if (!previous || snapshot.seq <= previous.snapshot.seq) return ok;
        if (isProgressPhase(snapshot.phase)) {
          recording.active[key] = record;
        } else {
          // Check durable history so a retried final snapshot is archived only once.
          const history = await readHistory();
          // Commit history first so a worker restart cannot lose a final snapshot.
          if (!history.some((entry) => requestKey(entry) === key)) {
            const evicted = history.length === historyLimit ? history.at(-1) : undefined;
            if (evicted) {
              // Discard any stale session copy before evicting the durable evidence that it finished.
              const active = recordings[evicted.tabId]?.active;
              const evictedKey = requestKey(evicted);
              if (active && Object.hasOwn(active, evictedKey)) {
                delete active[evictedKey];
                await chrome.storage.session.set({ recordings });
              }
            }
            await chrome.storage.local.set({ history: [record, ...history].slice(0, historyLimit) });
          }
          delete recording.active[key];
        }
      }

      await chrome.storage.session.set({ recordings });
      return ok;
    }

    case 'SET_CAPTURING': {
      // Load the current recording state inside the queue before making a decision.
      const recordings = await readRecordings();
      const current = recordings[message.tabId];
      if (current?.revocationPending && !await confirmRevocations(recordings, message.tabId)) return revocationError;
      if (Boolean(current?.generation) === message.enabled) return ok;
      const generation = message.enabled ? crypto.randomUUID() : null;
      recordings[message.tabId] = {
        ...current,
        generation,
        enabledAt: performance.timeOrigin + performance.now(),
        lastStarted: current?.lastStarted ?? {},
        active: {},
        ...(!message.enabled && { revocationPending: true }),
      };
      await chrome.storage.session.set({ recordings });
      if (!message.enabled) return await confirmRevocations(recordings, message.tabId) ? ok : revocationError;
      if (!await notifyCapture(message.tabId, captureState(recordings[message.tabId]))) {
        return { ok: false, error: 'Could not confirm recording started. Reload the ChatGPT tab.' };
      }
      return ok;
    }

    case 'GET_SNAPSHOT': {
      // Report live state for the requested tab and persistent history across all tabs.
      const recording = (await readRecordings())[message.tabId];
      // Use durable history as the source of truth for finalized requests.
      const history = await readHistory();
      // Hide active entries whose final snapshot was committed before an interrupted session write.
      const archived = new Set(history.map(requestKey));
      // Return only requests still in progress for this tab.
      const active = Object.values(recording?.active ?? {}).flatMap((entry) => {
        // Skip malformed session entries without losing the tab's recording state.
        const record = parseStoredRequest(entry);
        return record && record.tabId === message.tabId && record.generation === recording?.generation &&
          isProgressPhase(record.snapshot.phase) && !archived.has(requestKey(record)) ? [record] : [];
      });
      return { ok: true, capturing: Boolean(recording?.generation || recording?.revocationPending), active, history };
    }

    case 'CLEAR_HISTORY': {
      // Load the current recording state inside the queue before making a decision.
      const recordings = await readRecordings();
      // Invalidate every tab before deleting history so late events cannot repopulate it.
      for (const recording of Object.values(recordings)) {
        if (recording.generation) recording.revocationPending = true;
        recording.generation = null;
        recording.active = {};
      }
      // Keep request serials for open documents to reject replayed starts after re-enabling.
      await chrome.storage.session.set({ recordings });
      const stopped = await confirmRevocations(recordings);
      await chrome.storage.local.remove('history');
      return stopped ? ok : revocationError;
    }

    case 'EXPORT_HISTORY':
      return { ok: true, history: await readHistory() };
  }
}

// Convert untrusted runtime input into one of the supported commands.
function parseMessage(value: unknown): Message | undefined {
  if (!isRecord(value)) return;
  switch (value.type) {
    case 'CAPTURE_SNAPSHOT': {
      // Accept only allowlisted capture fields, even when a caller bypasses the bridge.
      const payload = parseCaptureSnapshot(value.payload);
      if (!payload) return;
      const { publishedAt } = value;
      if (publishedAt === undefined) return { type: value.type, payload };
      if (payload.phase === 'pending' && typeof publishedAt === 'number' && Number.isFinite(publishedAt) && publishedAt >= 0) {
        return { type: value.type, payload, publishedAt };
      }
      return;
    }
    case 'SET_CAPTURING':
      if (isTabId(value.tabId) && typeof value.enabled === 'boolean') {
        return { type: value.type, tabId: value.tabId, enabled: value.enabled };
      }
      return;
    case 'GET_SNAPSHOT':
      if (isTabId(value.tabId)) return { type: value.type, tabId: value.tabId };
      return;
    case 'CLEAR_HISTORY':
    case 'EXPORT_HISTORY':
    case 'GET_CAPTURE_STATE':
      return { type: value.type };
  }
}

// Validate extension traffic and keep Chrome’s response channel open during storage operations.
chrome.runtime.onMessage.addListener((value: unknown, sender, sendResponse) => {
  // Reject malformed input before it can enter the storage queue.
  const message = parseMessage(value);
  if (!message) {
    sendResponse({ ok: false, error: 'Invalid message' } satisfies WorkerResponse);
    return;
  }

  // Restrict recording and deletion controls to extension pages.
  if (message.type !== 'CAPTURE_SNAPSHOT' && message.type !== 'GET_CAPTURE_STATE' &&
      (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL('/')))) {
    sendResponse({ ok: false, error: 'Invalid control sender' } satisfies WorkerResponse);
    return;
  }

  void enqueue(() => handleMessage(message, sender)).then(
    sendResponse,
    () => sendResponse({ ok: false, error: 'Storage operation failed' } satisfies WorkerResponse),
  );
  return true;
});

// Release transient state when its tab closes while retaining completed history.
chrome.tabs.onRemoved.addListener((tabId) => {
  void enqueue(async () => {
    // Reload the latest state before removing the closed tab so other tabs are preserved.
    const recordings = await readRecordings();
    if (!Object.hasOwn(recordings, tabId)) return;
    delete recordings[tabId];
    await chrome.storage.session.set({ recordings });
  });
});

// Top-level commits replace the document that owns the active requests, even on reload.
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId }) => {
  if (frameId !== 0) return;
  void enqueue(async () => {
    const recordings = await readRecordings();
    const recording = recordings[tabId];
    if (!recording || recording.documentId === documentId) return;

    scopeRecordingToDocument(recording, documentId);
    await chrome.storage.session.set({ recordings });
  });
});

// Make the toolbar action open the side panel as soon as the extension is installed or updated.
chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});
