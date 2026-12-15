import { afterEach, expect, test, vi } from 'vitest';
import { CAPTURE_EVENT, type WorkerResponse } from '../../src/shared/messages';

afterEach(() => vi.unstubAllGlobals());

function storageArea() {
  const values: Record<string, unknown> = {};
  return {
    get: vi.fn(async (key: string) => ({ [key]: structuredClone(values[key]) })),
    set: vi.fn(async (patch: typeof values) => { Object.assign(values, structuredClone(patch)); }),
    async remove(key: string) { delete values[key]; },
  };
}

async function createWorkerFixture() {
  const local = storageArea();
  const session = storageArea();
  const messageListeners = vi.fn<(listener: Parameters<typeof chrome.runtime.onMessage.addListener>[0]) => void>();
  const tabRemovedListeners = vi.fn<(listener: Parameters<typeof chrome.tabs.onRemoved.addListener>[0]) => void>();
  const extensionUrl = 'chrome-extension://test/';
  const panel = { id: 'test', url: extensionUrl + 'panel.html' };
  const content = (tabId: number) => ({
    id: 'test', tab: { id: tabId }, documentId: 'document-' + tabId, frameId: 0, origin: 'https://chatgpt.com',
  });
  const send = (message: unknown, sender: chrome.runtime.MessageSender = panel) => {
    const listener = messageListeners.mock.lastCall?.[0];
    if (!listener) throw new Error('Missing runtime listener');
    return new Promise<WorkerResponse>((resolve) => listener(message, sender, resolve));
  };
  const delivered: Promise<WorkerResponse>[] = [];
  const disconnect = vi.fn(() => false);
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'test', getURL: () => extensionUrl, onMessage: { addListener: messageListeners },
      onInstalled: { addListener: vi.fn() },
      sendMessage(message: unknown) {
        const delivery = disconnect() ? Promise.reject(new Error('Worker port closed')) : send(message, content(1));
        delivered.push(delivery);
        return delivery;
      },
    },
    storage: { local, session },
    tabs: { sendMessage: vi.fn(async () => true), onRemoved: { addListener: tabRemovedListeners } },
    webNavigation: {
      getFrame: async ({ tabId }: { tabId: number }) => ({ documentId: content(tabId).documentId }),
      onCommitted: { addListener: vi.fn() },
    },
  });
  async function restart() {
    vi.resetModules();
    await import('../../src/background/index');
  }
  await restart();
  return {
    send, content, session, delivered, restart, disconnect,
    closeTab(tabId: number) {
      const listener = tabRemovedListeners.mock.lastCall?.[0];
      if (!listener) throw new Error('Missing tab removal listener');
      listener(tabId, { windowId: 1, isWindowClosing: false });
    },
  };
}

function snapshot(id: string, phase: 'pending' | 'complete', seq: number) {
  return {
    id, phase, seq, protocol: 'unknown', route: 'conversation', mode: 'unread', reason: null,
    metrics: {
      elapsedMs: 0, headersMs: null, firstReadMs: null, firstEventMs: null,
      status: null, bodyBytes: 0, chunks: 0, sseEvents: 0, decodedUnits: null,
    },
  };
}

test('a tab closure discards its pending requests and preserves completed history and other tabs', async () => {
  const { send, content, closeTab, restart } = await createWorkerFixture();
  const connect = (tabId: number) => send({ type: 'GET_CAPTURE_STATE' }, content(tabId));
  const capture = (tabId: number, ...args: Parameters<typeof snapshot>) =>
    send({ type: 'CAPTURE_SNAPSHOT', payload: snapshot(...args) }, content(tabId));

  await Promise.all([connect(1), connect(2)]);
  await Promise.all([capture(1, 'r1', 'pending', 1), capture(2, 'r1', 'pending', 1)]);
  await capture(1, 'r1', 'complete', 2);
  await capture(1, 'r2', 'pending', 1);
  closeTab(1);
  await capture(1, 'r2', 'complete', 2);
  await restart();

  const history = [{ tabId: 1, snapshot: { id: 'r1', phase: 'complete' } }];
  expect(await send({ type: 'GET_SNAPSHOT', tabId: 1 })).toMatchObject({
    ok: true, capturing: false, active: [], history,
  });
  expect(await send({ type: 'GET_SNAPSHOT', tabId: 2 })).toMatchObject({
    ok: true, capturing: true, active: [{ tabId: 2, snapshot: { id: 'r1', phase: 'pending' } }], history,
  });
});

test.each(['write', 'read', 'port'] as const)('recovers pending admission after a %s failure and worker restart', async (failure) => {
  const { send, content, session, delivered, restart, disconnect } = await createWorkerFixture();
  const page = new EventTarget();
  vi.stubGlobal('window', page);
  await import('../../src/bridge/index');
  await send({ type: 'GET_CAPTURE_STATE' }, content(1));

  const publish = (...args: Parameters<typeof snapshot>) =>
    page.dispatchEvent(new CustomEvent(CAPTURE_EVENT, { detail: JSON.stringify(snapshot(...args)) }));

  if (failure === 'write') session.set.mockRejectedValueOnce(new Error('Interrupted pending write'));
  if (failure === 'read') session.get.mockRejectedValueOnce(new Error('Interrupted recording read'));
  if (failure === 'port') disconnect.mockReturnValueOnce(true);
  publish('r1', 'pending', 1);
  if (failure === 'port') await expect(delivered[0]).rejects.toThrow('Worker port closed');
  else expect(await delivered[0]).toEqual({ ok: false, error: 'Storage operation failed' });
  await restart();
  publish('r2', 'pending', 1);
  publish('r1', 'complete', 2);
  publish('r2', 'complete', 2);

  await expect.poll(() => send({ type: 'EXPORT_HISTORY' })).toMatchObject({
    ok: true, history: [
      { tabId: 1, snapshot: { id: 'r2', phase: 'complete' } },
      { tabId: 1, snapshot: { id: 'r1', phase: 'complete' } },
    ],
  });
});

test('does not admit delayed starts after clearing history', async () => {
  const { send, content, session, delivered, restart } = await createWorkerFixture();
  const page = new EventTarget();
  vi.stubGlobal('window', page);
  await import('../../src/bridge/index');
  const publish = (...args: Parameters<typeof snapshot>) =>
    page.dispatchEvent(new CustomEvent(CAPTURE_EVENT, { detail: JSON.stringify(snapshot(...args)) }));

  await send({ type: 'GET_CAPTURE_STATE' }, content(1));
  session.set.mockRejectedValueOnce(new Error('Interrupted pending write'));
  publish('r1', 'pending', 1);
  publish('r2', 'pending', 1);
  expect(await delivered[0]).toEqual({ ok: false, error: 'Storage operation failed' });
  await send({ type: 'CLEAR_HISTORY' });
  await restart();
  publish('r1', 'complete', 2);
  publish('r2', 'complete', 2);
  publish('r3', 'pending', 1);
  publish('r3', 'complete', 2);

  await expect.poll(() => send({ type: 'EXPORT_HISTORY' })).toMatchObject({
    ok: true, history: [{ tabId: 1, snapshot: { id: 'r3', phase: 'complete' } }],
  });
});
