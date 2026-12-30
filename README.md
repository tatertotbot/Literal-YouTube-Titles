# Literal YouTube Titles

A Manifest V3 extension for desktop YouTube. Click **Rewrite title** on a feed tile or below the title of the video you’re watching to rewrite it using the first three minutes of captions when available. Hover over a rewritten title to see the original.

This entire extension was coded using GPT-6.2 Sol. I am not a browser extension developer and do not claim to be. However, this project is a learning experience for me in the development process of creating a browser extension. My familiarity with software development, general coding, and website development helped me to debug and prompt GPT to create the final extension.

## Load unpacked

1. In Chrome 120 or later, open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder, which contains `manifest.json`.
3. Click **Literal YouTube Titles** in the Chrome toolbar or Extensions menu to open its settings popup. Enter an [OpenAI API key](https://platform.openai.com/api-keys) with API billing enabled, leave the rewrite buttons enabled, set **Keep rewritten titles for** to the desired number of days, and click **Save settings**.
4. Reload an open YouTube tab after installing, then browse the feed.

## Popup settings

- **Keep rewritten titles for** controls how long a rewrite is reused after it is first saved. The default is 30 days. Choose 1 to 3,650 days. The extension reapplies a valid cached rewrite when a tile or watch page loads, including after a refresh, without sending another OpenAI request.
- **Show rewrite buttons on YouTube** removes the buttons and restores original titles when switched off. Switching it back on reapplies saved rewrites that are still valid.
- **Clear title cache** discards saved results. Titles already on screen return to their originals when their tiles reload.
- The popup uses YouTube’s light or dark theme when opened from YouTube. On other tabs it follows your system appearance.

## How it works

- The extension adds buttons as tiles approach the viewport. A click starts the rewrite and keeps the original visible while it runs. It tries YouTube timedtext and Innertube with the configuration published on the public watch page. If captions are unavailable, it uses the description and chapters. YouTube’s private interfaces and tile markup can change.
- It sends the original title and the available excerpt or metadata to [GPT‑6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) in groups of up to four, with up to two batches running at a time. OpenAI bills requests to your API account.
- The API key and up to 1,500 title results stay in extension-only local storage. A failed request or a title still pending after 12 seconds leaves the original title in place.
