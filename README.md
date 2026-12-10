# FluxSift

When a ChatGPT response feels slow or stops early, the chat alone gives you little detail about where the wait happened or how the stream ended. FluxSift records when response headers arrive, when the page reads the first data, and whether the stream reaches its completion marker.

FluxSift runs in Chrome's side panel. Select a request to inspect its timing, HTTP status, stream counters, and outcome. Recordings stay in Chrome storage unless you export them.

![FluxSift side panel showing request history, a completed SSE request, and its timing breakdown](docs/side-panel.png)

The screenshot shows the extension running against a local test fixture.

[Install from source](#install-from-source) · [Record a request](#record-a-request) · [Develop and test](#develop-and-test) · [Architecture](#architecture) · [Troubleshooting](#troubleshooting)

## Install from source

You need Git, Node.js 22 with npm, and Chrome 114 or later. The Node version is pinned in [`.nvmrc`](.nvmrc). Use a Chrome profile that can load unpacked extensions. To record a real conversation, sign in at [ChatGPT](https://chatgpt.com/).

1. Clone the repository and build the extension. If you use nvm, run `nvm install` and `nvm use` in the repository before running npm.

   ```sh
   git clone https://github.com/Axle7XStriker/flux-sift.git
   cd flux-sift
   npm ci
   npm run build
   ```

   The build writes `dist/manifest.json` and the extension bundles. Setup requires no API key, environment file, or backend service.

2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the repository's `dist` directory.
4. Find **FluxSift** in Chrome's **Extensions** menu. Pin it if you want access from the toolbar.
5. Reload any ChatGPT tab that was already open so Chrome can inject the capture scripts.

See [Chrome's unpacked extension guide](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked).

## Record a request

1. Switch to a `chatgpt.com` tab and click the FluxSift extension icon to open its side panel.
2. Click **Start recording** before sending a message. Recording starts off and is enabled per tab.
3. Send a message in ChatGPT. Select a row under **Requests** to see the request details. The panel shows active requests for the selected tab and finalized history from all tabs.
4. Click **Stop recording** to discard that tab's in-flight entries and keep finalized history. Closing the panel leaves recording on.
5. Click **Export JSON** to download finalized history as `flux-sift-history.json`. Click **Clear history** and confirm to stop recording in every tab and delete all stored request history.

### Read the measurements

| Measurement | Meaning |
| --- | --- |
| Elapsed time | Time since the observed fetch began, sampled when the snapshot was emitted. |
| Headers | Time until the fetch promise resolved with response headers. |
| First read | Time until the first non-empty body read by the page. |
| First SSE event | Time until the first complete Server-Sent Events (SSE) data frame was observed. |
| HTTP status | Response status once headers arrive. |
| Bytes or decoded units | Bytes observed on a raw stream, or UTF-16 code units observed after decoding. |
| Chunks and SSE events | Non-empty reads and complete SSE data frames, respectively. One read can contain part of a frame or several frames. |

Times are measured in the page and rounded to milliseconds. They include browser and application behavior. Decoded units and events are stream measurements. FluxSift does not calculate token counts, costs, or server-side inference timing.

## Develop and test

Run commands from the repository root.

| Command | Purpose |
| --- | --- |
| `npm ci` | Install dependencies from `package-lock.json`. |
| `npm run dev` | Start the Vite and CRXJS development server. Load its generated `dist` as **[DEV] FluxSift** and leave the server running. |
| `npm run build` | Type-check the TypeScript and produce an unpacked production extension in `dist`. |
| `npm test` | Run the Vitest unit suite in [`tests/unit`](tests/unit). |
| `npm run test:browser` | Build the extension and run the Playwright suite in [`tests/browser`](tests/browser). |

After changing the manifest, worker, or injected scripts, reload the extension in `chrome://extensions`. Refresh the ChatGPT tab after changing the injected scripts. Stop the dev server before building the production extension into the same `dist` directory.

Install Playwright Chromium once before running the browser suite.

```sh
npx playwright install chromium
npm run test:browser
```

If Chromium reports missing system libraries on Linux, use `npx playwright install --with-deps chromium`. To use a local Chromium build that supports unpacked extension launch flags, set `CHROME_EXECUTABLE_PATH` to its executable. The suite loads `dist` into an isolated browser profile and intercepts ChatGPT requests with local fixtures. It needs no account or live conversation.

## Architecture

[The manifest](manifest.config.ts) declares a Manifest V3 service worker, a native Chrome side panel, and two scripts injected at `document_start` on `https://chatgpt.com/*`. [Vite and CRXJS](vite.config.ts) package those entry points into `dist`.

```mermaid
flowchart LR
    Page["ChatGPT fetch and body reads"] --> Capture["Capture · MAIN world"]
    Capture -->|"JSON snapshot event"| Bridge["Bridge · ISOLATED world"]
    Bridge -->|"Chrome runtime message"| Worker["Extension service worker"]
    Worker <-->|"Recording state and active requests"| Session["chrome.storage.session"]
    Worker <-->|"Finalized history"| Local["chrome.storage.local"]
    Worker <-->|"Commands and snapshots"| Panel["Chrome side panel"]
```

| Component | Responsibility |
| --- | --- |
| [`src/capture`](src/capture) | Wraps page-world fetch and stream methods. Associates a matching response body with its request by stream identity. Observes reads the application already makes and frames SSE data across chunk boundaries without reading ahead. |
| [`src/providers`](src/providers) | Defines provider rules for matching requests, classifying response protocols, and recognizing terminal SSE data. The ChatGPT adapter accepts same-origin `POST` fetches to `/backend-api/conversation` and `/backend-api/f/conversation`, with optional trailing slashes. |
| [`src/bridge`](src/bridge) | Parses page events as untrusted input and forwards allowlisted snapshots through Chrome runtime messaging. Retries a final snapshot once if a transient failure prevents acknowledgement. |
| [`src/shared`](src/shared) | Defines the snapshot schema, metric fields, event names, and worker messages used across browser contexts. |
| [`src/background`](src/background) | Validates snapshots again, checks Chrome's sender identity, admits requests for opted-in tabs, and serializes recording and storage operations. |
| [`src/panel`](src/panel) | Queries the active tab and worker state, refreshes on tab or storage changes, renders request details, and downloads JSON exports. |

### Design decisions

| Decision | Consequence |
| --- | --- |
| Observe the reads ChatGPT already makes. | FluxSift can measure when the page receives data without consuming a second stream. Measurements depend on the page's fetch and body APIs. |
| Split capture and extension access across browser worlds. | The page-world script can observe native calls. The isolated bridge and worker validate the metadata that enters extension storage. |
| Use a provider adapter for route and completion rules. | The capture path can use ChatGPT's completion signal. Provider changes to routes or framing can reduce coverage. |
| Store request metadata locally after per-tab opt-in. | The panel can show recent history without a backend. The history has a fixed bound and content is excluded from exports. |

### Request lifecycle and storage

1. The capture hook emits a cumulative snapshot when a matching fetch starts. Each request has a document-local ID and an increasing snapshot sequence number.
2. The worker admits a start only while recording is enabled for the sender's tab. It identifies each request by tab, document, recording generation, and request ID. Later snapshots must match an admitted request and have a newer sequence number.
3. Pending, headers, streaming, and partial snapshots remain in `chrome.storage.session`. Navigation drops active entries from the previous document. Closing a tab removes its recording state. Closing the browser resets session state, while worker restarts preserve it.
4. The worker writes a final snapshot to `chrome.storage.local` before removing the active entry. It deduplicates repeated final snapshots and retains the latest 200 finalized records across all tabs.

A `text/event-stream` response can be observed through supported reader, iterator, and `TextDecoderStream` paths. The ChatGPT adapter uses the exact SSE data value `[DONE]` to confirm completion. EOF without that marker is `unconfirmed-eof`. A cancellation or abort after the marker can still count as complete. HTTP errors, fetch failures, read failures, and unsupported consumption have distinct outcomes.

### Permissions and privacy

- The `https://chatgpt.com/*` host permission scopes injection and lets the panel identify supported tabs.
- `sidePanel` opens the extension UI. `storage` holds recording state and history. `webNavigation` tracks document changes so the worker can discard stale active entries.
- The bridge and worker retain an allowlist of route labels, request identifiers, lifecycle fields, and numeric metrics. Request URLs, prompts, response text, headers, and credentials are excluded from storage and export. The capture script handles response chunks transiently to count SSE frames and detect the terminal marker.
- FluxSift sends no telemetry. Exported JSON contains finalized records and their tab, document, and recording identifiers.

### Capture limitations

Capture covers matching top-level page fetches. Other providers, requests initiated inside web workers, and other transports are outside its scope. Non-SSE responses can yield status and timing, while stream metrics depend on how the page consumes the body. Operations such as cloning, teeing, piping through an unsupported transform, and whole-body helpers can end observation early.

FluxSift returns the original fetch and stream promises. It attaches rejection handlers to observe failures, so a rejection that page code leaves unhandled may be absent from the browser's `unhandledrejection` event. Page code that awaits the promise still receives the original rejection.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Chrome cannot load the extension | Run `npm run build` and select the directory containing `dist/manifest.json`. Inspect **Errors** on the FluxSift card in `chrome://extensions`. |
| **Start recording** is disabled | Focus a `https://chatgpt.com/` tab in the same Chrome window as the panel. Check the panel's status for errors. |
| No request appears after recording starts | Reload the extension and the ChatGPT tab, enable recording if needed, and send a fresh message. Check the page's Network panel for a supported conversation `POST`. |
| A request has missing counters or ends early | Check the protocol, consumption mode, phase, and reason in the request details. Counters depend on the stream APIs used by the page. |
| The browser suite cannot launch Chromium | Install Playwright's Chromium and any required system dependencies. If using `CHROME_EXECUTABLE_PATH`, check that the executable supports loading unpacked extensions through launch flags. |

For worker errors, open the **service worker** inspector on the extension card. Use the ChatGPT tab's DevTools for capture and bridge errors, and inspect the side panel for UI errors.

## License

[MIT](LICENSE)
