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
    page.addEventListener('flux-sift:metrics:v1', (event) => {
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
      bytes: 33,
      chunks: 5,
      events: 2,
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
      bytes: null,
      decodedUnits: text.length,
      events: 2,
    });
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
      events: 1,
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
    expect(metrics.at(-1)).toMatchObject({ phase: 'http-error', status: 500 });
    expect(await (await send()).text()).toBe('ordinary body');
    expect(metrics.at(-1)).toMatchObject({ phase: 'unsupported-body', protocol: 'other' });
  });
});
