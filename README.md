# FluxSift

A lightweight, privacy-first browser extension that provides visibility into observable AI interactions, including request lifecycles, streaming performance, resource estimates, errors and provider-specific activity where accessible.
Observe request lifecycles, streaming events, performance, visible tool activity and conversation growth.
- Engineering: browser instrumentation, event correlation, protocol parsing, provider adapters.
- Audience: AI enthusiasts, developers and power users.
- Competition: Promptrics and WhileAI cover portions of performance tracking.

## Capture limitations

FluxSift returns the original fetch and stream promises. To observe failures, it attaches rejection handlers to captured promises. A rejection that page code leaves unhandled can therefore be absent from the browser's `unhandledrejection` event. Page code that awaits the promise still receives the original rejection.
