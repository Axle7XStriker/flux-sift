import { hasRequestInitAccessor } from '../capture/request-init';
import type { SseProviderAdapter } from './types';
import { createChatgptVisibleTextDetector } from './chatgpt-visible-text';

// Rules for ChatGPT conversation fetches.
export const chatgptAdapter = {
  // Recognize supported same-origin conversation POSTs.
  matchRequestRoute(requestInput, requestInit, pageBaseUrl) {
    // Leave accessor-backed methods to native fetch so the getter runs only once.
    if (hasRequestInitAccessor(requestInit, 'method')) return null;
    // Resolve relative fetch input against the page URL.
    const requestUrl = new URL(
      typeof requestInput === 'string' || requestInput instanceof URL ? requestInput : requestInput.url,
      pageBaseUrl,
    );
    // Fetch gives an explicit init method precedence over the request method.
    const requestMethod = (
      requestInit?.method ??
      (typeof requestInput === 'object' && requestInput !== null && 'method' in requestInput
        ? requestInput.method
        : undefined) ??
      'GET'
    ).toUpperCase();

    if (requestUrl.origin !== new URL(pageBaseUrl).origin || requestMethod !== 'POST') return null;
    // The optional f/ prefix distinguishes the two supported routes.
    const routeMatch = /^\/backend-api\/(f\/)?conversation\/?$/.exec(requestUrl.pathname);
    if (!routeMatch) return null;
    return routeMatch[1] ? 'conversation-f' : 'conversation';
  },

  // Recognize ChatGPT SSE responses even with casing or parameters.
  classifyResponseProtocol(contentType) {
    // Ignore parameters so only the response media type enables framing.
    const [mediaType] = contentType?.split(';', 1) ?? [];
    return mediaType?.trim().toLowerCase() === 'text/event-stream' ? 'SSE' : 'other';
  },

  // Exact SSE data payload that signals completion.
  terminalSseData: '[DONE]',
  createVisibleTextDetector: createChatgptVisibleTextDetector,
} satisfies SseProviderAdapter;
