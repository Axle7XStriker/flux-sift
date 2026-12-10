import { chromium, expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Message, WorkerResponse } from '../../src/shared/messages';
import type { CaptureSnapshot } from '../../src/shared/schema';

// Load the packaged extension so this test covers the generated manifest and bundles.
const extension = resolve('dist');
// Provide a terminal SSE frame and multibyte content to exercise completion and byte counting.
const payload = 'data: browser-fixture €\r\n\r\ndata: [DONE]\r\n\r\n';
// Leave out the terminal marker so cancellation and EOF can be tested separately.
const partialPayload = 'data: browser-fixture €\n\n';

test('the installed extension records and manages ChatGPT SSE from the side panel', async () => {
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
    // Target the ChatGPT tab so the worker associates the recording with the real bridge sender.
    const tabId = await worker.evaluate(async () => {
      // Resolve the capture tab while it is still the active browser tab.
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      return tabs[0]?.id;
    });
    if (tabId === undefined) throw new Error('Missing capture tab');

    // Run recording and history commands from a trusted extension document.
    const controls = await context.newPage();
    await controls.goto(new URL('/src/panel/index.html', worker.url()).href);
    await page.bringToFront();
    // Verify Chrome wires the toolbar action to the packaged side panel.
    expect(await worker.evaluate(() => chrome.sidePanel.getPanelBehavior())).toEqual({
      openPanelOnActionClick: true,
    });
    // Exercise the packaged worker through Chrome messaging, as an extension client would.
    const send = (message: Message) =>
      controls.evaluate((command): Promise<WorkerResponse> => chrome.runtime.sendMessage(command), message);
    expect(await send({ type: 'GET_SNAPSHOT', tabId })).toEqual({
      ok: true, capturing: false, active: [], history: [],
    });
    await expect(controls.getByRole('status')).toHaveText('Recording off · ChatGPT');
    await controls.getByRole('button', { name: 'Start recording' }).click();
    await expect(controls.getByRole('button', { name: 'Stop recording' })).toBeEnabled();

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
    const list = controls.getByLabel('Requests');
    await expect(list.locator('option')).toHaveCount(4);
    // Select by the full option value to exercise the panel's request lookup.
    const cancelled = list.locator('option').filter({ hasText: 'r2 · cancelled' });
    await list.selectOption(await cancelled.getAttribute('value') ?? '');
    await expect(controls.getByRole('heading', { name: 'r2 · cancelled' })).toBeVisible();
    await expect(controls.getByText('First SSE event')).toBeVisible();

    // A non-provider tab disables recording controls while preserving global history.
    await controls.bringToFront();
    await expect(controls.getByRole('status')).toHaveText('Open ChatGPT to record requests.');
    await expect(controls.getByRole('button', { name: 'Start recording' })).toBeDisabled();
    await expect(controls.getByRole('heading', { name: 'r2 · cancelled' })).toBeVisible();
    await page.bringToFront();
    await expect(controls.getByRole('status')).toHaveText('Recording · ChatGPT');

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
      capturing: true, active: [{ snapshot: { id: 'r5', phase: 'headers' } }],
    });
    await expect(list.locator('option').filter({ hasText: 'r5 · headers' })).toHaveCount(1);
    await page.reload();
    await expect.poll(() => send({ type: 'GET_SNAPSHOT', tabId })).toEqual({
      ...exported, capturing: true, active: [],
    });
    controls.once('dialog', (dialog) => void dialog.accept());
    await controls.getByRole('button', { name: 'Clear history' }).click();
    await expect(controls.getByText('No recorded requests.')).toBeVisible();
    await expect(controls.getByRole('button', { name: 'Start recording' })).toBeEnabled();
    expect(await send({ type: 'GET_SNAPSHOT', tabId })).toEqual({
      ok: true, capturing: false, active: [], history: [],
    });
  } finally {
    await context.close();
  }
});
