import { describe, expect, it } from 'vitest';
import { chatgptAdapter } from '../../src/providers/chatgpt';

const baseUrl = 'https://chatgpt.com/chat';

describe('ChatGPT capture adapter', () => {
  it.each([
    ['/backend-api/f/conversation/?example=1', 'conversation-f'],
    ['/backend-api/conversation', 'conversation'],
    ['/backend-api/conversation/extra', null],
    ['https://example.com/backend-api/conversation', null],
  ])('matches POST %s as %s', (input, route) => {
    expect(chatgptAdapter.matchRequestRoute(input, { method: 'post' }, baseUrl)).toBe(route);
  });

  it('honors the request method and an explicit override', () => {
    const url = new URL('/backend-api/conversation', baseUrl);
    const request = new Request(url, { method: 'POST' });
    expect(chatgptAdapter.matchRequestRoute(request, undefined, baseUrl)).toBe('conversation');
    expect(chatgptAdapter.matchRequestRoute(request, { method: 'GET' }, baseUrl)).toBeNull();
    expect(chatgptAdapter.matchRequestRoute(url, undefined, baseUrl)).toBeNull();
  });

  it.each([
    ['Text/Event-Stream; charset=utf-8', 'SSE'],
    ['application/json', 'other'],
    ['application/json; profile="text/event-stream"', 'other'],
    ['not-text/event-stream', 'other'],
    ['text/plain; boundary=text/event-stream', 'other'],
    [null, 'other'],
  ])('classifies %s as %s', (contentType, protocol) => {
    expect(chatgptAdapter.classifyResponseProtocol(contentType)).toBe(protocol);
  });
});
