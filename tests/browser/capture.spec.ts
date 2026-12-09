import { chromium, expect, test } from '@playwright/test';
import { resolve } from 'node:path';

const extension = resolve('dist');
const payload = 'data: browser-fixture €\r\n\r\ndata: [DONE]\r\n\r\n';
const partialPayload = 'data: browser-fixture €\n\n';

test('the installed extension measures ChatGPT SSE and distinguishes completion from interruption', async () => {
  const context = await chromium.launchPersistentContext('', {
    executablePath: process.env.CHROME_EXECUTABLE_PATH,
    channel: 'chromium',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });

  try {
    // Serve a controlled ChatGPT-origin page and response without sending any live traffic.
    await context.route('https://chatgpt.com/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') {
        await route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><script>window.fetchAtPageStart = window.fetch</script>',
        });
      } else if (url.pathname === '/backend-api/f/conversation') {
        await route.fulfill({
          contentType: 'text/event-stream',
          body: url.searchParams.has('partial') ? partialPayload : payload,
        });
      } else {
        await route.fulfill({ contentType: 'text/plain', body: 'unrelated' });
      }
    });

    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto('https://chatgpt.com/');
    const result = await page.evaluate(async () => {
      const snapshots: unknown[] = [];
      const states: unknown[] = [];
      window.addEventListener('flux-sift:capture:v1', (event) => {
        if (event instanceof CustomEvent) snapshots.push(JSON.parse(event.detail));
      });
      window.addEventListener('flux-sift:ready:v1', (event) => {
        if (event instanceof CustomEvent) states.push(JSON.parse(event.detail));
      });
      window.dispatchEvent(new Event('flux-sift:ping:v1'));

      async function consume({ path, cancel }: { path: string; cancel: boolean }) {
        const startupFetch: unknown = Reflect.get(window, 'fetchAtPageStart');
        if (typeof startupFetch !== 'function') throw new Error('Page startup script did not run');
        const response: Response = await Reflect.apply(startupFetch, window, [path, { method: 'POST' }]);
        const reader = response.body?.getReader();
        if (!reader) throw new Error('Expected a response stream');

        const decoder = new TextDecoder();
        let text = '';
        let bytes = 0;
        let chunks = 0;
        while (true) {
          const read = await reader.read();
          if (read.done) break;
          bytes += read.value.byteLength;
          chunks += 1;
          text += decoder.decode(read.value, { stream: true });
          if (cancel) {
            await reader.cancel();
            break;
          }
        }
        return { text: text + decoder.decode(), bytes, chunks };
      }

      const complete = await consume({ path: '/backend-api/f/conversation', cancel: false });
      const interrupted = await consume({ path: '/backend-api/f/conversation?partial', cancel: true });
      const eof = await consume({ path: '/backend-api/f/conversation?partial', cancel: false });
      const terminalCancel = await consume({ path: '/backend-api/f/conversation', cancel: true });
      const snapshotCount = snapshots.length;
      const unrelated = await fetch('/unrelated', { method: 'POST' });
      return {
        complete,
        interrupted,
        eof,
        terminalCancel,
        snapshots,
        states,
        snapshotCount,
        unrelated: await unrelated.text(),
      };
    });

    expect(result.states).toEqual([{ version: '1.0.0', hook: 'active' }]);
    expect(result.complete.text).toBe(payload);
    expect(result.interrupted.text).toBe(partialPayload);
    expect(result.eof.text).toBe(partialPayload);
    expect(result.terminalCancel.text).toBe(payload);
    expect(result.unrelated).toBe('unrelated');
    expect(result.snapshots).toHaveLength(result.snapshotCount);
    expect(result.snapshots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'r1',
          route: 'conversation-f',
          phase: 'complete',
          mode: 'reader',
          protocol: 'SSE',
          metrics: {
            status: 200,
            bodyBytes: result.complete.bytes,
            chunks: result.complete.chunks,
            sseEvents: 2,
            elapsedMs: expect.any(Number),
            headersMs: expect.any(Number),
            firstReadMs: expect.any(Number),
            firstEventMs: expect.any(Number),
            decodedUnits: null,
          },
        }),
        expect.objectContaining({
          id: 'r2',
          phase: 'cancelled',
          metrics: expect.objectContaining({ bodyBytes: result.interrupted.bytes, sseEvents: 1 }),
        }),
        expect.objectContaining({
          id: 'r3',
          phase: 'unconfirmed-eof',
          metrics: expect.objectContaining({ bodyBytes: result.eof.bytes, sseEvents: 1 }),
        }),
        expect.objectContaining({
          id: 'r4',
          phase: 'complete',
          reason: 'terminal-marker-cancel',
          metrics: expect.objectContaining({ bodyBytes: result.terminalCancel.bytes, sseEvents: 2 }),
        }),
      ]),
    );
    expect(JSON.stringify(result.snapshots)).not.toContain('browser-fixture');
  } finally {
    await context.close();
  }
});
