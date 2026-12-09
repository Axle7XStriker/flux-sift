import type { Message } from '../shared/messages';
import { isRecord, parseCaptureSnapshot } from '../shared/schema';

// Accept capture metadata only after it passes the same checks as page events.
function handleCaptureSnapshot(message: Record<string, unknown>) {
  // Keep the acknowledgement tied to metadata that passed validation.
  const snapshot = parseCaptureSnapshot(message.payload);
  if (!snapshot) return { reply: 'Invalid capture snapshot' };

  console.log('Capture snapshot received:', snapshot);
  return { reply: 'Capture snapshot received' };
}

// Reserve the recording control entry point and check its tab and toggle arguments.
function handleSetCapturing(message: Record<string, unknown>) {
  if (!isTabId(message.tabId) || typeof message.enabled !== 'boolean') {
    return { reply: 'Invalid set capturing message' };
  }

  return { reply: 'Set capturing is not implemented' };
}

// Reserve the tab-scoped state query and reject invalid tab identifiers.
function handleGetSnapshot(message: Record<string, unknown>) {
  if (!isTabId(message.tabId)) return { reply: 'Invalid get snapshot message' };

  return { reply: 'Get snapshot is not implemented' };
}

// Give callers a distinct reply for the future history removal command.
function handleClearHistory() {
  return { reply: 'Clear history is not implemented' };
}

// Give callers a distinct reply for the future history export command.
function handleExportHistory() {
  return { reply: 'Export history is not implemented' };
}

// Require a dispatch entry for every message in the shared extension contract.
const handlers = {
  CAPTURE_SNAPSHOT: handleCaptureSnapshot,
  SET_CAPTURING: handleSetCapturing,
  GET_SNAPSHOT: handleGetSnapshot,
  CLEAR_HISTORY: handleClearHistory,
  EXPORT_HISTORY: handleExportHistory,
} satisfies Record<Message['type'], (message: Record<string, unknown>) => { reply: string }>;

// Limit dispatch to registered commands, including when a key matches an inherited property.
function isMessageType(type: unknown): type is Message['type'] {
  return typeof type === 'string' && Object.hasOwn(handlers, type);
}

// Keep commands scoped to a valid nonnegative Chrome tab identifier.
function isTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

// Route incoming Chrome messages through the validation and reply path.
chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (!isRecord(message) || !isMessageType(message.type)) {
    sendResponse({ reply: 'Unknown message type' });
    return;
  }

  sendResponse(handlers[message.type](message));
});
