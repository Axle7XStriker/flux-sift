import { expect, test } from 'vitest';
import { parseCaptureSnapshot } from '../../src/shared/schema';

// Use a full metric payload that includes both unavailable and zero values.
const metrics = {
  elapsedMs: 1,
  headersMs: null,
  firstReadMs: null,
  firstEventMs: null,
  status: null,
  bodyBytes: null,
  chunks: 0,
  sseEvents: 0,
  decodedUnits: null,
};

// Provide a valid baseline so each malformed case changes only the field under test.
const snapshot = {
  id: 'r1',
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

test('rejects malformed capture metadata', () => {
  expect(parseCaptureSnapshot({ ...snapshot, route: 'unexpected' })).toBeUndefined();
  expect(parseCaptureSnapshot({ ...snapshot, metrics: { ...metrics, elapsedMs: -1 } })).toBeUndefined();
  expect(parseCaptureSnapshot(JSON.stringify(snapshot))).toBeUndefined();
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
