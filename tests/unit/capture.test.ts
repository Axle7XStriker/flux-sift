import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeCapture } from '../../src/capture';
import { chatgptAdapter } from '../../src/providers/chatgpt';
import type { CaptureSnapshot } from '../../src/shared/schema';

const streamMethods = Object.getOwnPropertyDescriptors(ReadableStream.prototype);
const readerMethods = [ReadableStreamDefaultReader.prototype, ReadableStreamBYOBReader.prototype]
  .map((prototype) => [prototype, Object.getOwnPropertyDescriptors(prototype)] as const);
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
  let metrics: CaptureSnapshot[];

  beforeEach(() => {
    page = Object.assign(new EventTarget(), { fetch });
    metrics = [];
    page.addEventListener('flux-sift:capture:v1', (event) => {
      if (event instanceof CustomEvent) {
        const snapshot: CaptureSnapshot = JSON.parse(event.detail);
        metrics.push(snapshot);
      }
    });
    vi.stubGlobal('window', page);
    vi.stubGlobal('document', { baseURI: 'https://chatgpt.com/' });
  });

  afterEach(() => {
    Object.defineProperties(ReadableStream.prototype, streamMethods);
    Object.defineProperties(Response.prototype, responseMethods);
    for (const [prototype, methods] of readerMethods) Object.defineProperties(prototype, methods);
    vi.unstubAllGlobals();
  });

  it('measures the first reply and releases the abort listener when it finishes', async () => {
    page.fetch = async () => sseResponse(['data: [DONE]\n\n']);
    initializeCapture(chatgptAdapter);
    const { signal } = new AbortController();
    const removeAbortListener = vi.spyOn(signal, 'removeEventListener');
    const response = await page.fetch(conversation, { method: 'POST', signal });
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Expected a readable response');

    expect((await reader.read()).done).toBe(false);
    expect((await reader.read()).done).toBe(true);
    expect(metrics.map(({ phase }) => phase)).toEqual(['pending', 'headers', 'streaming', 'complete']);
    expect(metrics.at(-1)?.metrics.firstVisibleTextMs).toBeNull();
    expect(removeAbortListener).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it.each(['raw', 'decoded'])('timestamps the first complete visible reply frame in %s reads', async (mode) => {
    const data = (event: unknown) => `data: ${JSON.stringify(event)}\r\n\r\n`;
    const message = (channel: string, text: string) => ({
      p: '', o: 'add', v: { message: {
        author: { role: 'assistant' }, channel, content: { content_type: 'text', parts: [text] },
      } },
    });
    const patch = (v: string) => ({ p: '/message/content/parts/0', o: 'append', v });
    const metadata = 'event: delta_encoding\r\n' + data('v1');
    const early = data(patch('unattributed text')) + data(message('analysis', 'private thought')) +
      data(patch('more thoughts')) + data(message('final', '')) + data(patch('x'.repeat(70_000))) +
      data({ p: '', o: 'patch', v: [patch(' \t')] });
    const visible = 'data: {\r\ndata: "v":"é"}\r\n\r\n';
    const encoder = new TextEncoder();
    const bytes = encoder.encode(visible);
    const split = bytes.indexOf(0xc3) + 1;
    const terminal = data({ v: 'later reply text' }) + 'data: [DONE]\r\n\r\n';
    page.fetch = async () => sseResponse([
      metadata, early, bytes.subarray(0, split), bytes.subarray(split, -2), bytes.subarray(-2), terminal,
    ]);
    initializeCapture(chatgptAdapter);

    let now = 1000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const response = await page.fetch(conversation, { method: 'POST' });
      const stream = mode === 'decoded' ? response.body!.pipeThrough(new TextDecoderStream()) : response.body!;
      const reader = stream.getReader();
      for (const at of [5, 10, 15, 20]) {
        now = 1000 + at;
        expect((await reader.read()).done).toBe(false);
        expect(metrics.at(-1)?.metrics).toMatchObject({ firstEventMs: 5, firstVisibleTextMs: null });
      }

      now = 1030;
      expect((await reader.read()).done).toBe(false);
      expect(metrics.at(-1)).toMatchObject({
        phase: 'streaming',
        metrics: { firstEventMs: 5, firstVisibleTextMs: 30, sseEvents: 8 },
      });

      now = 1040;
      expect((await reader.read()).done).toBe(false);
      expect((await reader.read()).done).toBe(true);
      expect(metrics.at(-1)).toMatchObject({
        phase: 'complete',
        metrics: { firstEventMs: 5, firstVisibleTextMs: 30, sseEvents: 10 },
      });
      expect(JSON.stringify(metrics)).not.toMatch(/private thought|later reply text|é/);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['p', 'o'] as const)('inherits %s inside a batched reply patch', async (omitted) => {
    const path = '/message/content/parts/0';
    const events = [
      { message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: [''] } } },
      { p: path, o: 'append', v: ' ' },
      { o: 'patch', v: [omitted === 'p' ? { o: 'append', v: 'Hello' } : { p: path, v: 'Hello' }] },
    ];
    page.fetch = async () => sseResponse([
      ...events.map((event) => `data: ${JSON.stringify(event)}\n\n`), 'data: [DONE]\n\n',
    ]);
    initializeCapture(chatgptAdapter);

    const reader = (await page.fetch(conversation, { method: 'POST' })).body!.getReader();
    await reader.read();
    await reader.read();
    expect(metrics.at(-1)?.metrics.firstVisibleTextMs).toBeNull();
    await reader.read();
    expect(metrics.at(-1)?.metrics.firstVisibleTextMs).toEqual(expect.any(Number));
    await reader.read();
    await reader.read();
    expect(metrics.at(-1)).toMatchObject({ phase: 'complete', metrics: { sseEvents: 4 } });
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

  it('preserves bytes and correlates 60 interleaved streams with fragmented SSE', async () => {
    const encoder = new TextEncoder();
    const fixtures = Array.from({ length: 60 }, (_, index) => {
      const events = index + 1;
      const text = '\uFEFF: keepalive\r\n\r\n' +
        `data: stream ${index} €\rdata: second line\r\r` +
        'data\n\n'.repeat(events - 1) +
        (index % 2 === 0 ? 'data:[DONE]\r\n\r\n' : 'data: [DONE]\n');
      return { bytes: encoder.encode(text), index, events };
    });
    const responses = fixtures.map(({ bytes }) =>
      sseResponse(Array.from(bytes, (byte) => Uint8Array.of(byte))),
    );
    page.fetch = async (input) => responses[Number(new URL(String(input), 'https://chatgpt.com').searchParams.get('id'))]!;
    initializeCapture(chatgptAdapter);

    await Promise.all(fixtures.map(async ({ bytes, index }) => {
      const response = await page.fetch(`${conversation}?id=${index}`, { method: 'POST' });
      const reader = response.body!.getReader();
      const received: number[] = [];
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        received.push(...chunk.value);
      }
      expect(Uint8Array.from(received)).toEqual(bytes);
    }));

    const finals = metrics.filter(({ phase }) => phase === 'complete' || phase === 'unconfirmed-eof');
    expect(finals).toHaveLength(fixtures.length);
    expect(new Set(finals.map(({ id }) => id)).size).toBe(fixtures.length);
    for (const { bytes, index, events } of fixtures) {
      const complete = index % 2 === 0;
      expect(finals.find(({ id }) => id === `r${index + 1}`)).toMatchObject({
        phase: complete ? 'complete' : 'unconfirmed-eof',
        metrics: { bodyBytes: bytes.length, chunks: bytes.length, sseEvents: events + Number(complete) },
      });
    }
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

  it('reports a body failure between reads', async () => {
    const failure = new Error('body failed while the app was processing a chunk');
    const payload = new TextEncoder().encode('data: hello\n\n');
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        controller.enqueue(payload);
      },
    });
    page.fetch = async () =>
      new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    initializeCapture(chatgptAdapter);
    const reader = (await page.fetch(conversation, { method: 'POST' })).body?.getReader();
    if (!reader) throw new Error('Expected a response stream');

    await expect(reader.read()).resolves.toEqual({ done: false, value: payload });
    source.error(failure);
    await expect(reader.closed).rejects.toBe(failure);
    expect(metrics.at(-1)).toMatchObject({ phase: 'read-error', metrics: { sseEvents: 1 } });
  });

  it('preserves a failed cancellation when a duplicate settles first', async () => {
    const failure = new Error('source cancel failed');
    let rejectCancellation!: (reason: Error) => void;
    const cancellation = new Promise<void>((_, reject) => {
      rejectCancellation = reject;
    });
    const stream = new ReadableStream({
      cancel: () => cancellation,
    });
    page.fetch = async () =>
      new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    initializeCapture(chatgptAdapter);
    const reader = (await page.fetch(conversation, { method: 'POST' })).body?.getReader();
    if (!reader) throw new Error('Expected a response stream');

    const first = reader.cancel();
    await expect(reader.cancel()).resolves.toBeUndefined();
    rejectCancellation(failure);
    await expect(first).rejects.toBe(failure);
    expect(metrics.at(-1)).toMatchObject({ phase: 'read-error' });
  });

  it('reports EOF after truncated terminal marker and preserves consumed bytes', async () => {
    const parts = ['data: hello\r', '\n\r\ndata:[DO', 'NE]\n'];
    page.fetch = async () => sseResponse(parts);
    initializeCapture(chatgptAdapter);
    const response = await page.fetch(conversation, { method: 'POST' });
    if (!response.body) throw new Error('Expected a response stream');

    const chunks: number[] = [];
    for await (const chunk of response.body) chunks.push(...chunk);
    expect(new Uint8Array(chunks)).toEqual(new TextEncoder().encode(parts.join('')));
    expect(metrics.at(-1)).toMatchObject({
      phase: 'unconfirmed-eof',
      metrics: { bodyBytes: chunks.length, chunks: 3, sseEvents: 1 },
    });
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

  it('does not mistake a released iterator for the end of the response', async () => {
    const firstFrame = 'data: hello\n\n';
    const terminalFrame = 'data: [DONE]\n\n';
    page.fetch = async () => sseResponse([firstFrame, terminalFrame]);
    initializeCapture(chatgptAdapter);

    const body = (await page.fetch(conversation, { method: 'POST' })).body;
    if (!body) throw new Error('Expected a response stream');

    const iterator = body.values({ preventCancel: true });
    const first = await iterator.next();
    await iterator.return?.();
    await expect(iterator.next()).resolves.toMatchObject({ done: true });

    const reader = body.getReader();
    const terminal = await reader.read();
    const decoder = new TextDecoder();
    expect(decoder.decode(first.value)).toBe(firstFrame);
    expect(decoder.decode(terminal.value)).toBe(terminalFrame);
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(metrics.at(-1)).toMatchObject({ phase: 'complete', metrics: { sseEvents: 2 } });
  });

  it('preserves a valid decoder pipe when the encoding property is shadowed', async () => {
    const payload = 'data: [DONE]\n\n';
    function pipe(body: ReadableStream<Uint8Array>) {
      const decoder = new TextDecoderStream();
      Object.defineProperty(decoder, 'encoding', {
        get() { throw new Error('The native pipe does not need the encoding property'); },
      });
      return body.pipeThrough(decoder);
    }

    const nativeBody = sseResponse([payload]).body;
    if (!nativeBody) throw new Error('Expected a response stream');
    const nativeReader = pipe(nativeBody).getReader();
    await expect(nativeReader.read()).resolves.toEqual({ value: payload, done: false });
    await expect(nativeReader.read()).resolves.toMatchObject({ done: true });

    page.fetch = async () => sseResponse([payload]);
    initializeCapture(chatgptAdapter);
    const body = (await page.fetch(conversation, { method: 'POST' })).body;
    if (!body) throw new Error('Expected a response stream');

    const reader = pipe(body).getReader();
    await expect(reader.read()).resolves.toEqual({ value: payload, done: false });
    await expect(reader.read()).resolves.toMatchObject({ done: true });
  });

  it.each(['raw', 'decoded', 'decoded with ignoreBOM'] as const)('strips only one leading BOM on the %s path', async (path) => {
    const payload = '\uFEFF\uFEFFdata: ignore this field\r\n\r\ndata:[DONE]\r\n\r\n';
    const bytes = new TextEncoder().encode(payload);
    page.fetch = async () => sseResponse(Array.from(bytes, (byte) => Uint8Array.of(byte)));
    initializeCapture(chatgptAdapter);

    const body = (await page.fetch(conversation, { method: 'POST' })).body;
    if (!body) throw new Error('Expected a response stream');

    let result = '';
    const ignoreBOM = path === 'decoded with ignoreBOM';
    if (path !== 'raw') {
      for await (const chunk of body.pipeThrough(new TextDecoderStream('utf-8', { ignoreBOM }))) result += chunk;
    } else {
      const decoder = new TextDecoder();
      for await (const chunk of body) result += decoder.decode(chunk, { stream: true });
      result += decoder.decode();
    }

    expect(result).toBe(ignoreBOM ? payload : payload.slice(1));
    expect(metrics.at(-1)).toMatchObject({ phase: 'complete', metrics: { sseEvents: 1 } });
  });

  it('keeps capturing after release through the reader prototype', async () => {
    page.fetch = async () => sseResponse(['data: [DONE]\n\n']);
    initializeCapture(chatgptAdapter);
    const body = (await page.fetch(conversation, { method: 'POST' })).body!;
    const first = body.getReader();
    const closed = first.closed;
    ReadableStreamDefaultReader.prototype.releaseLock.call(first);
    const reader = body.getReader();

    await expect(closed).rejects.toBeInstanceOf(TypeError);
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value)).toBe('data: [DONE]\n\n');
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(metrics.at(-1)).toMatchObject({ phase: 'complete' });
  });

  it('records a body error before the application releases its lock', async () => {
    const failure = new TypeError('source error');
    let source!: ReadableStreamDefaultController;
    const stream = new ReadableStream({ start(controller) { source = controller; } });
    page.fetch = async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    initializeCapture(chatgptAdapter);
    const reader = (await page.fetch(conversation, { method: 'POST' })).body!.getReader();
    const closed = reader.closed;
    source.error(failure);
    reader.releaseLock();

    await expect(closed).rejects.toBe(failure);
    expect(metrics.at(-1)).toMatchObject({ phase: 'read-error' });
  });

  it('preserves an iterator cancellation failure when a later stream cancel resolves', async () => {
    const failure = new Error('source cancel failed');
    let rejectCancellation!: (reason: Error) => void;
    let cancelStarted!: () => void;
    const started = new Promise<void>((resolve) => { cancelStarted = resolve; });
    const cancellation = new Promise<void>((_, reject) => { rejectCancellation = reject; });
    const stream = new ReadableStream({ cancel() { cancelStarted(); return cancellation; } });
    page.fetch = async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    initializeCapture(chatgptAdapter);
    const body = (await page.fetch(conversation, { method: 'POST' })).body!;
    const iterator = body.values();
    const first = iterator.return!();
    await started;

    await expect(body.cancel()).resolves.toBeUndefined();
    rejectCancellation(failure);
    await expect(first).rejects.toBe(failure);
    expect(metrics.at(-1)).toMatchObject({ phase: 'read-error' });
  });
});
