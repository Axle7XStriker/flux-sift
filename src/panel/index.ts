/// <reference types="vite/client" />

import { CAPTURE_EVENT, PING_EVENT, READY_EVENT } from '../shared/messages';
import { isRecord, parseCaptureSnapshot, type CaptureSnapshot } from '../shared/schema';
// Static markup and styles are bundled into the shadow-root content script.
import panelMarkup from './index.html?raw';
import panelStyles from './styles.css?inline';

type Metric = CaptureSnapshot['metrics']['elapsedMs'];
type HookStatus = 'waiting' | 'active' | 'replaced';

// Latest validated snapshot for each request, in arrival order.
const rows = new Map<CaptureSnapshot['id'], CaptureSnapshot>();
// Maximum number of requests kept in the local history.
const max = 50;
// Mounted elements that change when a snapshot arrives.
let panel: { hookLabel: HTMLElement; list: HTMLElement } | undefined;
// Coalesces updates within the same animation frame.
let queued = false;
// Last reported state of the installed fetch wrapper.
let hook: HookStatus = 'waiting';

// Decode serialized page events and ignore malformed messages.
function decodeEvent(event: Event): unknown {
  if (!(event instanceof CustomEvent) || typeof event.detail !== 'string') return undefined;

  try {
    return JSON.parse(event.detail);
  } catch {
    return undefined;
  }
}

// Update hook status after the page replies to a readiness check.
window.addEventListener(READY_EVENT, (event) => {
  // Decoded event payload still requires validation.
  const value = decodeEvent(event);
  if (
    isRecord(value) &&
    value.version === '1.0.0' &&
    (value.hook === 'active' || value.hook === 'replaced')
  ) {
    hook = value.hook;
    schedule();
  }
});

// Keep each request’s latest snapshot, even before the overlay has mounted.
window.addEventListener(CAPTURE_EVENT, (event) => {
  // Store only the metadata accepted by the bridge and background worker.
  const snapshot = parseCaptureSnapshot(decodeEvent(event));
  if (!snapshot) return;

  rows.set(snapshot.id, snapshot);
  if (rows.size > max) {
    // Remove the earliest request when history exceeds its limit.
    const oldest = rows.keys().next();
    if (!oldest.done) rows.delete(oldest.value);
  }
  schedule();
});

// Render at most once per animation frame.
function schedule() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    render();
  });
}

// Mount the overlay after the document body becomes available.
function init() {
  if (panel || !document.body) return;
  // Page element that anchors the overlay.
  const host = document.createElement('div');
  host.id = 'flux-sift-panel';
  // Isolate panel markup and styles from the host page.
  const root = host.attachShadow({ mode: 'open' });
  // Keep panel styles inside its shadow root.
  const style = document.createElement('style');
  style.textContent = panelStyles;
  root.innerHTML = panelMarkup;
  root.prepend(style);
  // Control for querying the installed fetch wrapper.
  const check = root.getElementById('check');
  // Control for downloading the current local report.
  const exportButton = root.getElementById('export');
  // Control for discarding the visible request history.
  const clear = root.getElementById('clear');
  // Text element for hook readiness.
  const hookLabel = root.getElementById('hook');
  // Container for the request history.
  const list = root.getElementById('list');
  if (!check || !exportButton || !clear || !hookLabel || !list) return;
  panel = { hookLabel, list };
  document.body.append(host);
  // Request an updated hook status on demand.
  check.onclick = () => {
    hook = 'waiting';
    render();
    window.dispatchEvent(new Event(PING_EVENT));
  };
  // Create the export when the user clicks so it includes the latest snapshots.
  exportButton.onclick = () => {
    // Serialize only projected request metadata in the export.
    const blob = new Blob(
      [JSON.stringify({ version: '1.0.0', hook, requests: [...rows.values()] }, null, 2)],
      { type: 'application/json' },
    );
    // Temporary download URL released after the click.
    const url = URL.createObjectURL(blob);
    // Download link for the generated report.
    const a = document.createElement('a');
    a.href = url;
    a.download = 'flux-sift-report.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  window.dispatchEvent(new Event(PING_EVENT));
  // Clear this tab’s history without interrupting ongoing capture.
  clear.onclick = () => {
    rows.clear();
    render();
  };
  render();
}

// Refresh the hook status and newest-first request cards.
function render() {
  if (!panel) return;
  // Use the mounted status and history elements.
  const { hookLabel, list } = panel;
  hookLabel.textContent = `Capture hook: ${hook}${hook === 'replaced' ? ' (wrapper changed; captured requests may still be valid)' : ''}`;
  list.replaceChildren();
  if (!rows.size) {
    // Placeholder displayed while the history is empty.
    const d = document.createElement('div');
    d.id = 'empty';
    d.textContent = 'Waiting for a supported conversation request…';
    list.append(d);
    return;
  }
  // Show the newest request cards first so recent activity is easy to find.
  for (const v of [...rows.values()].reverse()) {
    // Measurements for this request card.
    const { metrics } = v;
    // Card containing this request’s snapshot.
    const a = document.createElement('article');
    a.dataset.request = v.id;
    // Summary of request identity, phase, status, and protocol.
    const title = document.createElement('h3');
    title.textContent = `${v.id} · ${v.phase} · ${metrics.status ?? '—'} · ${v.protocol}`;
    a.append(title);
    // Provider route, body consumption mode, and optional reason.
    const path = document.createElement('small');
    path.textContent = `${v.route} · ${v.mode}${v.reason ? ' · ' + v.reason : ''}`;
    a.append(path);
    // Layout for individual measurements.
    const grid = document.createElement('div');
    grid.className = 'grid';
    // Labels and values shown in the measurement grid.
    const readings: [string, string][] = [
      ['Response headers', ms(metrics.headersMs)],
      ['First body read', ms(metrics.firstReadMs)],
      ['First SSE event', ms(metrics.firstEventMs)],
      ['Observed duration', ms(metrics.elapsedMs)],
      [
        metrics.bodyBytes === null ? 'Decoded UTF-16 units' : 'Body bytes',
        String(metrics.bodyBytes === null ? (metrics.decodedUnits ?? '—') : metrics.bodyBytes),
      ],
      ['Read chunks / SSE events', `${metrics.chunks} / ${metrics.sseEvents}`],
    ];
    // Show the same label and value layout for every metric.
    for (const [label, value] of readings) {
      // Group a measurement with its label.
      const cell = document.createElement('div');
      // Display name of the measurement.
      const caption = document.createElement('small');
      // Formatted value of the measurement.
      const reading = document.createElement('span');
      caption.textContent = label;
      reading.className = 'value';
      reading.textContent = value;
      cell.append(caption, reading);
      grid.append(cell);
    }
    a.append(grid);
    // Timeline of the observed request duration.
    const bar = document.createElement('div');
    bar.className = 'bar';
    // Time of the last available timeline boundary.
    let last = 0;
    // Timeline boundaries and their colors.
    const segments: [Metric, string][] = [
      [metrics.headersMs, '#8294b0'],
      [metrics.firstReadMs, '#efb45f'],
      [metrics.elapsedMs, '#58b9ad'],
    ];
    // Build the timeline from the measurements available for this request.
    for (const [t, c] of segments) {
      if (t === null) continue;
      // Colored interval between consecutive boundaries.
      const i = document.createElement('i');
      i.style.width = `${(Math.max(0, t - last) / Math.max(metrics.elapsedMs ?? 0, 1)) * 100}%`;
      i.style.background = c;
      last = t;
      bar.append(i);
    }
    a.append(bar);
    list.append(a);
  }
}

// Keep missing timings distinct from measured zeroes in every card.
const ms = (v: Metric) => (v === null ? '—' : `${v} ms`);
if (document.body) init();
else document.addEventListener('DOMContentLoaded', init, { once: true });
