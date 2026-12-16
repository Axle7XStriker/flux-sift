import type { RequestRecord } from '../shared/messages';

// Keep the list and selected request details in sync when a snapshot changes.
interface RequestView {
  // Preserve the selected item's identity across worker refreshes.
  requests: HTMLSelectElement;
  // Show the measurements for the selected request.
  details: HTMLElement;
  // Explain why no details appear before the first capture.
  empty: HTMLElement;
  // Display in-progress requests for the current tab.
  active: RequestRecord[];
  // Display completed requests across tabs in the worker's order.
  history: RequestRecord[];
}

function requestKey({ tabId, documentId, snapshot }: RequestRecord): string {
  return JSON.stringify([tabId, documentId, snapshot.id]);
}

// Distinguish an unavailable time from a measured zero.
function milliseconds(value: number | null): string {
  return value === null ? '—' : `${value} ms`;
}

const modelAdvice = 'If ChatGPT reports a limit for this model, or failures keep happening with this model, try switching models.';

const outcomes = {
  pending: { label: 'Waiting for headers', advice: 'Wait for ChatGPT to respond.' },
  headers: { label: 'Waiting for reply data', advice: 'Wait for the reply stream to deliver data.' },
  streaming: { label: 'Reply stream open', advice: 'Wait for ChatGPT to finish.' },
  partial: { label: 'Reply reading paused', advice: 'Wait while the request is still open in ChatGPT.' },
  complete: { label: 'Reply complete' },
  'fetch-error': { label: 'Request failed before headers', advice: 'Retry the request in ChatGPT.', modelAdvice },
  'http-error': { label: 'HTTP error', advice: 'Retry the request in ChatGPT.', modelAdvice },
  'read-error': { label: 'Reply stream interrupted', advice: 'Retry to get a complete reply.', modelAdvice },
  cancelled: { label: 'Reply stream interrupted', advice: 'Retry to get a complete reply.', modelAdvice },
  aborted: { label: 'Reply stream interrupted', advice: 'Retry to get a complete reply.', modelAdvice },
  'unconfirmed-eof': {
    label: 'Reply ended without a completion marker',
    advice: 'Retry if the reply is incomplete.',
    modelAdvice,
  },
  'unsupported-body': { label: 'Reply body could not be tracked' },
  'unsupported-consumption': { label: 'Reply tracking stopped' },
} satisfies Record<RequestRecord['snapshot']['phase'], {
  label: string;
  advice?: string;
  modelAdvice?: string;
}>;

function requestOutcome({ phase, metrics }: RequestRecord['snapshot']): {
  label: string;
  advice?: string;
  modelAdvice?: string;
} {
  if (phase === 'aborted' && metrics.headersMs === null) {
    return { ...outcomes['fetch-error'], label: 'Request aborted before headers' };
  }
  return outcomes[phase];
}

function renderTimeline(metrics: RequestRecord['snapshot']['metrics']): HTMLElement {
  const timeline = document.createElement('div');
  timeline.className = 'timeline';
  const { elapsedMs, headersMs, firstReadMs, firstVisibleTextMs } = metrics;
  if (elapsedMs === null || elapsedMs === 0) return timeline;

  const headers = Math.min(headersMs ?? elapsedMs, elapsedMs);
  const firstRead = Math.min(Math.max(firstReadMs ?? elapsedMs, headers), elapsedMs);
  const bar = document.createElement('div');
  bar.className = 'timeline-bar';
  bar.style.setProperty('--headers-share', `${headers / elapsedMs * 100}%`);
  bar.style.setProperty('--read-share', `${firstRead / elapsedMs * 100}%`);
  bar.setAttribute('aria-hidden', 'true');

  const legend = document.createElement('div');
  legend.className = 'timeline-legend';
  const segments = [
    ['before-headers', 'Before headers', headers],
    ['before-read', 'Before first read', headersMs === null ? null : firstRead - headers],
    ['after-read', 'After first read', firstReadMs === null ? null : elapsedMs - firstRead],
  ] as const;
  for (const [segment, label, duration] of segments) {
    if (duration === null) continue;
    const item = document.createElement('span');
    item.className = `timeline-${segment}`;
    item.textContent = `${label} ${milliseconds(duration)}`;
    legend.append(item);
  }
  if (firstVisibleTextMs !== null) {
    const marker = document.createElement('span');
    marker.className = 'timeline-text-marker';
    marker.style.setProperty('--text-share', `${Math.min(firstVisibleTextMs, elapsedMs) / elapsedMs * 100}%`);
    bar.append(marker);

    const textLabel = document.createElement('span');
    textLabel.className = 'timeline-text-label';
    textLabel.textContent = `First visible text ${milliseconds(firstVisibleTextMs)}`;
    legend.append(textLabel);
  }
  timeline.append(bar, legend);
  return timeline;
}

// Format one worker record without depending on how the capture hook produced it.
function renderDetails(details: HTMLElement, request: RequestRecord) {
  // Keep lifecycle, transport details, and measurements together.
  const { snapshot } = request;
  // Read the worker's cumulative measurements once for all displayed fields.
  const { metrics } = snapshot;
  const outcome = requestOutcome(snapshot);
  // Show the request identity and outcome above its measurements.
  const title = document.createElement('h2');
  title.textContent = `${snapshot.id} · ${outcome.label}`;
  // Show protocol and HTTP status alongside any outcome detail.
  const summary = document.createElement('p');
  summary.textContent = [snapshot.protocol, metrics.status === null ? null : `HTTP ${metrics.status}`, snapshot.phase, snapshot.reason].filter((value) => value !== null).join(' · ');

  // Pair each measurement with its label for assistive technology.
  const grid = document.createElement('dl');
  // Use the units reported for the request's actual body consumption mode.
  const readings: [string, string][] = [
    ['Response headers', milliseconds(metrics.headersMs)],
    ['First body read', milliseconds(metrics.firstReadMs)],
    ['First SSE event', milliseconds(metrics.firstEventMs)],
    ['First visible text', milliseconds(metrics.firstVisibleTextMs)],
    ['Observed duration', milliseconds(metrics.elapsedMs)],
    [metrics.bodyBytes === null ? 'Decoded UTF-16 units' : 'Body bytes', String(metrics.bodyBytes ?? metrics.decodedUnits ?? '—')],
    ['Read chunks / SSE events', `${metrics.chunks ?? '—'} / ${metrics.sseEvents ?? '—'}`],
  ];
  for (const [label, value] of readings) {
    // Keep each label and value together as the panel resizes.
    const cell = document.createElement('div');
    // Give the measurement a semantic name.
    const caption = document.createElement('dt');
    // Associate the formatted value with its caption.
    const reading = document.createElement('dd');
    caption.textContent = label;
    reading.textContent = value;
    cell.append(caption, reading);
    grid.append(cell);
  }
  details.replaceChildren(title, summary);
  if (outcome.advice) {
    const guidance = document.createElement('div');
    guidance.className = 'request-guidance';
    const advice = document.createElement('p');
    advice.textContent = outcome.advice;
    guidance.append(advice);
    if (outcome.modelAdvice) {
      const option = document.createElement('p');
      option.textContent = outcome.modelAdvice;
      guidance.append(option);
    }
    details.append(guidance);
  }
  details.append(grid, renderTimeline(metrics));
}

// Keep the user's explicit selection when the active tab temporarily hides it.
let preferredRequest = '';

// Keep the same selection as a request moves from active requests to history.
export function renderRequests({ requests, details, empty, active, history }: RequestView) {
  // Remember the selection before replacing the snapshot's options.
  const selected = requests.value;
  // Reuse existing groups and options so Chromium keeps the list scrolled in place.
  const groups = new Map(Array.from(requests.querySelectorAll('optgroup'), (group) => [group.label, group]));
  // Match options across groups so finalizing a request keeps its identity.
  const options = new Map(Array.from(requests.options, (option) => [option.value, option]));
  // Resolve the selected option back to the record that owns its measurements.
  const records = new Map<string, RequestRecord>();
  // Track the next group position without moving groups that are already in order.
  let nextGroup = requests.firstElementChild;

  // Append each group in worker order, putting the newest active request first.
  for (const [label, entries] of [['Current tab · Active', [...active].reverse()], ['History', history]] as const) {
    if (!entries.length) continue;
    // Keep global history distinguishable from the active tab's requests.
    const group = groups.get(label) ?? document.createElement('optgroup');
    group.label = label;
    if (group !== nextGroup) requests.insertBefore(group, nextGroup);
    nextGroup = group.nextElementSibling;
    groups.delete(label);

    // Avoid reinserting options that still occupy their previous position.
    let nextOption = group.firstElementChild;
    for (const entry of entries) {
      // Use the full worker identity because display IDs can repeat.
      const key = requestKey(entry);
      // Give users enough context to choose an individual request.
      const { snapshot } = entry;
      // Distinguish requests whose page-local IDs repeat after navigation.
      const label = `${snapshot.id} · ${snapshot.phase} · ${milliseconds(snapshot.metrics.elapsedMs)} · Tab ${entry.tabId} / Doc ${entry.documentId.slice(-8)}`;
      // Reuse the native option and update its text only when it changed.
      const option = options.get(key) ?? new Option(label, key);
      if (option.text !== label) option.text = label;
      if (option !== nextOption) group.insertBefore(option, nextOption);
      nextOption = option.nextElementSibling;
      options.delete(key);
      records.set(key, entry);
    }
  }
  for (const option of options.values()) option.remove();
  for (const group of groups.values()) group.remove();

  // Restore the preferred request only when the selection actually changes.
  const selection = records.has(preferredRequest) ? preferredRequest
    : records.has(selected) ? selected : (requests.options[0]?.value ?? '');
  if (requests.value !== selection) requests.value = selection;
  requests.disabled = records.size === 0;
  empty.hidden = records.size > 0;

  // Render a selection from the same snapshot that populated the list.
  function showSelection() {
    // Resolve the current option to its worker record.
    const request = records.get(requests.value);
    details.hidden = !request;
    if (request) renderDetails(details, request);
    else details.replaceChildren();
  }
  requests.onchange = () => {
    preferredRequest = requests.value;
    showSelection();
  };
  showSelection();
}
