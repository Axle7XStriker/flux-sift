import type { Message, RequestRecord, WorkerResponse } from '../shared/messages';
import { isProgressPhase, isRecord, parseCaptureSnapshot } from '../shared/schema';

interface TabRequests {
  documentId: string;
  lastStarted: number;
  active: Record<string, RequestRecord>;
}

type RequestsByTab = Record<string, TabRequests>;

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

async function readRequests(): Promise<RequestsByTab> {
  const { requestsByTab } = await chrome.storage.session.get<{ requestsByTab?: RequestsByTab }>('requestsByTab');
  return requestsByTab ?? {};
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
  const { tabId, documentId } = entry;
  // Reuse capture validation to reject incomplete or obsolete metrics.
  const snapshot = parseCaptureSnapshot(entry.snapshot);
  if (!isTabId(tabId) || typeof documentId !== 'string' || !documentId || !snapshot) return;
  return { tabId, documentId, snapshot };
}

// Distinguish identical page-local request IDs across tabs and documents.
function requestKey({ tabId, documentId, snapshot }: RequestRecord): string {
  return JSON.stringify([tabId, documentId, snapshot.id]);
}

// Reject invalid tab scopes before they can address request state.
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

async function handleMessage(message: Message, sender: chrome.runtime.MessageSender): Promise<WorkerResponse> {
  switch (message.type) {
    case 'CAPTURE_SNAPSHOT': {
      // Use Chrome’s sender identity to scope capture events independently of the page payload.
      const tabId = captureTab(sender);
      const { documentId } = sender;
      if (tabId === undefined || !documentId) {
        return { ok: false, error: 'Invalid capture sender' };
      }

      const requestsByTab = await readRequests();
      const { payload: snapshot } = message;
      let tabRequests = requestsByTab[tabId];
      if (tabRequests?.documentId !== documentId) {
        if (snapshot.phase !== 'pending' || snapshot.seq !== 1) return ok;
        const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
        if (frame?.documentId !== documentId) return ok;
        tabRequests = { documentId, lastStarted: 0, active: {} };
        requestsByTab[tabId] = tabRequests;
      }

      const record = { tabId, documentId, snapshot };
      // Address the same request on every snapshot and when moving it into history.
      const key = requestKey(record);
      // Require prior admission and compare sequence numbers before accepting updates.
      const previous = tabRequests.active[key];

      if (snapshot.phase === 'pending') {
        // The capture hook assigns increasing request IDs within each document.
        const serial = Number(snapshot.id.slice(1));
        if (snapshot.seq !== 1 || serial <= tabRequests.lastStarted) return ok;
        tabRequests.lastStarted = serial;
        tabRequests.active[key] = record;
      } else {
        if (!previous || snapshot.seq <= previous.snapshot.seq) return ok;
        if (isProgressPhase(snapshot.phase)) {
          tabRequests.active[key] = record;
        } else {
          // Check durable history so a retried final snapshot is archived only once.
          const history = await readHistory();
          // Commit history first so a worker restart cannot lose a final snapshot.
          if (!history.some((entry) => requestKey(entry) === key)) {
            const evicted = history.length === historyLimit ? history.at(-1) : undefined;
            if (evicted) {
              // Discard any stale session copy before evicting the durable evidence that it finished.
              const active = requestsByTab[evicted.tabId]?.active;
              const evictedKey = requestKey(evicted);
              if (active && Object.hasOwn(active, evictedKey)) {
                delete active[evictedKey];
                await chrome.storage.session.set({ requestsByTab });
              }
            }
            await chrome.storage.local.set({ history: [record, ...history].slice(0, historyLimit) });
          }
          delete tabRequests.active[key];
        }
      }

      await chrome.storage.session.set({ requestsByTab });
      return ok;
    }

    case 'GET_SNAPSHOT': {
      // Report live state for the requested tab and persistent history across all tabs.
      const tabRequests = (await readRequests())[message.tabId];
      // Use durable history as the source of truth for finalized requests.
      const history = await readHistory();
      // Hide active entries whose final snapshot was committed before an interrupted session write.
      const archived = new Set(history.map(requestKey));
      // Return only requests still in progress for this tab.
      const active = Object.values(tabRequests?.active ?? {}).flatMap((entry) => {
        const record = parseStoredRequest(entry);
        return record && record.tabId === message.tabId && record.documentId === tabRequests?.documentId &&
          isProgressPhase(record.snapshot.phase) && !archived.has(requestKey(record)) ? [record] : [];
      });
      return { ok: true, active, history };
    }

    case 'CLEAR_HISTORY': {
      const history = await readHistory();
      const requestsByTab = await readRequests();
      let removedDuplicate = false;
      for (const record of history) {
        const active = requestsByTab[record.tabId]?.active;
        const key = requestKey(record);
        if (active && Object.hasOwn(active, key)) {
          delete active[key];
          removedDuplicate = true;
        }
      }
      if (removedDuplicate) await chrome.storage.session.set({ requestsByTab });
      await chrome.storage.local.remove('history');
      return ok;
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
      return { type: value.type, payload };
    }
    case 'GET_SNAPSHOT':
      if (isTabId(value.tabId)) return { type: value.type, tabId: value.tabId };
      return;
    case 'CLEAR_HISTORY':
    case 'EXPORT_HISTORY':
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

  // Restrict history and panel commands to extension pages.
  if (message.type !== 'CAPTURE_SNAPSHOT' &&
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
    const requestsByTab = await readRequests();
    if (!Object.hasOwn(requestsByTab, tabId)) return;
    delete requestsByTab[tabId];
    await chrome.storage.session.set({ requestsByTab });
  });
});

// Top-level commits replace the document that owns the active requests, even on reload.
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId }) => {
  if (frameId !== 0) return;
  void enqueue(async () => {
    const requestsByTab = await readRequests();
    const tabRequests = requestsByTab[tabId];
    if (!tabRequests || tabRequests.documentId === documentId) return;
    delete requestsByTab[tabId];
    await chrome.storage.session.set({ requestsByTab });
  });
});
