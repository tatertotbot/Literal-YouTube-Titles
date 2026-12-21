const YOUTUBE = "https://www.youtube.com";
const PREVIEW_MS = 180_000;
const MAX_TEXT = 4500;

async function youtubeRequest(path, signal, body) {
  const response = await fetch(new URL(path, YOUTUBE), {
    signal,
    credentials: "omit",
    redirect: "error",
    ...(body && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    })
  });
  if (!response.ok) throw new Error("YouTube request failed");
  return response;
}

function readObject(html, marker) {
  const match = marker.exec(html);
  if (!match) return null;
  const start = match.index + match[0].length - 1;
  let depth = 0;
  let quoted = false;
  for (let i = start; i < html.length; i++) {
    const char = html[i];
    if (quoted) {
      if (char === "\\") i++;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}" && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function configValue(html, key) {
  const match = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(html);
  return match ? JSON.parse(match[1]) : "";
}

function* fields(root, key) {
  const stack = [root];
  while (stack.length) {
    const value = stack.pop();
    if (!value || typeof value !== "object") continue;
    if (Object.hasOwn(value, key)) yield value[key];
    const children = Object.values(value);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
}

function renderedText(value) {
  return value?.simpleText ?? value?.content ?? value?.runs?.map(run => run.text ?? "").join("") ?? "";
}

function clip(text) {
  const clean = text.trim();
  if (clean.length <= MAX_TEXT) return clean;
  const boundary = clean.lastIndexOf(" ", MAX_TEXT);
  return clean.slice(0, boundary > MAX_TEXT - 200 ? boundary : MAX_TEXT);
}

function openingLines(segments) {
  const lines = [];
  for (const [time, text] of segments) {
    if (time == null || time === "" || !Number.isFinite(Number(time)) || Number(time) >= PREVIEW_MS) continue;
    const line = text.replace(/\s+/g, " ").trim();
    if (line && line !== lines.at(-1)) lines.push(line);
  }
  return clip(lines.join(" "));
}

async function timedtext(player, signal) {
  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  const audioLanguage = player?.microformat?.playerMicroformatRenderer?.audioLanguage;
  // Prefer the video's language, then human-written captions within that language.
  const rank = track => (track.languageCode === audioLanguage ? 2 : 0) + (track.kind !== "asr" ? 1 : 0);
  const sorted = [...tracks].sort((a, b) => rank(b) - rank(a));
  for (const track of sorted.slice(0, 2)) {
    const result = await attempt(async () => {
      const url = new URL(track.baseUrl, YOUTUBE);
      if (url.origin !== YOUTUBE || url.pathname !== "/api/timedtext") return "";
      url.searchParams.set("fmt", "json3");
      const response = await youtubeRequest(url, signal);
      const { events = [] } = await response.json();
      return openingLines(events.map(event => [
        event.tStartMs,
        event.segs?.map(segment => segment.utf8 ?? "").join("") ?? ""
      ]));
    });
    if (result) return result;
  }
  return "";
}

async function innertube(endpoint, html, context, payload, signal) {
  const key = configValue(html, "INNERTUBE_API_KEY");
  const path = new URL(`/youtubei/v1/${endpoint}`, YOUTUBE);
  if (key) path.searchParams.set("key", key);
  const response = await youtubeRequest(path, signal, { context, ...payload });
  return response.json();
}

async function transcriptEndpoint(html, data, context, signal) {
  if (!context) return "";
  const panels = data?.engagementPanels ?? data;
  const params = Array.from(fields(panels, "getTranscriptEndpoint")).find(endpoint => endpoint?.params)?.params;
  const continuation = params ? null : Array.from(fields(panels, "continuationCommand"))
    .find(command => command?.request === "CONTINUATION_REQUEST_TYPE_TRANSCRIPT")?.token;
  if (!params && !continuation) return "";
  const result = await innertube("get_transcript", html, context, params ? { params } : { continuation }, signal);
  const segments = [
    ...fields(result, "transcriptSegmentRenderer"),
    ...fields(result, "transcriptSegmentViewModel")
  ];
  return openingLines(segments.map(segment => [
    segment?.startMs ?? segment?.startMillis,
    renderedText(segment?.snippet) || renderedText(segment?.text)
  ]));
}

async function innertubePlayer(html, context, videoId, signal) {
  if (!context) return null;
  const player = await innertube("player", html, context, { videoId }, signal);
  return player?.videoDetails?.videoId === videoId ? player : null;
}

async function attempt(task) {
  try {
    return await task();
  } catch {
    return null;
  }
}

export async function getVideoEvidence(videoId, signal) {
  const response = await youtubeRequest(`/watch?v=${encodeURIComponent(videoId)}`, signal);
  const html = await response.text();
  let player = readObject(html, /(?:\bytInitialPlayerResponse|\["ytInitialPlayerResponse"\])\s*=\s*\{/);
  if (player?.videoDetails?.videoId !== videoId) player = null;
  const context = readObject(html, /"INNERTUBE_CONTEXT"\s*:\s*\{/);
  const data = readObject(html, /(?:\bytInitialData|\["ytInitialData"\])\s*=\s*\{/);

  let transcript = await timedtext(player, signal);
  if (!transcript) transcript = await attempt(() => transcriptEndpoint(html, data, context, signal));
  if (!transcript && !player?.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length) {
    const innerPlayer = await attempt(() => innertubePlayer(html, context, videoId, signal));
    transcript = await timedtext(innerPlayer, signal);
    player ??= innerPlayer;
  }
  if (transcript) return { source: "opening transcript", text: transcript };

  const descriptionRenderer = fields(data?.contents, "expandableVideoDescriptionBodyRenderer").next().value;
  const description = player?.videoDetails?.shortDescription?.trim() ||
    renderedText(descriptionRenderer?.attributedDescriptionBodyText).trim();
  // Chapters are embedded in the watch data, or can be plain timestamped description lines.
  const chapters = new Set();
  for (const chapter of fields(data, "chapterRenderer")) {
    const title = renderedText(chapter?.title).trim();
    if (title) chapters.add(title);
  }
  for (const chapter of fields(data?.engagementPanels, "macroMarkersListItemRenderer")) {
    const title = renderedText(chapter?.title).trim();
    if (title) chapters.add(title);
  }
  for (const line of description.split("\n")) {
    if (/^\s*(?:\d{1,3}:)?\d{1,2}:\d{2}\s+\S/.test(line)) chapters.add(line.trim());
  }
  const chapterText = [...chapters].join("\n");
  const text = clip([
    description && `Description:\n${description.slice(0, chapterText ? 3000 : MAX_TEXT)}`,
    chapterText && `Chapters:\n${chapterText}`
  ].filter(Boolean).join("\n\n"));
  return text ? { source: "description and chapters", text } : null;
}
