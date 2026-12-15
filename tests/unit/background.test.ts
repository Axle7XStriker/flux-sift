import { afterEach, expect, test, vi } from 'vitest';
import type { WorkerResponse } from '../../src/shared/messages';

afterEach(() => vi.unstubAllGlobals());

// Keep storage outside the worker module so a restart test can reuse it.
function storageArea() {
  // Retain only what crossed the storage boundary. Clone reads and writes to prevent accidental shared state.
  const values: Record<string, unknown> = {};
  return {
    values,
    async get(key: string) { return { [key]: structuredClone(values[key]) }; },
    set: vi.fn(async (patch: typeof values) => { Object.assign(values, structuredClone(patch)); }),
    async remove(key: string) { delete values[key]; },
  };
}

test('persists independent recordings, rejects stale updates and invalidates cleared requests', async () => {
  // Model history that outlives the worker independently of its session state.
  const local = storageArea();
  // Model recording state that survives worker suspension.
  const session = storageArea();
  // Capture Chrome’s actual dispatch entry point so tests cover validation and replies.
  const addListener = vi.fn<(listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0]) => void>();
  // Give control messages a trusted extension origin.
  const extensionUrl = 'chrome-extension://test/';
  const sendCaptureState = vi.fn(async () => true);
  vi.stubGlobal('chrome', {
    runtime: { id: 'test', getURL: () => extensionUrl, onMessage: { addListener }, onInstalled: { addListener: vi.fn() } },
    storage: { local, session },
    tabs: { sendMessage: sendCaptureState, onRemoved: { addListener: vi.fn() } },
    webNavigation: {
      getFrame: vi.fn(async ({ tabId }: { tabId: number }) => ({ url: 'https://chatgpt.com/', documentId: tabId === 1 ? 'a' : 'b' })),
      onCommitted: { addListener: vi.fn() },
    },
  });

  // Reload the module to reset worker memory while retaining both storage areas.
  async function startWorker() {
    vi.resetModules();
    await import('../../src/background/index');
    // Use the newly registered listener after each worker start.
    const listener = addListener.mock.lastCall?.[0];
    if (!listener) throw new Error('Missing runtime listener');
    return (message: unknown, sender: chrome.runtime.MessageSender = {
      id: 'test', url: extensionUrl + 'panel.html',
    }) =>
      new Promise<WorkerResponse>((resolve) => listener(message, sender, resolve));
  }

  // Route subsequent commands to the current worker instance.
  let send = await startWorker();
  // Read the same per-tab state a panel client would receive.
  const query = (tabId: number) => send({ type: 'GET_SNAPSHOT', tabId });
  const connect = (tabId: number, documentId: string) => send({ type: 'GET_CAPTURE_STATE' }, {
    id: 'test', tab: { id: tabId }, documentId, frameId: 0, origin: 'https://chatgpt.com',
  });
  // Exercise request admission and ordering with a content-script sender and metadata-only snapshots.
  const capture = (tabId: number, documentId: string, phase: string, seq: number, id = 'r1') =>
    send({
      type: 'CAPTURE_SNAPSHOT',
      payload: {
        id, phase, seq, protocol: 'unknown', route: 'conversation', mode: 'unread', reason: null,
        metrics: {
          elapsedMs: 0, headersMs: null, firstReadMs: null, firstEventMs: null,
          status: null, bodyBytes: 0, chunks: 0, sseEvents: 0, decodedUnits: null,
        },
      },
    }, { id: 'test', tab: { id: tabId }, documentId, frameId: 0, origin: 'https://chatgpt.com' });

  // Check representative malformed commands at the runtime boundary.
  for (const message of [null, { type: 'toString' }, { type: 'CAPTURE_SNAPSHOT', payload: '{}' },
    { type: 'GET_SNAPSHOT', tabId: -1 }, { type: 'STOP_CAPTURING', tabId: '1' }]) {
    expect(await send(message)).toEqual({ ok: false, error: 'Invalid message' });
  }
  expect(await send({ type: 'CLEAR_HISTORY' }, { id: 'test', url: 'https://chatgpt.com/' }))
    .toEqual({ ok: false, error: 'Invalid control sender' });
  await capture(1, 'a', 'pending', 1);
  expect(await query(1)).toEqual({ ok: true, capturing: false, active: [], history: [] });

  expect(await connect(1, 'stale')).toMatchObject({ generation: null });
  const states = await Promise.all([connect(1, 'a'), connect(2, 'b')]);
  for (const state of states) expect(state).toMatchObject({ generation: expect.any(String) });
  expect(await connect(1, 'a')).toEqual(states[0]);
  await capture(2, 'b', 'pending', 1);
  expect(await capture(2, 'b', 'partial', 2)).toEqual({ ok: false, error: 'Invalid message' });
  expect(await query(2)).toMatchObject({ active: [{ snapshot: { phase: 'pending', seq: 1 } }] });

  for (const malformed of [{ kept: true }, [{ id: 'stale' }]]) {
    local.values.history = malformed;
    expect(await send({ type: 'EXPORT_HISTORY' })).toEqual({ ok: true, history: [] });
    expect(await query(2)).toMatchObject({ ok: true, history: [] });
  }
  await Promise.all([
    capture(1, 'a', 'pending', 1),
    capture(2, 'b', 'pending', 1),
    capture(1, 'c', 'pending', 1),
    capture(1, 'a', 'streaming', 3),
    capture(1, 'a', 'headers', 2),
  ]);
  expect(await query(1)).toMatchObject({ active: [
    { documentId: 'a', snapshot: { seq: 3 } },
  ] });

  send = await startWorker();
  await capture(1, 'a', 'complete', 4);
  await capture(1, 'a', 'complete', 4);
  await capture(2, 'b', 'aborted', 2);
  expect(await send({ type: 'EXPORT_HISTORY' })).toMatchObject({ history: [
    { tabId: 2, snapshot: { phase: 'aborted' } }, { tabId: 1, snapshot: { phase: 'complete' } },
  ] });

  await capture(2, 'b', 'pending', 1, 'r2');
  sendCaptureState.mockRejectedValueOnce(new Error('Bridge unavailable'));
  expect(await send({ type: 'STOP_CAPTURING', tabId: 1 })).toMatchObject({ ok: false });
  expect(await query(1)).toMatchObject({ capturing: true });
  send = await startWorker();
  sendCaptureState.mockClear();
  expect(await send({ type: 'STOP_CAPTURING', tabId: 1 })).toEqual({ ok: true });
  expect(await connect(1, 'a')).toMatchObject({ generation: null });
  expect(await send({ type: 'CLEAR_HISTORY' })).toEqual({ ok: true });
  expect(sendCaptureState).toHaveBeenCalledWith(1, { type: 'CAPTURE_STATE', generation: null }, { frameId: 0 });
  expect(local.values).toEqual({});
  expect(await query(1)).toEqual({ ok: true, capturing: false, active: [], history: [] });
  await capture(2, 'b', 'complete', 2, 'r2');
  expect(await query(2)).toEqual({ ok: true, capturing: true, active: [], history: [] });

  await capture(2, 'b', 'pending', 1, 'r3');
  session.set.mockRejectedValueOnce(new Error('Interrupted session write'));
  expect(await capture(2, 'b', 'complete', 2, 'r3')).toMatchObject({ ok: false });
  send = await startWorker();
  expect(await query(2)).toMatchObject({ active: [], history: [{ snapshot: { id: 'r3' } }] });

  // Cross the history limit to verify retention in completion order.
  for (let id = 4; id <= 203; id++) {
    await capture(2, 'b', 'pending', 1, `r${id}`);
    await capture(2, 'b', 'complete', 2, `r${id}`);
  }
  expect(await query(2)).toMatchObject({ active: [] });
  await capture(2, 'b', 'complete', 2, 'r3');
  // Inspect the exported records to verify the history visible to clients.
  const result = await send({ type: 'EXPORT_HISTORY' });
  if (!result.ok || !('history' in result)) throw new Error('Missing exported history');
  expect(result.history).toHaveLength(200);
  expect(result.history[0]?.snapshot.id).toBe('r203');
  expect(result.history.at(-1)?.snapshot.id).toBe('r4');
});
