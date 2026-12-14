# FluxSift

When a ChatGPT response feels slow or stops early, the chat alone gives you little detail about where the wait happened or how the stream ended. FluxSift records when response headers arrive, when the page reads the first data, and whether the stream reaches its completion marker.

FluxSift is a lightweight, privacy-first browser extension that provides visibility into observable AI interactions, including request lifecycles, streaming performance, resource estimates, errors and provider-specific activity where accessible.
Observe request lifecycles, streaming events, performance, visible tool activity and conversation growth.
- Engineering: browser instrumentation, event correlation, protocol parsing, provider adapters.
- Audience: AI enthusiasts, developers and power users.
- Competition: Promptrics and WhileAI cover portions of performance tracking.

![FluxSift side panel showing request history, a completed SSE request, and its timing breakdown](docs/side-panel.png)

The screenshot shows the extension running against a local test fixture.

[Install from source](#install-from-source) · [Record a request](#record-a-request) · [Develop and test](#develop-and-test) · [Architecture](#architecture) · [Troubleshooting](#troubleshooting) · [Privacy policy](public/privacy.html)

## Install from source

You need Git, Node.js 22 with npm, and Chrome 114 or later. Use a Chrome profile that can load unpacked extensions.

1. Clone the repository and build the extension.

   ```sh
   git clone https://github.com/Axle7XStriker/flux-sift.git
   cd flux-sift
   npm ci
   npm run build
   ```

2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the repository's `dist` directory.
4. Find **FluxSift** in Chrome's **Extensions** menu.
5. Reload any ChatGPT tab that was already open so Chrome can inject the capture scripts.

See [Chrome's unpacked extension guide](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked).

## Record a request

1. Switch to a `chatgpt.com` tab and click the FluxSift extension icon to open its toolbar popup.
2. Read the disclosure and click **Start recording** before sending a message. FluxSift inspects supported requests and response chunks only while recording is enabled for that tab.
3. Send a message in ChatGPT. Recording continues while the popup is closed. Reopen the popup from the toolbar and select a row under **Requests** to see its details. The popup shows active requests for the selected tab and finalized history from all tabs.
4. Click **Stop recording** to stop inspecting responses and discard that tab's in-flight entries. Finalized history stays on your device.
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

[The manifest](manifest.config.ts) declares a Manifest V3 service worker, a Chrome toolbar popup, and two scripts injected at `document_start` on `https://chatgpt.com/*`. [Vite and CRXJS](vite.config.ts) package those entry points into `dist`.

```mermaid
flowchart LR
    Page["ChatGPT fetch and body reads"] --> Capture["Capture · MAIN world"]
    Capture -->|"JSON snapshot event"| Bridge["Bridge · ISOLATED world"]
    Bridge -->|"Chrome runtime message"| Worker["Extension service worker"]
    Worker <-->|"Recording state and active requests"| Session["chrome.storage.session"]
    Worker <-->|"Finalized history"| Local["chrome.storage.local"]
    Worker <-->|"Commands and snapshots"| Panel["Chrome toolbar popup"]
```

| Component | Responsibility |
| --- | --- |
| [`src/capture`](src/capture) | Wraps page-world fetch and stream methods. Associates a matching response body with its request by stream identity. Observes reads the application already makes and frames SSE data across chunk boundaries without reading ahead. |
| [`src/providers`](src/providers) | Defines provider rules for matching requests, classifying response protocols, and recognizing terminal SSE data. The ChatGPT adapter accepts same-origin `POST` fetches to `/backend-api/conversation` and `/backend-api/f/conversation`, with optional trailing slashes. |
| [`src/bridge`](src/bridge) | Receives the tab's recording state from the worker and makes it available to the capture hook. Validates page snapshots before forwarding them through Chrome runtime messaging. |
| [`src/shared`](src/shared) | Defines the snapshot schema, metric fields, event names, and worker messages used across browser contexts. |
| [`src/background`](src/background) | Validates snapshots again, checks Chrome's sender identity, admits requests for opted-in tabs, and serializes recording and storage operations. |
| [`src/panel`](src/panel) | Queries the active tab and worker state, refreshes on tab or storage changes, renders request details, and downloads JSON exports. |

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Chrome cannot load the extension | Run `npm run build` and select the directory containing `dist/manifest.json`. Inspect **Errors** on the FluxSift card in `chrome://extensions`. |
| **Start recording** is disabled | Focus a `https://chatgpt.com/` tab in the same Chrome window as the panel. Check the panel's status for errors. |
| No request appears after recording starts | Reload the extension and the ChatGPT tab, enable recording if needed, and send a fresh message. Check the page's Network panel for a supported conversation `POST`. |
| A request has missing counters or ends early | Check the protocol, consumption mode, phase, and reason in the request details. Counters depend on the stream APIs used by the page. |
| The browser suite cannot launch Chromium | Install Playwright's Chromium and any required system dependencies. If using `CHROME_EXECUTABLE_PATH`, check that the executable supports loading unpacked extensions through launch flags. |

For worker errors, open the **service worker** inspector on the extension card. Use the ChatGPT tab's DevTools for capture and bridge errors, and inspect the toolbar popup for UI errors.
