(() => {
  'use strict';

  type WireSnapshot = import('../capture/types').CaptureSnapshot;
  type RequestId = string & { readonly __brand: 'RequestId' };
  type Snapshot = WireSnapshot & { id: RequestId };
  type Metric = WireSnapshot['elapsed'];
  type HookStatus = 'waiting' | 'active' | 'replaced';

  const phases: ReadonlySet<unknown> = new Set<WireSnapshot['phase']>([
    'pending',
    'headers',
    'streaming',
    'complete',
    'unconfirmed-eof',
    'fetch-error',
    'http-error',
    'unsupported-body',
    'aborted',
    'cancelled',
    'read-error',
    'unsupported-consumption',
    'partial',
  ]);
  const protocols: ReadonlySet<unknown> = new Set<WireSnapshot['protocol']>(['SSE', 'other', 'unknown']);
  const routes: ReadonlySet<unknown> = new Set<WireSnapshot['route']>([
    'conversation',
    'conversation-f',
  ]);
  const modes: ReadonlySet<unknown> = new Set<WireSnapshot['mode']>([
    'unread',
    'reader',
    'iterator',
    'decoded',
    'decoded-reader',
    'decoded-iterator',
  ]);
  const reasons: ReadonlySet<unknown> = new Set<WireSnapshot['reason']>([
    null,
    'pipe-through',
    'pipe-to',
    'tee',
    'clone',
    'body-method',
    'iterator-released',
    'terminal-marker-abort',
    'terminal-marker-cancel',
  ]);

  const rows = new Map<RequestId, Snapshot>();
  const max = 50;
  let panel: { hookLabel: HTMLElement; list: HTMLElement } | undefined;
  let queued = false;
  let hook: HookStatus = 'waiting';

  function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
  }

  function isMetric(value: unknown): value is Metric {
    return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
  }

  function isRequestId(value: unknown): value is RequestId {
    return typeof value === 'string' && /^r\d{1,10}$/.test(value);
  }

  function decodeEvent(event: Event): unknown {
    if (!(event instanceof CustomEvent) || typeof event.detail !== 'string') return undefined;

    try {
      return JSON.parse(event.detail);
    } catch {
      return undefined;
    }
  }

  function isSnapshot(value: unknown): value is Snapshot {
    return (
      isRecord(value) &&
      isRequestId(value.id) &&
      phases.has(value.phase) &&
      protocols.has(value.protocol) &&
      routes.has(value.route) &&
      modes.has(value.mode) &&
      reasons.has(value.reason) &&
      isMetric(value.elapsed) &&
      isMetric(value.headers) &&
      isMetric(value.firstRead) &&
      isMetric(value.firstEvent) &&
      isMetric(value.status) &&
      isMetric(value.bytes) &&
      isMetric(value.chunks) &&
      isMetric(value.events) &&
      isMetric(value.decodedUnits)
    );
  }

  window.addEventListener('llm-inspector:ready:v2', (event) => {
    const value = decodeEvent(event);
    if (
      isRecord(value) &&
      value.version === '0.0.3' &&
      (value.hook === 'active' || value.hook === 'replaced')
    ) {
      hook = value.hook;
      schedule();
    }
  });

  window.addEventListener('llm-inspector:metrics:v2', (event) => {
    const value = decodeEvent(event);
    if (!isSnapshot(value)) return;

    const {
      id,
      phase,
      protocol,
      elapsed,
      headers,
      firstRead,
      firstEvent,
      status,
      bytes,
      chunks,
      events,
      decodedUnits,
      route,
      mode,
      reason,
    } = value;
    rows.set(id, {
      id,
      phase,
      protocol,
      elapsed,
      headers,
      firstRead,
      firstEvent,
      status,
      bytes,
      chunks,
      events,
      decodedUnits,
      route,
      mode,
      reason,
    });
    if (rows.size > max) {
      const oldest = rows.keys().next();
      if (!oldest.done) rows.delete(oldest.value);
    }
    schedule();
  });

  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      render();
    });
  }
  function init() {
    if (panel || !document.body) return;
    const host = document.createElement('div');
    host.id = 'llm-inspector-prototype';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>:host{all:initial;position:fixed;z-index:2147483647;right:18px;top:18px;color:#e8eef5;font:13px system-ui}section{width:365px;max-height:85vh;overflow:auto;background:#152132;border:1px solid #43536a;border-radius:14px;padding:16px;box-shadow:0 12px 40px #0004;box-sizing:border-box}h2{font-size:18px;margin:0}header{display:flex;justify-content:space-between;align-items:center}button{background:#273b54;color:#fff;border:1px solid #516a88;border-radius:6px;padding:6px 9px;cursor:pointer}small{color:#a9bbd1}article{border-top:1px solid #3a4c64;padding:12px 0}h3{margin:0 0 8px;font-size:13px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:6px 14px}.value{font-size:16px;font-weight:600;display:block;color:#f5f7fa}.bar{display:flex;height:9px;border-radius:5px;overflow:hidden;background:#42516b;margin:12px 0 4px}.bar i{display:block}.note{font-size:11px;line-height:1.45;color:#a9bbd1}#empty{padding:20px 0}</style><section aria-label="LLM Inspector"><header><h2>LLM Inspector</h2><div><button id="check">Check</button> <button id="export">Export</button> <button id="clear">Clear</button></div></header><small>Local · metadata only · v0.0.3</small><p id="hook" class="note"></p><div id="list"></div><p class="note">Timing is browser-observed: fetch start, response headers and app-consumed SSE data. Not model inference time or tokens. First event is not first generated token. Decoded streams report text units, not bytes. Unread streams may remain pending.</p></section>`;
    const check = root.getElementById('check');
    const exportButton = root.getElementById('export');
    const clear = root.getElementById('clear');
    const hookLabel = root.getElementById('hook');
    const list = root.getElementById('list');
    if (!check || !exportButton || !clear || !hookLabel || !list) return;
    panel = { hookLabel, list };
    document.body.append(host);
    check.onclick = () => {
      hook = 'waiting';
      render();
      window.dispatchEvent(new Event('llm-inspector:ping:v2'));
    };
    exportButton.onclick = () => {
      const blob = new Blob(
        [JSON.stringify({ version: '0.0.3', hook, requests: [...rows.values()] }, null, 2)],
        { type: 'application/json' },
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'llm-inspector-live-report.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    window.dispatchEvent(new Event('llm-inspector:ping:v2'));
    clear.onclick = () => {
      rows.clear();
      render();
    };
    render();
  }
  function render() {
    if (!panel) return;
    const { hookLabel, list } = panel;
    hookLabel.textContent = `Capture hook: ${hook}${hook === 'replaced' ? ' (wrapper changed; captured requests may still be valid)' : ''}`;
    list.replaceChildren();
    if (!rows.size) {
      const d = document.createElement('div');
      d.id = 'empty';
      d.textContent = 'Waiting for a supported conversation request…';
      list.append(d);
      return;
    }
    for (const v of [...rows.values()].reverse()) {
      const a = document.createElement('article');
      a.dataset.request = v.id;
      const title = document.createElement('h3');
      title.textContent = `${v.id} · ${v.phase} · ${v.status ?? '—'} · ${v.protocol}`;
      a.append(title);
      const path = document.createElement('small');
      path.textContent = `${v.route} · ${v.mode}${v.reason ? ' · ' + v.reason : ''}`;
      a.append(path);
      const grid = document.createElement('div');
      grid.className = 'grid';
      const metrics: [string, string][] = [
        ['Response headers', ms(v.headers)],
        ['First body read', ms(v.firstRead)],
        ['First SSE event', ms(v.firstEvent)],
        ['Observed duration', ms(v.elapsed)],
        [
          v.bytes === null ? 'Decoded UTF-16 units' : 'Body bytes',
          String(v.bytes === null ? (v.decodedUnits ?? '—') : v.bytes),
        ],
        ['Read chunks / SSE events', `${v.chunks} / ${v.events}`],
      ];
      for (const [label, value] of metrics) {
        const cell = document.createElement('div');
        const caption = document.createElement('small');
        const reading = document.createElement('span');
        caption.textContent = label;
        reading.className = 'value';
        reading.textContent = value;
        cell.append(caption, reading);
        grid.append(cell);
      }
      a.append(grid);
      const bar = document.createElement('div');
      bar.className = 'bar';
      let last = 0;
      const segments: [Metric, string][] = [
        [v.headers, '#8294b0'],
        [v.firstRead, '#efb45f'],
        [v.elapsed, '#58b9ad'],
      ];
      for (const [t, c] of segments) {
        if (t === null) continue;
        const i = document.createElement('i');
        i.style.width = `${(Math.max(0, t - last) / Math.max(v.elapsed ?? 0, 1)) * 100}%`;
        i.style.background = c;
        last = t;
        bar.append(i);
      }
      a.append(bar);
      list.append(a);
    }
  }
  const ms = (v: Metric) => (v === null ? '—' : `${v} ms`);
  if (document.body) init();
  else document.addEventListener('DOMContentLoaded', init, { once: true });
})();
