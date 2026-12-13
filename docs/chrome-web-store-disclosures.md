# Chrome Web Store privacy disclosures

In the Chrome Web Store Developer Dashboard, open **FluxSift → Privacy practices** after uploading the release ZIP. Review these entries against the build you upload. [Google’s dashboard instructions](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)

## Single purpose

> FluxSift measures the timing, size, and completion of supported ChatGPT response streams and displays the results locally in the Chrome side panel.

## Permission justifications

| Dashboard field | Suggested text |
| --- | --- |
| `sidePanel` | Opens the FluxSift panel for recording controls, live request metrics, and local request history. |
| `storage` | Keeps recording state and active requests in Chrome session storage and up to 200 finalized request records in local extension storage. |
| `webNavigation` | Detects top-level page loads and reloads so FluxSift can associate requests with the current document and discard stale active requests. |
| Host access to `https://chatgpt.com/*` | Runs the bundled capture scripts on ChatGPT and lets the panel identify eligible tabs. The scripts inspect supported requests and response stream chunks after the user starts recording in that tab. |

For **Remote code**, select **No** for the current build. The extension runs scripts bundled in the ZIP. It inspects ChatGPT responses as data.

## Data usage

Select these categories for the current behavior. Google requires disclosure even when processing and storage are local. [Google’s user data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)

| Category | Why it applies |
| --- | --- |
| **Web history** | FluxSift checks ChatGPT request URLs to identify supported routes and can retain route labels and request metrics in local history. |
| **Website content** | While recording is on, FluxSift temporarily inspects response stream chunks in memory to measure stream size and identify events and completion markers. Stored records contain derived metrics. |

Confirm the three data-use certifications for the release. FluxSift does not sell or transfer the data to third parties, use or transfer it for purposes unrelated to its single purpose, or use or transfer it for creditworthiness or lending.

## Privacy policy URL and release checks

- In **Privacy policy**, enter the [public GitHub policy URL](https://github.com/Axle7XStriker/flux-sift/blob/main/PRIVACY.md) once the file lands on `main`. Verify the URL opens while signed out.
- Put the disclosure near the top of the Store listing so users can read it before installing. Suggested copy: “When you click Start recording, FluxSift checks supported request URLs and inspects ChatGPT response stream chunks in that tab. It keeps timing, counts, and status on your device. It does not store prompts or response text. Stop recording ends inspection in that tab.” [Google’s disclosure requirements](https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements)
- In the release build, confirm the side panel shows the disclosure before **Start recording**, that starting enables inspection in that tab, and that **Stop recording** and **Clear history** end inspection.
