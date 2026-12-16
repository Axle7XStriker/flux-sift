import { expect, test } from 'vitest';
import { parseCaptureSnapshot } from '../../src/shared/schema';

// Use a full metric payload that includes both unavailable and zero values.
const metrics = {
  elapsedMs: 1,
  headersMs: null,
  firstReadMs: null,
  firstEventMs: null,
  firstVisibleTextMs: null,
  status: null,
  bodyBytes: null,
  chunks: 0,
  sseEvents: 0,
  decodedUnits: null,
};

// Provide a valid baseline so each malformed case changes only the field under test.
const snapshot = {
  id: 'r1',
  seq: 1,
  phase: 'pending',
  protocol: 'unknown',
  route: 'conversation',
  mode: 'unread',
  reason: null,
  metrics,
};

test('retains only recognized snapshot metadata', () => {
  expect(parseCaptureSnapshot({
    ...snapshot,
    extra: 'page data',
    metrics: { ...metrics, extra: 'page data' },
  })).toEqual(snapshot);
});

test('preserves old records and validates first visible text timing', () => {
  const { firstVisibleTextMs: _, ...legacyMetrics } = metrics;
  expect(parseCaptureSnapshot({ ...snapshot, metrics: legacyMetrics })).toEqual(snapshot);
  expect(parseCaptureSnapshot({ ...snapshot, metrics: { ...metrics, firstVisibleTextMs: 0 } })?.metrics)
    .toMatchObject({ firstVisibleTextMs: 0 });
  expect(parseCaptureSnapshot({ ...snapshot, metrics: { ...metrics, firstVisibleTextMs: '7' } })).toBeUndefined();
});

test('rejects malformed capture metadata', () => {
  expect(parseCaptureSnapshot({ ...snapshot, route: 'unexpected' })).toBeUndefined();
  expect(parseCaptureSnapshot({ ...snapshot, metrics: { ...metrics, elapsedMs: -1 } })).toBeUndefined();
  expect(parseCaptureSnapshot(JSON.stringify(snapshot))).toBeUndefined();
  expect(parseCaptureSnapshot({ ...snapshot, seq: 0 })).toBeUndefined();
});

test('accepts capture metadata for decoded reads and unsupported body operations', () => {
  // Exercise a final phase that carries an operation reason alongside a decoded read mode.
  const unsupported = {
    ...snapshot,
    phase: 'unsupported-consumption',
    protocol: 'SSE',
    mode: 'decoded-iterator',
    reason: 'tee',
    route: 'conversation-f',
  };
  expect(parseCaptureSnapshot(unsupported)).toEqual(unsupported);
});

test('rejects invalid labels and non-finite metrics from the page', () => {
  expect(parseCaptureSnapshot({ ...snapshot, phase: 'finished' })).toBeUndefined();
  expect(parseCaptureSnapshot({ ...snapshot, protocol: 'HTTP' })).toBeUndefined();
  expect(parseCaptureSnapshot({ ...snapshot, mode: 'decoded-tee' })).toBeUndefined();
  expect(parseCaptureSnapshot({ ...snapshot, reason: 'unknown' })).toBeUndefined();
  expect(parseCaptureSnapshot({ ...snapshot, metrics: { ...metrics, chunks: Infinity } })).toBeUndefined();
});

test.each([
  ['unsupported-consumption', null],
  ['complete', 'tee'],
  ['aborted', 'terminal-marker-abort'],
  ['streaming', 'iterator-released'],
])('rejects phase %s with reason %s when the hook cannot emit that pair', (phase, reason) => {
  expect(parseCaptureSnapshot({ ...snapshot, phase, reason })).toBeUndefined();
});

test.each([
  ['complete', 'terminal-marker-abort'],
  ['complete', 'terminal-marker-cancel'],
  ['partial', 'iterator-released'],
])('accepts phase %s with its supported reason %s', (phase, reason) => {
  expect(parseCaptureSnapshot({ ...snapshot, phase, reason })).toEqual({ ...snapshot, phase, reason });
});

test.each([
  ['bodyBytes', 1.5], ['chunks', 0.5], ['sseEvents', 0.5], ['decodedUnits', 1.5],
  ['status', 900], ['status', 99], ['status', 200.5],
])('rejects an out-of-domain %s value of %s', (field, value) => {
  expect(parseCaptureSnapshot({ ...snapshot, metrics: { ...metrics, [field]: value } })).toBeUndefined();
});

test.each([null, 0, 100, 599])('accepts an observable or unavailable status of %s', (status) => {
  expect(parseCaptureSnapshot({ ...snapshot, metrics: { ...metrics, status } })).toBeDefined();
});
