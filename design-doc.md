# FluxSift — Engineering implementation plan

*DevTools for AI conversations.*

## 1. What are we actually building?

When someone sends a prompt to ChatGPT, they see a loading indicator followed by a response appearing on their screen. They have little visibility into the underlying request. As an engineer, you might want to know:

- How long did the server take to respond?
- When did the response start streaming?
- How much data was received, and how did the stream progress?
- Did the request complete normally or get interrupted?
- How does this interaction compare to previous ones?

Chrome DevTools can help investigate these questions, but doing so repeatedly is cumbersome. FluxSift makes this information readily accessible through a browser extension. We observe communication between the browser and AI service, **not the internal execution of the LLM**.

## 2. What should the finished product look like?

Open ChatGPT, enable recording from the Chrome side panel, and send a prompt. The request appears in FluxSift with its status, timing, data volume and event count. Select it to inspect its timeline, browse previous requests, or export metadata as JSON.

Illustrative side panel, using measurements from the v0.0.3 live test:

```text
FluxSift                         Recording
ChatGPT · Current tab
------------------------------------------
Request #003                     Complete
First SSE event   1.73 s
Total duration    4.65 s
Data received     10.4 KiB
SSE events        20

Timeline
0s -------- 1.71s ---------------- 4.65s
   Waiting        Streaming

Recent requests
#003  Complete   4.65s
#002  Complete   3.41s
#001  Complete   3.91s

Export JSON                 Clear history
```

This is a conceptual UI, not an implemented design. There is no backend, authentication, cloud infrastructure or AI model required.

## 3. Understanding the architecture

There are four distinct execution environments to work with.

```mermaid
flowchart TD
    subgraph Tab[ChatGPT browser tab]
        A[ChatGPT application] -->|fetch and stream reads| B[Capture engine - MAIN world]
        B -->|Metadata events| C[Content script bridge - ISOLATED world]
    end
    C -->|Chrome runtime messaging| D[Background service worker]
    D <--> E[Session storage - active requests]
    D <--> F[Local storage - history]
    D <--> G[Chrome side panel]
```

### Component 1: Capture engine

This is the component we have already prototyped. ChatGPT uses the browser's `fetch()` API. Since we cannot modify its source, we wrap the browser function with our own implementation.

```javascript
const originalFetch = window.fetch;
window.fetch = function (...args) {
    // Observe the request if it belongs to ChatGPT.
    // Invoke the original fetch.
    // Observe the response without consuming it.
    // Return the original promise.
};
```

This is conceptual pseudocode. Fetch interception only provides information until headers arrive. The body continues arriving as a stream, so we also instrument the reader ChatGPT uses to consume it.

The key constraint is to observe the stream without changing its behavior. Do not consume it ourselves, create another reader, clone the response or interfere with cancellation. Reuse the validated v0.0.3 implementation rather than starting from scratch.

### Component 2: Content script bridge

Chrome distinguishes the website's JavaScript environment from the isolated environment of an extension content script.

| Capability | MAIN world | ISOLATED world |
|---|---|---|
| Access ChatGPT's fetch function | Yes | No |
| Share ChatGPT's JS environment | Yes | No |
| Extension runtime messaging | No | Yes |

The capture engine needs MAIN world access but cannot directly use extension runtime messaging. The bridge listens for metadata events, validates them and forwards them to the worker. Think of it as a small IPC boundary: the page is untrusted, so never blindly forward what it sends.

### Component 3: Background service worker

Imagine events arriving in this order: A starts, B starts, A receives headers, B receives headers, B completes, A streams, A completes. The worker turns these interleaved events into independent records.

Its responsibilities are correlation, lifecycle management, recording controls, persistence and recovery. Manifest V3 workers can be suspended and restarted, so memory alone is insufficient.

| Storage | Purpose |
|---|---|
| `chrome.storage.session` | Active requests and recording state |
| `chrome.storage.local` | Completed request history |

Retain at most 200 historical requests. No external database is necessary.

### Component 4: Side panel

The side panel is a client of the background worker. It should not know how fetch instrumentation works, how SSE frames are parsed, or how ChatGPT terminates streams. It requests application state and renders it. This separation allows us to redesign the UI without changing capture logic.

## 4. Understanding the data flow

The user sends a prompt. ChatGPT initiates a POST to `/backend-api/f/conversation`. An illustrative lifecycle:

| Time | Event | What we do |
|---|---|---|
| 0 ms | Request initiated | Allocate ID and record start time |
| 800 ms | Headers received | Record HTTP 200 and identify SSE |
| 950 ms | First body read | Record first application-consumed chunk |
| 980 ms | First complete SSE event | Recognize a complete data-bearing frame |
| 1–4 s | Streaming | Update bytes, chunks and event counts |
| 4.2 s | Terminal marker | Recognize provider completion marker |
| 4.3 s | Connection terminated | Finalize metrics and persist record |

The capture engine emits cumulative metadata snapshots. For example:

```json
{
  "requestId": "r1",
  "seq": 5,
  "phase": "streaming",
  "elapsedMs": 2400,
  "headersMs": 800,
  "firstReadMs": 950,
  "firstEventMs": 980,
  "bodyBytes": 8200,
  "chunks": 12,
  "sseEvents": 18
}
```

This is an abbreviated example, not the full production schema. The worker finds the corresponding request and updates its state. Cumulative snapshots are more resilient to duplicate or missed intermediate messages than incremental counters. Sequence numbers help reject stale updates.

## 5. The interesting engineering problems

### A. Parsing a continuous stream

A network chunk and an SSE event are not the same thing. One chunk can contain multiple events; one event can span multiple chunks. The parser maintains framing state across reads without retaining conversation content. Handle fragmented frames, different line endings, incomplete frames and terminal markers. Isolate the working prototype parser into a reusable, independently testable module.

### B. Modeling the request lifecycle

Day 1 revealed that ChatGPT can abort a stream after sending a valid completion marker. Without recognizing that marker, every successful request was classified as aborted.

```mermaid
flowchart TD
    P[Pending] --> H[Headers] --> S[Streaming]
    S --> M{Terminal marker observed?}
    M -->|Yes, then abort/cancel/EOF| C[Complete]
    M -->|No, then abort/cancel/EOF| I[Interrupted or unconfirmed EOF]
```

Fetch errors, HTTP errors and read errors have separate terminal states. Maintain two distinct concepts: `phase` (our interpretation of the lifecycle) and `endReason` (how the transport terminated). `phase: complete` and `endReason: abort` is valid. A read error remains an error even if a marker was observed. Protocol completion does not guarantee answer correctness.

### C. Supporting multiple providers eventually

Keep ChatGPT-specific knowledge in an adapter rather than scattering it through the engine.

```typescript
interface ProviderAdapter {
    matchesRequest(input: RequestInfo | URL, init?: RequestInit): boolean;
    classifyContentType(contentType: string | null): "sse" | "other";
    isTerminalFrame(frame: FramingSummary): boolean;
}
```

The engine knows how to observe requests and streams. The adapter knows which requests matter and how to interpret provider-specific markers. Eventually Claude and Gemini adapters can implement the same interface. For now, implement only ChatGPT; do not solve hypothetical provider requirements.

### D. Handling concurrent requests

Multiple requests can be active across tabs. Correlate using `tabId + documentId + recordingGeneration + requestId`. If a user clears history during streaming, invalidate the recording generation so late events cannot recreate deleted records.

### E. Privacy and non-interference

FluxSift is an observer, not a participant. Inspect framing and numerical metadata without retaining prompts, response text, credentials or conversation URLs. If instrumentation fails, ChatGPT should continue working normally. Fail-open behavior matters more than collecting every metric.

## 6. Repository structure

Organize around component responsibilities rather than generic utilities or services.

```text
fluxsift/
├── src/
│   ├── capture/
│   │   ├── index.ts
│   │   ├── fetch-hook.ts
│   │   └── sse-framer.ts
│   ├── providers/
│   │   ├── types.ts
│   │   └── chatgpt.ts
│   ├── shared/
│   │   ├── schema.ts
│   │   ├── metrics.ts
│   │   └── messages.ts
│   ├── bridge/
│   │   └── index.ts
│   ├── background/
│   │   ├── index.ts
│   │   ├── reducer.ts
│   │   └── store.ts
│   └── panel/
│       ├── index.html
│       ├── index.ts
│       └── styles.css
├── public/
│   ├── manifest.json
│   └── icons/
├── tests/
│   ├── unit/
│   ├── fixtures/
│   ├── browser/
│   └── benchmarks/
├── reference/
├── docs/
├── package.json
└── README.md
```

Technology choices: TypeScript, Manifest V3, Vite, vanilla HTML/CSS, Vitest and Playwright. Avoid React, a backend or a database. The complexity worth demonstrating is instrumentation and runtime behavior, not supporting infrastructure.

## 7. Implementation roadmap

Six days and approximately 12 hours remain. Day 1 validated feasibility: 20/20 live captures across both prototype versions, 10/10 completion classifications in v0.0.3, and 34/34 synthetic checks. Introduce one architectural boundary at a time.

### Day 2 — Build the capture engine

**Goal:** Given a supported request, produce accurate lifecycle and performance metadata. Ignore the worker, storage and panel today.

| Time | Work |
|---|---|
| 20 min | Set up project and define event types |
| 30 min | Extract fetch hooks and ChatGPT adapter from v0.0.3 |
| 35 min | Extract SSE parser and lifecycle logic |
| 25 min | Port and run existing regression tests |
| 10 min | Build and smoke test |

The intended interface is conceptually:

```typescript
initializeCapture({
    provider: chatGPTAdapter,
    onEvent: event => console.log(event)
});
```

The exact implementation is yours to decide. **Done when:** the engine produces correct metadata for reference fixtures and preserves all 34 checks or equivalents.

### Day 3 — Make the extension runtime work

**Goal:** Get metadata from the webpage into persistent, queryable extension state. Connect capture → bridge → worker → storage.

| Time | Work |
|---|---|
| 25 min | Bridge and message validation |
| 30 min | Request correlation and recording controls |
| 45 min | Storage, retention, clear and restart recovery |
| 20 min | Duplicate, concurrent and late-event tests |

The worker exposes a small internal API:

| Message | Purpose |
|---|---|
| `CAPTURE_EVENT` | Ingest request snapshot |
| `SET_RECORDING` | Enable or disable recording |
| `GET_SNAPSHOT` | Retrieve application state |
| `CLEAR_HISTORY` | Stop recording and remove captured data |
| `EXPORT_HISTORY` | Retrieve sanitized export data |

**Done when:** you can inspect stored requests through the extension developer console, restart the worker without losing history, and clear data without late events repopulating it.

### Day 4 — Make it usable

**Goal:** Complete the end-to-end user journey. With the underlying system working, the UI becomes relatively straightforward.

| Time | Work |
|---|---|
| 25 min | Side panel and recording controls |
| 40 min | Request list, details and timeline |
| 25 min | History, export and clear controls |
| 30 min | Live ChatGPT validation |

**Done when:** someone can install FluxSift, start recording, send a prompt, inspect metrics and export results without a developer console. Repeat the ten-request live test against production. Also intentionally stop a long response before its terminal marker arrives.

**Feature freeze:** reliability takes precedence over new features after today.

### Day 5 — Try to break the system

**Goal:** Establish correctness, reliability and performance beyond ideal conditions.

| Time | Work |
|---|---|
| 35 min | Restart, concurrency and invalid-message tests |
| 35 min | Stream integrity and parser regression tests |
| 30 min | Instrumentation overhead benchmark |
| 20 min | Critical fixes; comparison feature only if time permits |

Test duplicate events, interrupted streams, fragmented SSE, tab closures, worker restarts and concurrent requests. Measure identical synthetic workloads with instrumentation enabled and disabled. Reproducible correctness and overhead evidence is more compelling for a portfolio than a polished UI alone.

### Day 6 — Prepare for release

**Goal:** Make the extension installable and understandable by someone other than you.

| Time | Work |
|---|---|
| 25 min | GitHub Actions build and test pipeline |
| 25 min | README and architecture documentation |
| 25 min | Privacy and permissions review |
| 25 min | Icons, versioning, license and ZIP packaging |
| 20 min | Clean installation test and release notes |

The README should explain the problem, show the product, provide installation instructions and summarize decisions and limitations. Chrome Web Store submission is optional; an installable GitHub release is sufficient for this challenge.

### Day 7 — Put it in people's hands

**Goal:** Determine whether the product provides value outside our development environment.

| Time | Work |
|---|---|
| 25 min | Share with 3–5 developers |
| 35 min | Observe usability and address biggest issue |
| 30 min | Record demo and publish benchmarks |
| 30 min | Final release and portfolio material |

Rather than asking whether people like it, find out whether they discovered something about their AI interactions they would not otherwise have noticed. That is a better indicator of usefulness.

## 8. Definition of done

These are production acceptance targets, not results already achieved.

### Functionality

- [ ] Capture and correctly classify at least 9 of 10 live ChatGPT text requests.
- [ ] Distinguish normal completion from intentional interruption.
- [ ] Display request history and performance metrics.
- [ ] Support recording controls, export and deletion.

### Engineering quality

- [ ] Preserve all 34 reference regression checks or equivalents.
- [ ] Handle 60 concurrent synthetic streams without correlation errors.
- [ ] Preserve response integrity across test fixtures.
- [ ] Target no more than 5% median overhead on a controlled paced-stream benchmark.
- [ ] Recover history across service worker restarts.
- [ ] Bound storage to 200 historical records.

### Privacy

- [ ] No raw conversation content or credentials stored or forwarded.
- [ ] Recording disabled until explicitly enabled.
- [ ] No extension-initiated external network requests.

### Distribution

- [ ] Install and reach first inspection within 3 minutes.
- [ ] Publish a tested GitHub release.
- [ ] Document architecture, benchmarks and limitations.
- [ ] Attempt 3–5 external developer trials.

## 9. What we are deliberately not building

| Deferred feature | Reason |
|---|---|
| Token counting | SSE events are not tokens |
| Model inference latency | Not directly observable from browser |
| Claude and Gemini support | Validate one provider properly first |
| Tool-call tracing | Requires additional protocol understanding |
| Cloud analytics | Unnecessary for local-first tool |
| Advanced dashboards | Do not improve core capture reliability |
| User accounts | No meaningful requirement |

Request comparison and historical aggregates are optional enhancements if the core finishes ahead of schedule.

## 10. Where to start coding

For the first coding session, ignore most of this document. Open the v0.0.3 prototype and trace a single request. Understand how the fetch hook identifies it, how the stream reader is instrumented, how the parser recognizes an SSE frame, and how completion is determined. Then extract those responsibilities into separate modules, preserving behavior and tests.

Keep this progression in your head:

**Observe a request → Understand its lifecycle → Transport its metadata → Maintain its state → Present useful information.**

That is FluxSift in its entirety.

The architecture preserves the earlier plan: one provider, TypeScript, local persistence and a native side panel. Exhaustive event schemas and edge-case specifications are intentionally left out of this narrative so you can focus on understanding the system first. Remaining risks are production compatibility, live cancellation classification, application non-interference, instrumentation overhead and developer usefulness. The roadmap addresses each without expanding the original time budget.
