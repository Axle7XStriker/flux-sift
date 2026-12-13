# FluxSift privacy policy

FluxSift measures the performance of supported ChatGPT response streams and displays the results in the Chrome side panel.

## What FluxSift processes

The side panel checks whether the active tab is on `chatgpt.com` so it can offer recording controls. Recording starts off. When you click **Start recording**, FluxSift checks request URLs and methods in that tab to identify supported conversation requests. It reads response status and content type and briefly inspects stream chunks in memory to measure timing and size, count events, and detect completion markers. **Stop recording** ends inspection in that tab and discards in-progress records. Closing the side panel leaves recording on.

Saved records contain request, tab, and document identifiers, route labels, timings, counts, and status information. They contain no prompts, response text, or full URLs.

## Storage and sharing

FluxSift keeps recording state and active requests in Chrome's session storage. It keeps up to 200 finalized request records in local extension storage. **Clear history** stops recording in all tabs and deletes that history. **Export JSON** saves a copy on your device. You control what happens to the exported file.

FluxSift processes and stores extension data on your device. It does not send that data to the developers or third parties, sell it, or use it for advertising.

FluxSift's use of user data complies with the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies#protecting_user_privacy), including the Limited Use requirements.

## Contact

For privacy questions, contact the maintainers through the [FluxSift GitHub repository](https://github.com/Axle7XStriker/flux-sift).
