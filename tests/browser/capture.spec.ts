import { chromium, expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Message, WorkerResponse } from '../../src/shared/messages';
import type { CaptureSnapshot } from '../../src/shared/schema';

// Load the packaged extension so this test covers the generated manifest and bundles.
const extension = resolve('dist');
// Provide a terminal SSE frame and multibyte content to exercise completion and byte counting.
const payload = 'data: {"message":{"author":{"role":"assistant"},' +
  '"content":{"content_type":"text","parts":["browser-fixture €"]}}}\r\n\r\n' +
  'data: [DONE]\r\n\r\n';
// Leave out the terminal marker so cancellation and EOF can be tested separately.
const partialPayload = 'data: browser-fixture €\n\n';

test('the installed extension records and manages ChatGPT SSE from the toolbar popup', async () => {
  // Use a dedicated browser profile so the test runs with the unpacked extension installed.
  const context = await chromium.launchPersistentContext('', {
    executablePath: process.env.CHROME_EXECUTABLE_PATH,
    channel: 'chromium',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });

  try {
    // Serve a controlled ChatGPT-origin page and response without sending any live traffic.
    await context.route('https://chatgpt.com/**', async (route) => {
      // Separate the fixture page, supported capture traffic, and unrelated requests.
      const url = new URL(route.request().url());
      if (url.pathname === '/') {
        await route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><script>
            window.fetchAtPageStart = window.fetch;
            if (location.search === '?early') {
              window.earlyResponse = fetch('/backend-api/f/conversation', { method: 'POST' })
                .then(async (response) => {
                  const decoder = new TextDecoder();
                  let text = '';
                  for await (const chunk of response.body) text += decoder.decode(chunk, { stream: true });
                  return text + decoder.decode();
                });
            }
          </script>`,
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

    // Observe runtime messages in the packaged background service worker.
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await worker.evaluate(() => {
      // Keep worker messages available for assertions after the page finishes reading.
      const snapshots: unknown[] = [];
      Reflect.set(globalThis, 'testCaptureSnapshots', snapshots);
      chrome.runtime.onMessage.addListener((message) => {
        if (message?.type === 'CAPTURE_SNAPSHOT') snapshots.push(message.payload);
      });
    });

    // Navigate an extension-enabled tab to the controlled provider origin.
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto('https://chatgpt.com/');
    const tabId = await worker.evaluate(async () => {
      // Resolve the capture tab while it is still the active browser tab.
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      return tabs[0]?.id;
    });
    if (tabId === undefined) throw new Error('Missing capture tab');

    const controls = await context.newPage();
    await controls.goto(new URL('/src/panel/index.html', worker.url()).href);
    await page.bringToFront();
    expect(await worker.evaluate(() => chrome.action.getPopup({}))).toBe(controls.url());
    // Exercise the packaged worker through Chrome messaging, as an extension client would.
    const send = (message: Message) =>
      controls.evaluate((command): Promise<WorkerResponse> => chrome.runtime.sendMessage(command), message);
    const policyOpened = context.waitForEvent('page');
    await controls.getByRole('link', { name: 'Privacy policy' }).click();
    const policy = await policyOpened;
    await expect(policy.getByRole('heading', { name: 'FluxSift privacy policy' })).toBeVisible();
    await policy.close();
    await page.bringToFront();
    await expect(controls.getByRole('button', { name: /start recording|stop recording/i })).toHaveCount(0);
    await expect(controls.getByText(/in milliseconds.*even while the popup is closed/)).toBeVisible();
    const clear = controls.getByRole('button', { name: 'Clear history' });
    await expect(clear).toBeDisabled();

    // Fail the first archive write to exercise retry across the real bridge and worker.
    await worker.evaluate(() => {
      const set = chrome.storage.local.set.bind(chrome.storage.local);
      chrome.storage.local.set = () => {
        chrome.storage.local.set = set;
        return Promise.reject(new Error('Injected archive failure'));
      };
    });

    // Collect page-side observations for comparison with worker results.
    const result = await page.evaluate(async () => {
      // Record page events independently of the runtime message observer.
      const snapshots: CaptureSnapshot[] = [];
      // Record readiness replies so the test can verify the page hook is active.
      const states: unknown[] = [];
      window.addEventListener('flux-sift:capture:v1', (event) => {
        if (event instanceof CustomEvent) snapshots.push(JSON.parse(event.detail));
      });
      window.addEventListener('flux-sift:ready:v1', (event) => {
        if (event instanceof CustomEvent) states.push(JSON.parse(event.detail));
      });
      window.dispatchEvent(new Event('flux-sift:ping:v1'));

      // Drive each stream through the page’s own reader while recording what it delivered.
      async function consume({ path, cancel }: { path: string; cancel: boolean }) {
        // Use the fetch reference captured by the first page script to verify early injection.
        const startupFetch: unknown = Reflect.get(window, 'fetchAtPageStart');
        if (typeof startupFetch !== 'function') throw new Error('Page startup script did not run');
        // Exercise a real Response body from the supported provider route.
        const response: Response = await Reflect.apply(startupFetch, window, [path, { method: 'POST' }]);
        // Read through the same stream API the capture hook instruments.
        const reader = response.body?.getReader();
        if (!reader) throw new Error('Expected a response stream');

        // Reassemble UTF-8 content across read boundaries.
        const decoder = new TextDecoder();
        // Compare application-visible text against the fixture after capture.
        let text = '';
        // Measure raw bytes independently of the capture metrics.
        let bytes = 0;
        // Measure the number of chunks the application actually read.
        let chunks = 0;
        while (true) {
          // Check each read result for payload delivery or end of stream.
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

      // Exercise normal EOF after the terminal marker.
      const complete = await consume({ path: '/backend-api/f/conversation', cancel: false });
      // Exercise cancellation before a terminal marker arrives.
      const interrupted = await consume({ path: '/backend-api/f/conversation?partial', cancel: true });
      // Exercise EOF without a terminal marker.
      const eof = await consume({ path: '/backend-api/f/conversation?partial', cancel: false });
      // Exercise cancellation after the terminal marker arrives.
      const terminalCancel = await consume({ path: '/backend-api/f/conversation', cancel: true });
      // Record the event count before sending unsupported traffic.
      const snapshotCount = snapshots.length;
      // Verify an unsupported request still works without triggering capture.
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

    await expect.poll(() =>
      worker.evaluate(() => Reflect.get(globalThis, 'testCaptureSnapshots')),
    ).toContainEqual(expect.objectContaining({ id: 'r1', phase: 'complete' }));

    // Reuse metadata emitted by the real capture hook for the direct worker checks.
    const captured = result.snapshots.find(
      (snapshot) => snapshot?.id === 'r1' && snapshot.phase === 'complete',
    );
    if (!captured) throw new Error('Missing completed snapshot');
    expect(await send({ type: 'CAPTURE_SNAPSHOT', payload: captured })).toEqual({
      ok: false, error: 'Invalid capture sender',
    });
    expect(await send({
      type: 'CAPTURE_SNAPSHOT',
      payload: { ...captured, phase: 'unsupported-consumption', reason: null },
    })).toEqual({ ok: false, error: 'Invalid message' });

    // Send an invalid page event followed by a valid one to verify the bridge filters only the invalid pair.
    await page.evaluate((payload) => {
      window.dispatchEvent(new CustomEvent('flux-sift:capture:v1', {
        detail: JSON.stringify({ ...payload, id: 'r8', phase: 'aborted', reason: 'terminal-marker-abort' }),
      }));
      window.dispatchEvent(new CustomEvent('flux-sift:capture:v1', {
        detail: JSON.stringify({ ...payload, id: 'r9', phase: 'complete', reason: 'terminal-marker-abort' }),
      }));
    }, captured);
    await expect.poll(() =>
      worker.evaluate(() => Reflect.get(globalThis, 'testCaptureSnapshots')),
    ).toContainEqual(expect.objectContaining({ id: 'r9', reason: 'terminal-marker-abort' }));
    expect(await worker.evaluate(() => Reflect.get(globalThis, 'testCaptureSnapshots')))
      .not.toContainEqual(expect.objectContaining({ id: 'r8' }));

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
            firstVisibleTextMs: expect.any(Number),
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
    // Check the history returned by the real worker after the bridge forwards the stream snapshots.
    await expect.poll(() => send({ type: 'EXPORT_HISTORY' })).toMatchObject({
      ok: true,
      history: expect.arrayContaining([
        { tabId, snapshot: { id: 'r4', phase: 'complete' } },
        { tabId, snapshot: { id: 'r3', phase: 'unconfirmed-eof' } },
        { tabId, snapshot: { id: 'r2', phase: 'cancelled' } },
        { tabId, snapshot: { id: 'r1', phase: 'complete' } },
      ].map((entry) => expect.objectContaining({
        ...entry, snapshot: expect.objectContaining(entry.snapshot),
      }))),
    });
    const exported = await send({ type: 'EXPORT_HISTORY' });
    expect(JSON.stringify(exported)).not.toContain('browser-fixture');

    // Inspect a specific completed request and download the same history through the panel.
    const list = controls.getByRole('listbox', { name: 'Requests' });
    await expect(list.locator('option')).toHaveCount(4);
    // Select by the full option value to exercise the panel's request lookup.
    const cancelled = list.locator('option').filter({ hasText: /^r2 ·/ });
    await list.selectOption(await cancelled.getAttribute('value') ?? '');
    await expect(controls.getByRole('heading', { name: 'r2 · Reply stream interrupted' })).toBeVisible();
    await expect(controls.getByText('First SSE event')).toBeVisible();
    const visibleText = controls.locator('dt:text-is("First visible text") + dd');
    await expect(visibleText).toHaveText('—');
    await expect(controls.locator('.timeline-text-marker')).toHaveCount(0);
    const complete = list.locator('option').filter({ hasText: /^r1 ·/ });
    await list.selectOption(await complete.getAttribute('value') ?? '');
    await expect(visibleText).toHaveText(/^\d+ ms$/);
    await list.selectOption(await cancelled.getAttribute('value') ?? '');

    await controls.bringToFront();
    await expect(controls.getByRole('status')).toHaveText('Open ChatGPT to see live request metrics.');
    await expect(controls.getByRole('heading', { name: 'r2 · Reply stream interrupted' })).toBeVisible();
    await page.bringToFront();

    // Compare the JSON downloaded from the panel to the worker's export.
    const downloaded = controls.waitForEvent('download');
    await controls.getByRole('button', { name: 'Export JSON' }).click();
    // Inspect the actual file written by Chromium.
    const report = await downloaded;
    expect(report.suggestedFilename()).toBe('flux-sift-history.json');
    expect(JSON.parse(await readFile(await report.path(), 'utf8'))).toEqual(
      expect.objectContaining({ history: 'history' in exported ? exported.history : undefined }),
    );

    // Leave an SSE response unread so only navigation can retire its active record.
    await page.evaluate(async () => { await fetch('/backend-api/f/conversation', { method: 'POST' }); });
    await expect.poll(() => send({ type: 'GET_SNAPSHOT', tabId })).toMatchObject({
      active: [{ snapshot: { id: 'r5', phase: 'headers' } }],
    });
    // Switching tabs temporarily hides active requests without losing the chosen one.
    const active = list.locator('option').filter({ hasText: /^r5 ·/ });
    await list.selectOption(await active.getAttribute('value') ?? '');
    await controls.bringToFront();
    await expect(active).toHaveCount(0);
    await page.bringToFront();
    await expect(controls.getByRole('heading', { name: 'r5 · Waiting for reply data' })).toBeVisible();
    const devtools = await context.newCDPSession(controls);
    try {
      await devtools.send('ServiceWorker.enable');
      await devtools.send('ServiceWorker.stopAllWorkers');
      await expect.poll(() => send({ type: 'GET_SNAPSHOT', tabId })).toMatchObject({
        ...exported, active: [{ snapshot: { id: 'r5', phase: 'headers' } }],
      });
      await expect.poll(async () => {
        const currentWorker = context.serviceWorkers().find((entry) => entry.url() === worker.url());
        return currentWorker?.evaluate(() => !Reflect.has(globalThis, 'testCaptureSnapshots'));
      }).toBe(true);
    } finally {
      await devtools.detach();
    }
    await page.reload();
    await expect.poll(() => send({ type: 'GET_SNAPSHOT', tabId })).toEqual({
      ...exported, active: [],
    });
    const currentWorker = context.serviceWorkers().find((entry) => entry.url() === worker.url());
    await currentWorker?.evaluate(() => {
      const get = chrome.storage.session.get.bind(chrome.storage.session);
      chrome.storage.session.get = (...args: Parameters<typeof get>) => {
        chrome.storage.session.get = get;
        return Promise.reject(new Error('Injected request-state read failure'));
      };
    });
    await page.goto('https://chatgpt.com/?early');
    const earlyBody = await page.evaluate(() => Reflect.get(window, 'earlyResponse'));
    expect(earlyBody).toBe(payload);
    await expect.poll(async () => {
      const response = await send({ type: 'EXPORT_HISTORY' });
      return 'history' in response ? response.history.length : 0;
    }).toBe(5);
    const confirmation = controls.getByRole('dialog');
    await clear.click();
    await confirmation.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirmation).toBeHidden();
    await expect(controls.getByRole('button', { name: 'Export JSON' })).toBeEnabled();
    await page.evaluate(async () => {
      const response = await fetch('/backend-api/f/conversation', { method: 'POST' });
      Reflect.set(window, 'pendingReply', response);
    });
    await expect.poll(() => send({ type: 'GET_SNAPSHOT', tabId })).toMatchObject({
      active: [{ snapshot: { phase: 'headers' } }],
    });
    await clear.click();
    await confirmation.getByRole('button', { name: 'Clear history' }).click();
    await expect(controls.getByRole('button', { name: 'Export JSON' })).toBeDisabled();
    await expect(clear).toBeDisabled();
    expect(await send({ type: 'GET_SNAPSHOT', tabId })).toMatchObject({
      ok: true, active: [{ snapshot: { phase: 'headers' } }], history: [],
    });
    await page.evaluate(async () => {
      const response: Response = Reflect.get(window, 'pendingReply');
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Missing response body');
      while (!(await reader.read()).done) {}
    });
    await expect.poll(() => send({ type: 'GET_SNAPSHOT', tabId })).toMatchObject({
      active: [], history: [{ snapshot: { phase: 'complete' } }],
    });
    // Commit a non-provider document while an image blocks the load event.
    await context.route('https://example.com/', (route) => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><p>Other site</p><img src="/pending.png">',
    }));
    await context.route('https://example.com/pending.png', () => new Promise(() => {}));
    await page.goto('https://example.com/', { waitUntil: 'domcontentloaded' });
    await expect(controls.getByRole('status')).toHaveText('Open ChatGPT to see live request metrics.');
    const fresh = await context.newPage();
    await fresh.goto('https://chatgpt.com/?early');
    expect(await fresh.evaluate(() => Reflect.get(window, 'earlyResponse'))).toBe(payload);
    await expect.poll(async () => {
      const response = await send({ type: 'EXPORT_HISTORY' });
      return 'history' in response ? response.history.map((entry) => entry.snapshot.phase) : [];
    }).toEqual(['complete', 'complete']);
  } finally {
    await context.close();
  }
});

test('the popup distinguishes request failures and incomplete replies from open streams', async () => {
  const context = await chromium.launchPersistentContext('', {
    executablePath: process.env.CHROME_EXECUTABLE_PATH,
    channel: 'chromium',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });

  const pendingFailure = Promise.withResolvers<void>();
  try {
    await context.route('https://chatgpt.com/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
      } else if (url.searchParams.has('failure')) {
        await pendingFailure.promise;
        await route.abort('failed');
      } else if (url.searchParams.has('http-error')) {
        await route.fulfill({ status: 429, body: 'Fixture rate limit' });
      } else {
        await route.fulfill({
          contentType: 'text/event-stream',
          body: url.searchParams.has('complete') ? payload : partialPayload,
        });
      }
    });

    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const page = context.pages()[0] ?? await context.newPage();
    const panel = await context.newPage();
    await page.goto('https://chatgpt.com/');
    await panel.goto(new URL('/src/panel/index.html', worker.url()).href);
    await page.bringToFront();

    const list = panel.getByRole('listbox', { name: 'Requests' });
    const details = panel.locator('article');
    const modelAdvice = details.getByText(/if ChatGPT reports a limit for this model.*try switching models/i);
    async function chooseRequest(id: string) {
      const option = list.locator('option').filter({ hasText: new RegExp(`^${id} ·`) });
      await expect(option).toHaveCount(1);
      await list.selectOption(await option.getAttribute('value') ?? '');
    }
    async function expectOutcome(id: string, outcome: string, action: 'wait' | 'retry' | 'complete') {
      await expect(details.getByRole('heading', { name: `${id} · ${outcome}` })).toBeVisible();
      const wait = details.getByText(/\bwait\b/i);
      const retry = details.getByText(/\bretry\b/i);
      await expect(wait).toHaveCount(action === 'wait' ? 1 : 0);
      await expect(retry).toHaveCount(action === 'retry' ? 1 : 0);
      await expect(modelAdvice).toHaveCount(action === 'retry' ? 1 : 0);
    }

    await page.evaluate(() => {
      void fetch('/backend-api/conversation?failure', { method: 'POST' }).catch(() => {});
    });
    await chooseRequest('r1');
    await expectOutcome('r1', 'Waiting for headers', 'wait');
    pendingFailure.resolve();
    await expectOutcome('r1', 'Request failed before headers', 'retry');

    await page.evaluate(() => fetch('/backend-api/conversation?http-error', { method: 'POST' }).then(() => {}));
    await chooseRequest('r2');
    await expectOutcome('r2', 'HTTP error', 'retry');
    await expect(details.getByText(/429/)).toBeVisible();

    await page.evaluate(async () => {
      const response = await fetch('/backend-api/conversation', { method: 'POST' });
      Reflect.set(window, 'fixtureReader', response.body?.getReader());
    });
    await chooseRequest('r3');
    await expectOutcome('r3', 'Waiting for reply data', 'wait');
    await page.evaluate(async () => { await Reflect.get(window, 'fixtureReader').read(); });
    await expectOutcome('r3', 'Reply stream open', 'wait');
    await page.evaluate(async () => { await Reflect.get(window, 'fixtureReader').cancel(); });
    await expectOutcome('r3', 'Reply stream interrupted', 'retry');

    for (const complete of [false, true]) {
      await page.evaluate(async (isComplete) => {
        const response = await fetch(`/backend-api/conversation?${isComplete ? 'complete' : 'eof'}`, { method: 'POST' });
        const reader = response.body!.getReader();
        while (!(await reader.read()).done) {}
      }, complete);
    }
    await chooseRequest('r4');
    await expectOutcome('r4', 'Reply ended without a completion marker', 'retry');
    await chooseRequest('r5');
    await expectOutcome('r5', 'Reply complete', 'complete');
  } finally {
    pendingFailure.resolve();
    await context.close();
  }
});

test('the panel recovers from storage errors and preserves history browsing', async () => {
  // Verify recovery through the packaged extension and real Chrome storage notifications.
  const context = await chromium.launchPersistentContext('', {
    executablePath: process.env.CHROME_EXECUTABLE_PATH,
    channel: 'chromium',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });

  try {
    await context.route('https://chatgpt.com/**', (route) => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><p>ChatGPT fixture</p>',
    }));
    // Use a provider tab and a panel document in the same browser window.
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const page = context.pages()[0] ?? await context.newPage();
    const panel = await context.newPage();
    await page.goto('https://chatgpt.com/');
    await panel.goto(new URL('/src/panel/index.html', worker.url()).href);
    await page.bringToFront();
    await worker.evaluate(async () => {
      // Seed a list long enough to scroll and use repeated page-local request IDs.
      const history = Array.from({ length: 100 }, (_, index) => ({
        tabId: 1, documentId: `doc-${index}`, generation: 'old',
        snapshot: {
          id: 'r1', seq: 2, phase: 'complete', protocol: 'SSE', route: 'conversation',
          mode: 'reader', reason: null,
          metrics: {
            elapsedMs: 160, headersMs: 1, firstReadMs: 2, firstEventMs: 60,
            ...(index < 3 ? { firstVisibleTextMs: [100, 0, 160][index] } : {}),
            ...(index === 3 ? { elapsedMs: 1440, firstEventMs: 120, firstVisibleTextMs: 860 } : {}),
            status: 200, bodyBytes: index, chunks: 1, sseEvents: 1, decodedUnits: null,
          },
        },
      }));
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id === undefined) throw new Error('Missing capture tab');
      const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
      if (!frame) throw new Error('Missing capture document');
      await chrome.storage.session.set({
        requestsByTab: {
          [tab.id]: {
            documentId: frame.documentId, lastStarted: 2,
            active: { invalid: { tabId: tab.id, documentId: frame.documentId, snapshot: { id: 'r2', phase: 'headers' } } },
          },
        },
      });
      await chrome.storage.local.set({ history });
    });

    // Compare visible option labels, which must distinguish otherwise identical records.
    const list = panel.getByRole('listbox', { name: 'Requests' });
    await expect(list.locator('option')).toHaveCount(100);
    await expect(list.locator('option').first()).toContainText('Doc doc-0');
    await expect(list.locator('option').nth(1)).toContainText('Doc doc-1');

    const legendLabels = panel.locator('.timeline-legend > span');
    await expect(legendLabels).toHaveText([
      'Before headers 1 ms', 'Before first read 1 ms', 'After first read 158 ms', 'First visible text 100 ms',
    ]);
    const segmentColors = await legendLabels.evaluateAll((labels) =>
      labels.slice(0, 3).map((label) => getComputedStyle(label).color),
    );
    expect(new Set(segmentColors).size).toBe(3);
    const bar = panel.locator('.timeline-bar');
    const gradient = await bar.evaluate((element) => getComputedStyle(element).backgroundImage);
    for (const color of segmentColors) expect(gradient).toContain(color);
    expect(gradient).toContain('0.625%');
    expect(gradient).toContain('1.25%');

    const marker = panel.locator('.timeline-text-marker');
    await expect(marker).toBeVisible();
    await expect(panel.locator('.timeline-legend').getByText('First visible text 100 ms')).toBeVisible();
    const markerCenter = await marker.evaluate((element) => {
      const markerBox = element.getBoundingClientRect();
      const barBox = element.parentElement!.getBoundingClientRect();
      return (markerBox.x + markerBox.width / 2 - barBox.x) / barBox.width;
    });
    expect(markerCenter).toBeCloseTo(100 / 160);

    for (const [index, time] of [[1, 0], [2, 160]] as const) {
      await list.selectOption({ index });
      await expect(panel.locator('.timeline-legend').getByText(`First visible text ${time} ms`)).toBeVisible();
      expect(await marker.evaluate((element) => {
        const tick = element.getBoundingClientRect();
        const bar = element.parentElement!.getBoundingClientRect();
        return tick.top >= bar.top && tick.bottom <= bar.bottom &&
          tick.left >= bar.left && tick.right <= bar.right;
      })).toBe(true);
    }
    await list.selectOption({ index: 3 });
    await expect(legendLabels).toHaveText([
      'Before headers 1 ms', 'Before first read 1 ms', 'After first read 1438 ms', 'First visible text 860 ms',
    ]);
    expect(await legendLabels.evaluateAll((labels) =>
      labels.every((label) => label.scrollWidth <= label.clientWidth),
    )).toBe(true);
    await list.selectOption({ index: 0 });

    await panel.emulateMedia({ forcedColors: 'active' });
    const canvasText = await bar.evaluate((element) => getComputedStyle(element).outlineColor);
    const canvas = await panel.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
    expect(canvasText).not.toBe(canvas);
    const forcedGradient = await bar.evaluate((element) => getComputedStyle(element).backgroundImage);
    expect(forcedGradient).toContain(canvasText);
    expect(forcedGradient).toContain(canvas);
    expect(forcedGradient).toContain('0.625%');
    expect(forcedGradient).toContain('1.25%');
    await expect(marker).toHaveCSS('background-color', canvasText);
    await expect(marker).toHaveCSS('border-top-color', canvas);
    await panel.emulateMedia({ forcedColors: 'none' });

    // Scroll independently of the selected row before triggering a redraw.
    const scrollTop = await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      return element.scrollTop;
    });
    expect(scrollTop).toBeGreaterThan(100);

    await worker.evaluate(async () => {
      // Reject exactly one storage read while keeping the existing snapshot intact.
      const read = chrome.storage.session.get.bind(chrome.storage.session);
      chrome.storage.session.get = () => {
        chrome.storage.session.get = read;
        return Promise.reject(new Error('Fixture snapshot failure'));
      };
      const { history } = await chrome.storage.local.get('history');
      await chrome.storage.local.set({ history: history.slice(0, 99) });
    });
    await expect(panel.getByRole('alert')).toHaveText('Storage operation failed');

    await worker.evaluate(async () => {
      // Change history again so the panel can recover through its normal refresh.
      const { history } = await chrome.storage.local.get('history');
      await chrome.storage.local.set({ history: history.slice(0, 98) });
    });
    await expect(list.locator('option')).toHaveCount(98);
    await expect(panel.getByRole('alert')).toBeHidden();
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(scrollTop - 100);
  } finally {
    await context.close();
  }
});
