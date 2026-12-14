import { expect, test, vi } from 'vitest';
import { initializeCapture } from '../../src/capture';
import { chatgptAdapter } from '../../src/providers/chatgpt';
import { CAPTURE_EVENT } from '../../src/shared/messages';
import type { CaptureSnapshot } from '../../src/shared/schema';

const concurrency = 8;
const frames = Array.from({ length: 24 }, (_, index) =>
  `data: ${index} ${'x'.repeat(2048)} €\r\n\r\n`,
).concat('data: [DONE]\r\n\r\n');
const expected = frames.join('');
const encoder = new TextEncoder();
const chunks = frames.map((frame) => encoder.encode(frame));

async function sample(enabled: boolean): Promise<number> {
  const streamMethods = Object.getOwnPropertyDescriptors(ReadableStream.prototype);
  const readerMethods = [ReadableStreamDefaultReader.prototype, ReadableStreamBYOBReader.prototype]
    .map((prototype) => [prototype, Object.getOwnPropertyDescriptors(prototype)] as const);
  const responseMethods = Object.getOwnPropertyDescriptors(Response.prototype);
  const snapshots: CaptureSnapshot[] = [];
  const page = Object.assign(new EventTarget(), {
    async fetch(_input: string, _init: RequestInit) {
      let index = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 2));
          const chunk = chunks[index++];
          if (!chunk) throw new Error('Unexpected pull after end of fixture');
          controller.enqueue(chunk);
          if (index === chunks.length) controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  page.addEventListener(CAPTURE_EVENT, (event) => {
    if (event instanceof CustomEvent) snapshots.push(JSON.parse(event.detail));
  });
  vi.stubGlobal('window', page);
  vi.stubGlobal('document', { baseURI: 'https://chatgpt.com/' });

  try {
    if (enabled) initializeCapture(chatgptAdapter, () => 'test-recording');
    const start = performance.now();
    const bodies = await Promise.all(Array.from({ length: concurrency }, async () => {
      const response = await page.fetch('/backend-api/f/conversation', { method: 'POST' });
      const decoder = new TextDecoder();
      let body = '';
      for await (const chunk of response.body!) body += decoder.decode(chunk, { stream: true });
      return body + decoder.decode();
    }));
    const elapsed = performance.now() - start;

    expect(bodies).toEqual(Array(concurrency).fill(expected));
    if (enabled) {
      const finals = snapshots.filter(({ phase }) => phase === 'complete');
      expect(new Set(finals.map(({ id }) => id)).size).toBe(concurrency);
      expect(finals).toHaveLength(concurrency);
      for (const { metrics } of finals) {
        expect(metrics).toMatchObject({
          sseEvents: frames.length, chunks: frames.length, bodyBytes: encoder.encode(expected).length,
        });
      }
    } else {
      expect(snapshots).toEqual([]);
    }
    return elapsed;
  } finally {
    Object.defineProperties(ReadableStream.prototype, streamMethods);
    Object.defineProperties(Response.prototype, responseMethods);
    for (const [prototype, methods] of readerMethods) Object.defineProperties(prototype, methods);
    vi.unstubAllGlobals();
  }
}

test('measures capture overhead on identical paced streams', async () => {
  await sample(false);
  await sample(true);
  const baseline: number[] = [];
  const capture: number[] = [];
  for (let pair = 0; pair < 7; pair++) {
    const order = pair % 2 === 0 ? [false, true] : [true, false];
    for (const enabled of order) {
      (enabled ? capture : baseline).push(await sample(enabled));
    }
  }

  function summarize(samples: number[]) {
    const sorted = samples.toSorted((a, b) => a - b);
    return { minMs: sorted[0]!, medianMs: sorted[3]!, maxMs: sorted.at(-1)! };
  }

  const off = summarize(baseline);
  const on = summarize(capture);
  console.table({ baseline: off, capture: on });
  console.log(`Median overhead: ${((on.medianMs / off.medianMs - 1) * 100).toFixed(2)}%`);
});
