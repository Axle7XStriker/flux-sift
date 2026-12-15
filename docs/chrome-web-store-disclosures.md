# Chrome Web Store privacy disclosures

In the Chrome Web Store Developer Dashboard, open **FluxSift → Privacy practices** after uploading the release ZIP. Review these entries against the build you upload. [Google’s dashboard instructions](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)

## Single purpose

> FluxSift measures the timing, size, and completion of supported ChatGPT response streams and displays the results locally in the Chrome toolbar popup.

## Permission justifications

| Dashboard field | Suggested text |
| --- | --- |
| `storage` | Keeps active request metrics in Chrome session storage and up to 200 finalized request records in local extension storage. |
| `webNavigation` | Detects top-level page loads and reloads so FluxSift can associate requests with the current document and discard stale active requests. |
| Host access to `https://chatgpt.com/*` | Runs the bundled capture scripts on ChatGPT and lets the panel identify eligible tabs. The scripts automatically measure how long supported replies take and whether they finish. |

For **Remote code**, select **No** for the current build. The extension runs scripts bundled in the ZIP.

## Data usage

Select these categories for the current behavior. Google requires disclosure even when processing and storage are local. [Google’s user data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)

| Category | Why it applies |
| --- | --- |
| **Web history** | FluxSift checks ChatGPT request URLs to identify supported routes and can retain route labels and request metrics in local history. |
| **Website content** | FluxSift uses reply data in page memory to measure size, count events, and tell whether a reply finished. Only metrics leave the page through FluxSift. |

Confirm the three data-use certifications for the release. FluxSift does not sell or transfer the data to third parties, use or transfer it for purposes unrelated to its single purpose, or use or transfer it for creditworthiness or lending.

## Privacy policy URL and release checks

- Publish the [bundled privacy policy](../public/privacy.html) at a public HTTPS URL before submitting the extension. Verify that the URL opens while signed out, then enter it in **Privacy policy**.
- Put the disclosure near the top of the Store listing so users can read it before installing. Suggested copy: “FluxSift automatically saves how long a ChatGPT reply took in milliseconds and whether it finished, even while the popup is closed. It does not save what you typed or what ChatGPT wrote back. FluxSift never sends that text outside the page.” [Google’s disclosure requirements](https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements)
- In the release build, confirm the toolbar popup opens the **Privacy policy** link in a new tab, that the first request appears in history if the popup is closed, and that **Clear history** removes completed requests while in-progress requests continue.
