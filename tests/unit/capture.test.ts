import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeCapture } from '../../src/capture';
import { chatgptAdapter } from '../../src/providers/chatgpt';

const streamMethods = Object.getOwnPropertyDescriptors(ReadableStream.prototype);
const responseMethods = Object.getOwnPropertyDescriptors(Response.prototype);
const conversation = '/backend-api/f/conversation';

function sseResponse(parts: (string | Uint8Array)[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const part of parts)
        controller.enqueue(typeof part === 'string' ? encoder.encode(part) : part);
      controller.close();
    },
  });

  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

describe('capture', () => {
  let page: EventTarget & Pick<Window, 'fetch'>;
  let metrics: unknown[];

  beforeEach(() => {
    page = Object.assign(new EventTarget(), { fetch });
    metrics = [];
    page.addEventListener('flux-sift:capture:v1', (event) => {
      if (event instanceof CustomEvent) {
        const snapshot: unknown = JSON.parse(event.detail);
        metrics.push(snapshot);
      }
    });
    vi.stubGlobal('window', page);
    vi.stubGlobal('document', { baseURI: 'https://chatgpt.com/' });
  });

  afterEach(() => {
    Object.defineProperties(ReadableStream.prototype, streamMethods);
    Object.defineProperties(Response.prototype, responseMethods);
    vi.unstubAllGlobals();
  });

  it.each(['clone', 'tee'] as const)('reports %s and preserves both bodies', async (operation) => {
    const payload = 'data: [DONE]\n\n';
    page.fetch = async () => sseResponse([payload]);
    initializeCapture(chatgptAdapter);
    const response = await page.fetch(conversation, { method: 'POST' });
    if (!response.body) throw new Error('Expected a readable response');
    const responses = operation === 'clone'
      ? [response, response.clone()]
      : response.body.tee().map((branch) => new Response(branch));
    expect(await Promise.all(responses.map((branch) => branch.text()))).toEqual([payload, payload]);
    expect(metrics.at(-1)).toMatchObject({ phase: 'unsupported-consumption', reason: operation });
  });

  it('keeps observing a locked body after clone throws', async () => {
    page.fetch = async () => sseResponse(['data: [DONE]\n\n']);
    initializeCapture(chatgptAdapter);
    const response = await page.fetch(conversation, { method: 'POST' });
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Expected a readable response');
    expect(() => response.clone()).toThrow(TypeError);
    reader.releaseLock();
    const nextReader = response.body!.getReader();
    await nextReader.read();
    await nextReader.read();
    expect(metrics.at(-1)).toMatchObject({ phase: 'complete', metrics: { sseEvents: 1 } });
  });

  it('passes unrelated requests through and installs the hook once', async () => {
    const native = Promise.resolve(new Response('untouched'));
    page.fetch = () => native;
    initializeCapture(chatgptAdapter);
    const hook = page.fetch;
    initializeCapture(chatgptAdapter);

    expect(page.fetch).toBe(hook);
    expect(page.fetch('/unrelated')).toBe(native);
    expect(await (await native).text()).toBe('untouched');
    expect(metrics).toEqual([]);
  });

  it('passes requests through and emits no event if the provider throws an error', async () => {
    vi.spyOn(chatgptAdapter, 'matchRequestRoute').mockImplementationOnce(() => {
      throw new Error('test error');
    });
    const native = Promise.resolve(new Response('untouched'));
    page.fetch = () => native;
    initializeCapture(chatgptAdapter);
    const result = page.fetch(conversation, { method: 'POST' });
    expect(result).toBe(native);
    expect(await (await result).text()).toBe('untouched');
    expect(metrics).toEqual([]);
  });

  it('preserves the native promise and handles a split BOM, CRLF, and terminal marker', async () => {
    const native = Promise.resolve(
      sseResponse([
        new Uint8Array([0xef]),
        new Uint8Array([0xbb, 0xbf]),
        'data: hello\r',
        '\n\r\ndata:[DO',
        'NE]\r\n\r\n',
      ]),
    );
    page.fetch = () => native;
    initializeCapture(chatgptAdapter);

    const result = page.fetch(conversation, { method: 'POST' });
    expect(result).toBe(native);
    const reader = (await result).body?.getReader();
    if (!reader) throw new Error('Expected a readable response');

    const decoder = new TextDecoder();
    let text = '';
    for (let i = 0; i < 5; i++) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      text += decoder.decode(chunk.value, { stream: true });
    }
    expect(text).toBe('data: hello\r\n\r\ndata:[DONE]\r\n\r\n');

    await reader.cancel();
    expect(metrics.at(-1)).toMatchObject({
      phase: 'complete',
      route: 'conversation-f',
      reason: 'terminal-marker-cancel',
      mode: 'reader',
      metrics: { bodyBytes: 33, chunks: 5, sseEvents: 2 },
    });
    expect(JSON.stringify(metrics)).not.toContain('hello');
  });

  it.each(['data: [DONE]\ndata: more\n\n', 'data: [DONE]\n'])(
    'does not treat %j as a complete terminal frame',
    async (payload) => {
      page.fetch = async () => sseResponse([payload]);
      initializeCapture(chatgptAdapter);

      const reader = (await page.fetch(conversation, { method: 'POST' })).body?.getReader();
      if (!reader) throw new Error('Expected a readable response');
      await reader.read();
      await reader.cancel();
      expect(metrics.at(-1)).toMatchObject({ phase: 'cancelled', reason: null });
    },
  );

  it('counts decoded units when the application reads through a TextDecoderStream', async () => {
    const text = 'data: €\n\ndata: [DONE]\n\n';
    page.fetch = async () => sseResponse([text]);
    initializeCapture(chatgptAdapter);

    const stream = (await page.fetch(conversation, { method: 'POST' })).body;
    if (!stream) throw new Error('Expected a readable response');
    const decoded = stream.pipeThrough(new TextDecoderStream());
    let consumed = '';
    for await (const chunk of decoded) consumed += chunk;
    expect(consumed).toBe(text);
    expect(metrics.at(-1)).toMatchObject({
      phase: 'complete',
      mode: 'decoded-iterator',
      metrics: { bodyBytes: null, decodedUnits: text.length, sseEvents: 2 },
    });
  });

  it('measures headers at settlement before provider classification', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      page.fetch = async () => {
        now = 40;
        return sseResponse([]);
      };
      initializeCapture({
        ...chatgptAdapter,
        classifyResponseProtocol() {
          now += 80;
          return 'SSE';
        },
      });
      await page.fetch(conversation, { method: 'POST' });
      expect(metrics.at(-1)).toMatchObject({
        phase: 'headers',
        metrics: { headersMs: 40, elapsedMs: 120 },
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('uses the supplied adapter for routing, content type, and completion', async () => {
    page.fetch = async () =>
      new Response('data: [END]\n\n', { headers: { 'content-type': 'application/test' } });
    initializeCapture({
      matchRequestRoute: (input) => (input === '/test' ? 'test-route' : null),
      classifyResponseProtocol: (type) => (type === 'application/test' ? 'SSE' : 'other'),
      terminalSseData: '[END]',
    });

    const controller = new AbortController();
    const reader = (await page.fetch('/test', { signal: controller.signal })).body?.getReader();
    if (!reader) throw new Error('Expected a readable response');
    await reader.read();
    controller.abort();
    await reader.cancel();
    expect(metrics.at(-1)).toMatchObject({
      route: 'test-route',
      phase: 'complete',
      reason: 'terminal-marker-abort',
      metrics: { sseEvents: 1 },
    });
    expect(
      metrics.filter(
        (metric) =>
          typeof metric === 'object' &&
          metric !== null &&
          'phase' in metric &&
          metric.phase === 'complete',
      ),
    ).toHaveLength(1);
  });

  it.each([null, new AbortController().signal])('honors a replacement signal (%s)', async (signal) => {
    const input = new Request('https://chatgpt.com' + conversation, {
      method: 'POST',
      signal: AbortSignal.abort(),
    });
    const error = new TypeError('network error');
    page.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse(['data: [DONE]\n\n']))
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(input.signal.reason);
    initializeCapture(chatgptAdapter);

    const reader = (await page.fetch(input, { signal })).body?.getReader();
    if (!reader) throw new Error('Expected a response stream');
    await reader.read();
    await reader.read();
    expect(metrics.at(-1)).toMatchObject({ phase: 'complete', metrics: { sseEvents: 1 } });
    await expect(page.fetch(input, { signal })).rejects.toBe(error);
    expect(metrics.at(-1)).toMatchObject({ phase: 'fetch-error' });
    await expect(page.fetch(input)).rejects.toBe(input.signal.reason);
    expect(metrics.at(-1)).toMatchObject({ phase: 'aborted' });
  });

  it.each(['pipeTo', 'text', 'cancel'])(
    'keeps capturing when a locked body rejects %s',
    async (operation) => {
      page.fetch = async () => sseResponse(['data: hello\n\n', 'data: [DONE]\n\n']);
      initializeCapture(chatgptAdapter);

      const response = await page.fetch(conversation, { method: 'POST' });
      if (!response.body) throw new Error('Expected a response stream');
      const reader = response.body.getReader();
      await reader.read();
      if (operation === 'pipeTo') {
        await expect(response.body.pipeTo(new WritableStream())).rejects.toBeInstanceOf(TypeError);
      } else if (operation === 'text') {
        await expect(response.text()).rejects.toBeInstanceOf(TypeError);
      } else {
        await expect(response.body.cancel()).rejects.toBeInstanceOf(TypeError);
      }
      await reader.read();
      await reader.read();
      expect(metrics.at(-1)).toMatchObject({
        phase: 'complete',
        reason: null,
        metrics: { sseEvents: 2, bodyBytes: 27 },
      });
    },
  );

  it('keeps capturing a byte stream when a BYOB read rejects its buffer', async () => {
    const payload = 'data: [DONE]\n\n';
    const stream = new ReadableStream({
      type: 'bytes',
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      },
    });
    page.fetch = async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    initializeCapture(chatgptAdapter);
    const reader = (await page.fetch(conversation, { method: 'POST' })).body?.getReader({ mode: 'byob' });
    if (!reader) throw new Error('Expected a BYOB reader');

    await expect(reader.read(new Uint8Array(0))).rejects.toBeInstanceOf(TypeError);
    const chunk = await reader.read(new Uint8Array(32));
    expect(new TextDecoder().decode(chunk.value)).toBe(payload);
    await expect(reader.read(new Uint8Array(32))).resolves.toMatchObject({ done: true });
    expect(metrics.at(-1)).toMatchObject({ phase: 'complete', metrics: { sseEvents: 1 } });
  });

  it('reports a stream error and preserves the rejected read reason', async () => {
    const failure = new Error('body failed');
    const stream = new ReadableStream({ pull(controller) { controller.error(failure); } });
    page.fetch = async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    initializeCapture(chatgptAdapter);
    const reader = (await page.fetch(conversation, { method: 'POST' })).body?.getReader();
    if (!reader) throw new Error('Expected a reader');

    await expect(reader.read()).rejects.toBe(failure);
    expect(metrics.at(-1)).toMatchObject({ phase: 'read-error' });
  });

  it('publishes cancellation when cancelling a pending read', async () => {
    page.fetch = async () =>
      new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
    initializeCapture(chatgptAdapter);
    const reader = (await page.fetch(conversation, { method: 'POST' })).body?.getReader();
    if (!reader) throw new Error('Expected a response stream');

    const pendingRead = reader.read();
    await reader.cancel();
    await expect(pendingRead).resolves.toMatchObject({ done: true });
    expect(metrics.at(-1)).toMatchObject({ phase: 'cancelled' });
  });

  it('keeps capturing when a pending reader releases its lock', async () => {
    const pair = new TransformStream<Uint8Array>();
    page.fetch = async () =>
      new Response(pair.readable, { headers: { 'content-type': 'text/event-stream' } });
    initializeCapture(chatgptAdapter);
    const body = (await page.fetch(conversation, { method: 'POST' })).body;
    if (!body) throw new Error('Expected a response stream');

    const firstReader = body.getReader();
    const pendingRead = firstReader.read();
    firstReader.releaseLock();
    await expect(pendingRead).rejects.toBeInstanceOf(TypeError);

    const secondReader = body.getReader();
    const writer = pair.writable.getWriter();
    await Promise.all([secondReader.read(), writer.write(new TextEncoder().encode('data: [DONE]\n\n'))]);
    await Promise.all([secondReader.read(), writer.close()]);
    expect(metrics.at(-1)).toMatchObject({ phase: 'complete', metrics: { sseEvents: 1 } });
  });

  it('keeps the iterator release reason on the partial snapshot only', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      page.fetch = async () => sseResponse(['data: hello\n\n', 'data: [DONE]\n\n']);
      initializeCapture(chatgptAdapter);
      const body = (await page.fetch(conversation, { method: 'POST' })).body;
      if (!body) throw new Error('Expected a response stream');

      let preventCancel = true;
      const getPolicy = vi.fn(() => preventCancel);
      const iterator = body.values({ get preventCancel() { return getPolicy(); } });
      preventCancel = false;
      await iterator.next();
      await iterator.return?.();
      expect(getPolicy).toHaveBeenCalledTimes(1);
      expect(metrics.at(-1)).toMatchObject({ phase: 'partial', reason: 'iterator-released' });
      now = 150;
      const reader = body.getReader();
      await reader.read();
      expect(metrics.at(-1)).toMatchObject({ phase: 'streaming', reason: null, metrics: { sseEvents: 2 } });
      await reader.read();
    } finally {
      clock.mockRestore();
    }
  });

  it('lets native fetch read an accessor-backed method exactly once', async () => {
    let calls = 0;
    const init = {
      get method() {
        return ++calls === 1 ? 'POST' : 'GET';
      },
    };
    const input = 'https://chatgpt.com' + conversation;
    page.fetch = async (url, options) => new Response(new Request(url, options).method);
    initializeCapture(chatgptAdapter);

    expect(await (await page.fetch(input, init)).text()).toBe('POST');
    expect(calls).toBe(1);
    expect(metrics).toEqual([]);
  });

  it('preserves failures and distinguishes HTTP errors from unsupported bodies', async () => {
    const error = new TypeError('network error');
    page.fetch = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response('ordinary body'));
    initializeCapture(chatgptAdapter);

    const send = () => page.fetch(conversation, { method: 'POST' });
    await expect(send()).rejects.toBe(error);
    expect(metrics.at(-1)).toMatchObject({ phase: 'fetch-error' });
    expect((await send()).status).toBe(500);
    expect(metrics.at(-1)).toMatchObject({ phase: 'http-error', metrics: { status: 500 } });
    expect(await (await send()).text()).toBe('ordinary body');
    expect(metrics.at(-1)).toMatchObject({ phase: 'unsupported-body', protocol: 'other' });
  });
});
