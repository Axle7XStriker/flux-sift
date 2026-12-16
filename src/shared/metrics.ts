export interface RequestMetrics {
    // Milliseconds since the observed fetch began.
    elapsedMs: number | null;
    // Milliseconds until response headers arrived.
    headersMs: number | null;
    // Milliseconds until a non-empty app read.
    firstReadMs: number | null;
    // Milliseconds until a complete SSE data frame.
    firstEventMs: number | null;
    // Milliseconds until the page reads a complete SSE frame with visible reply text.
    firstVisibleTextMs: number | null;
    // HTTP response status when available.
    status: number | null;
    // Raw body bytes if observable.
    bodyBytes: number | null;
    // Non-empty reads observed so far.
    chunks: number | null;
    // Complete SSE data frames observed so far.
    sseEvents: number | null;
    // UTF-16 units observed on decoded streams.
    decodedUnits: number | null;
}