# Literal YouTube Titles

A Manifest V3 extension for desktop YouTube. Click **Rewrite title** below a video title to rewrite it using the first three minutes of captions when available. Hover over a rewritten title to see the original.

## Load unpacked

1. In Chrome 120 or later, open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder, which contains `manifest.json`.
3. Open the extension’s **Options** from its toolbar button or the extension details page. Enter an [OpenAI API key](https://platform.openai.com/api-keys) with API billing enabled, leave the rewrite buttons enabled, and click **Save settings**.
4. Reload an open YouTube tab after installing, then browse the feed.

Turn off **Show rewrite buttons on YouTube** in Options to remove the buttons and restore original titles in open YouTube tabs. **Clear title cache** discards saved results. Titles already on screen keep their current text until their tiles reload.

## How it works

- The extension adds buttons as tiles approach the viewport. A click starts the rewrite and keeps the original visible while it runs. It tries YouTube timedtext and Innertube with the configuration published on the public watch page. If captions are unavailable, it uses the description and chapters. YouTube’s private interfaces and tile markup can change.
- It sends the original title and the available excerpt or metadata to [GPT‑6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) in groups of up to four, with up to two batches running at a time. OpenAI bills requests to your API account.
- The API key and up to 1,500 title results stay in extension-only local storage. Cached results expire after 30 days. A failed request or a title still pending after 12 seconds leaves the original title in place.
