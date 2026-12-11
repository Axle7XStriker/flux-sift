import { expect, test, vi } from 'vitest';
import { SseFramer } from '../../src/capture/sse-framer';

test.each([
  {
    name: 'counts data fields across mixed delimiters but ignores an unfinished marker',
    input: '\uFEFF: heartbeat\r\n\r\nid: 1\rretry: 20\r\rdata\n\ndata: snow 雪\r\ndata: second line\r\n\r\ndata:[DONE]\r\n',
    events: 2,
    terminal: false,
  },
  {
    name: 'requires the terminal marker to occupy the entire data payload',
    input: 'data: [DONE]\nx: ignored\ndata: more\n\ndata:  [DONE]\n\ndata: [DONE] extra\n\n',
    events: 3,
    terminal: false,
  },
  {
    name: 'recognizes a marker in a frame with only one data field',
    input: ': keepalive\rdata:[DONE]\rid: 1\r\r',
    events: 1,
    terminal: true,
  },
  {
    name: 'ignores non-data fields and never reports a first event',
    input: '\uFEFF: keepalive\nData: case sensitive\n data: leading space\ndata-extra: suffix\n\n',
    events: 0,
    terminal: false,
  },
])('$name at every two-chunk byte boundary', ({ input, events, terminal }) => {
  const data = new TextEncoder().encode(input);
  for (let split = 0; split <= data.length; split++) {
    const onFirstEvent = vi.fn();
    const framer = new SseFramer('[DONE]', onFirstEvent);
    framer.consumeBytes(data.subarray(0, split));
    framer.consumeBytes(data.subarray(split));

    expect(framer.sseEvents, `byte boundary ${split}`).toBe(events);
    expect(framer.terminalMarkerSeen, `byte boundary ${split}`).toBe(terminal);
    expect(onFirstEvent, `byte boundary ${split}`).toHaveBeenCalledTimes(Number(events > 0));
  }
});
