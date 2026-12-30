# FluxSift

Private, per-reply diagnostics for ChatGPT. See where each reply spent its time and whether it finished.

**[Install FluxSift from the Chrome Web Store](https://chromewebstore.google.com/detail/fluxsift/nohaadbpaebfdacgeldbhdnenlajefcg)**

[![Install FluxSift from the Chrome Web Store](https://img.shields.io/badge/Chrome%20Web%20Store-Install%20FluxSift-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/fluxsift/nohaadbpaebfdacgeldbhdnenlajefcg)

![Demo: install FluxSift from the Chrome Web Store, ask ChatGPT a question, then open the popup while the reply is streaming and after it finishes](docs/fluxsift-journey.gif)

When a ChatGPT response feels slow or stops early, the chat alone gives you little detail about where the wait happened or how the stream ended. FluxSift records when response headers arrive, when the page reads the first data, and whether the stream reaches its completion marker.

## Getting started

1. [Install FluxSift](https://chromewebstore.google.com/detail/fluxsift/nohaadbpaebfdacgeldbhdnenlajefcg) from the Chrome Web Store. If the toolbar icon is hidden, open Chrome's **Extensions** menu and pin FluxSift.
2. Sign in to [chatgpt.com](https://chatgpt.com). Version 1.0.0 records signed-in ChatGPT conversations, which send replies through `/backend-api/conversation` or `/backend-api/f/conversation`. Logged-out chats use a different request path, so FluxSift does not record them. If you have no earlier history, the popup shows **No recorded requests**.
3. If a ChatGPT tab was already open when you installed FluxSift, reload that tab so Chrome can inject the capture scripts.
4. Send a message.
5. Click the FluxSift toolbar icon. The popup lists in-progress requests for the current tab and completed requests from all tabs. Select a row to see the timing breakdown and whether the reply finished.

## Privacy

FluxSift automatically saves how long a ChatGPT reply took, related counts and status, and whether the stream finished, even while the popup is closed. It does not save what you typed or what ChatGPT wrote back. Saved records stay in the extension on your device. FluxSift does not send that data to the developers or third parties.

Saved records include request, tab, and document identifiers, route labels, timings, counts, and status. They contain no prompts, response text, or full URLs.

Read the full [privacy policy](https://axle7xstriker.github.io/flux-sift/).

## View request metrics

FluxSift automatically saves how long a ChatGPT reply took in milliseconds and whether it finished, even while the popup is closed. It does not save what you typed or what ChatGPT wrote back. FluxSift never sends that text outside the page.

1. Send a message in a signed-in `chatgpt.com` tab.
2. Click the FluxSift toolbar icon and select a row under **Requests**. The popup shows in-progress requests for the active tab and completed requests from all tabs.
3. Click **Export JSON** to download completed requests as `flux-sift-history.json`. Click **Clear history** and confirm to delete completed requests. In-progress requests can still finish and appear in history.

![FluxSift toolbar popup showing request history, a completed SSE request, and its timing breakdown](docs/side-panel.png)

The screenshot shows the extension running against a local test fixture.

### Read the measurements

| Measurement | Meaning |
| --- | --- |
| Elapsed time | Time since the observed fetch began, sampled when the snapshot was emitted. |
| Headers | Time until the fetch promise resolved with response headers. |
| First read | Time until the first non-empty body read by the page. |
| First SSE event | Time until the first complete Server-Sent Events (SSE) data frame was observed. |
| First visible text | Time until the page reads a complete SSE frame with recognizable assistant reply text. An em dash means no such frame was observed. |
| HTTP status | Response status once headers arrive. |
| Bytes or decoded units | Bytes observed on a raw stream, or UTF-16 code units observed after decoding. |
| Chunks and SSE events | Non-empty reads and complete SSE data frames, respectively. One read can contain part of a frame or several frames. |

Times are measured in the page and rounded to milliseconds. They include browser and application behavior. The timeline marks the first visible text at the corresponding stream read. Exact server-side first-token timing requires provider telemetry. Decoded units and events are stream measurements. FluxSift does not calculate token counts, costs, or server-side inference timing.

## For developers and contributors

[Install from source](#install-from-source) · [Develop and test](#develop-and-test) · [Architecture](#architecture) · [Troubleshooting](#troubleshooting) · [Privacy policy source](public/privacy.html)

### Install from source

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

### Develop and test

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

### Architecture

[The manifest](manifest.config.ts) declares a Manifest V3 service worker, a Chrome toolbar popup, and two scripts injected at `document_start` on `https://chatgpt.com/*`. [Vite and CRXJS](vite.config.ts) package those entry points into `dist`.

```mermaid
flowchart LR
    Page["ChatGPT fetch and body reads"] --> Capture["Capture · MAIN world"]
    Capture -->|"JSON snapshot event"| Bridge["Bridge · ISOLATED world"]
    Bridge -->|"Chrome runtime message"| Worker["Extension service worker"]
    Worker <-->|"Active requests"| Session["chrome.storage.session"]
    Worker <-->|"Finalized history"| Local["chrome.storage.local"]
    Worker <-->|"Commands and snapshots"| Panel["Chrome toolbar popup"]
```

| Component | Responsibility |
| --- | --- |
| [`src/capture`](src/capture) | Wraps page-world fetch and stream methods. Associates a matching response body with its request by stream identity. Observes reads the application already makes and frames SSE data across chunk boundaries without reading ahead. |
| [`src/providers`](src/providers) | Defines provider rules for matching requests, classifying response protocols, and recognizing terminal SSE data. The ChatGPT adapter accepts same-origin `POST` fetches to `/backend-api/conversation` and `/backend-api/f/conversation`, with optional trailing slashes. |
| [`src/bridge`](src/bridge) | Validates page snapshots before forwarding them through Chrome runtime messaging. |
| [`src/shared`](src/shared) | Defines the snapshot schema, metric fields, event names, and worker messages used across browser contexts. |
| [`src/background`](src/background) | Validates snapshots again, checks Chrome's sender identity, accepts metrics from the current ChatGPT document, and serializes storage operations. |
| [`src/panel`](src/panel) | Queries the active tab and worker state, refreshes on tab or storage changes, renders request details, and downloads JSON exports. |

### Troubleshooting

| Symptom | Check |
| --- | --- |
| Chrome cannot load the extension | Run `npm run build` and select the directory containing `dist/manifest.json`. Inspect **Errors** on the FluxSift card in `chrome://extensions`. |
| No request appears after sending a message | Confirm you are signed in to ChatGPT, reload the extension, open a new ChatGPT tab, and send a fresh message. Check the page's Network panel for a supported conversation `POST` to `/backend-api/conversation` or `/backend-api/f/conversation`. Logged-out chats use a different path and are not recorded in version 1.0.0. |
| A request has missing counters or ends early | Check the protocol, consumption mode, phase, and reason in the request details. Counters depend on the stream APIs used by the page. |
| The browser suite cannot launch Chromium | Install Playwright's Chromium and any required system dependencies. If using `CHROME_EXECUTABLE_PATH`, check that the executable supports loading unpacked extensions through launch flags. |

For worker errors, open the **service worker** inspector on the extension card. Use the ChatGPT tab's DevTools for capture and bridge errors, and inspect the toolbar popup for UI errors.
