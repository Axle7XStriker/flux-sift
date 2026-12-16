import type { ResponseProtocol } from "../shared/schema";

// Provider rules needed to observe an SSE fetch.
export interface SseProviderAdapter {
  // Return a safe route label for a supported request.
  matchRequestRoute(
    requestInput: RequestInfo | URL,
    requestInit: RequestInit | undefined,
    pageBaseUrl: string,
  ): string | null;
  // Select SSE framing from the response content type.
  classifyResponseProtocol(contentType: string | null): Exclude<ResponseProtocol, 'unknown'>;
  // Fixed data payload that marks a complete provider response.
  readonly terminalSseData: string;
  createVisibleTextDetector?(): (payload: string | null) => boolean;
}