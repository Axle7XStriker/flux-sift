import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

test('routes runtime messages and replies to malformed inputs', async () => {
  // Capture the worker's Chrome entry point so the test can send messages without launching Chrome.
  const addListener = vi.fn<(listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0]) => void>();
  vi.stubGlobal('chrome', { runtime: { onMessage: { addListener } } });
  await import('../../src/background/index');

  // Use the registered listener so the assertions cover the same dispatch path as Chrome.
  const listener = addListener.mock.calls[0]?.[0];
  expect(listener).toBeDefined();
  if (!listener) throw new Error('The worker did not register a message listener');

  // Cover each command and verify that malformed inputs cannot receive its normal reply.
  const cases: [message: unknown, reply: string][] = [
    [{ type: 'SET_CAPTURING', tabId: 0, enabled: false }, 'Set capturing is not implemented'],
    [{ type: 'GET_SNAPSHOT', tabId: 1 }, 'Get snapshot is not implemented'],
    [{ type: 'CLEAR_HISTORY' }, 'Clear history is not implemented'],
    [{ type: 'EXPORT_HISTORY' }, 'Export history is not implemented'],
    [{ type: 'CAPTURE_SNAPSHOT', payload: '{}' }, 'Invalid capture snapshot'],
    [{ type: 'SET_CAPTURING', tabId: 1, enabled: 'false' }, 'Invalid set capturing message'],
    [{ type: 'GET_SNAPSHOT', tabId: 0.5 }, 'Invalid get snapshot message'],
    [{ type: 'GET_SNAPSHOT', tabId: -1 }, 'Invalid get snapshot message'],
    [{ type: 'toString' }, 'Unknown message type'],
    [null, 'Unknown message type'],
  ];

  // Send each input independently so duplicate replies cannot hide a missing response.
  for (const [message, reply] of cases) {
    // Record the response Chrome would deliver back to this sender.
    const sendResponse = vi.fn();
    listener(message, {}, sendResponse);
    expect(sendResponse).toHaveBeenCalledExactlyOnceWith({ reply });
  }
});
