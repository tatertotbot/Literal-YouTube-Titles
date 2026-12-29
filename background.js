import { getVideoEvidence } from "./transcript.js";
import { isValidRewrite, rewriteBatch } from "./llm.js";

const BATCH_SIZE = 4;
const BATCH_DELAY_MS = 100;
const MAX_BATCHES = 2;
const MAX_JOBS = 32;
const JOB_MS = 11_000;
const TRANSCRIPT_MS = 5_500;
const LLM_MS = 6_500;
const CACHE_KEY = "titleCacheV1";
const CACHE_LIMIT = 1500;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CACHE_DAYS = 30;
const MAX_CACHE_DAYS = 3650;
const VIDEO_ID = /^[\w-]{11}$/;
const OPTIONS_URL = chrome.runtime.getURL("options.html");
const storage = chrome.storage.local;

const initialized = (async () => {
  await storage.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  const stored = await storage.get(["apiKey", "enabled", "cacheDays", CACHE_KEY]);
  return {
    apiKey: stored.apiKey ?? "",
    enabled: stored.enabled !== false,
    cacheDays: validCacheDays(stored.cacheDays) ? stored.cacheDays : DEFAULT_CACHE_DAYS,
    cache: stored[CACHE_KEY] ?? {}
  };
})();
initialized.catch(() => {});

let writes = Promise.resolve();
let generation = new AbortController();
const jobs = new Map();
let queue = [];
let timer;
let activeBatches = 0;

function serializeWrite(task) {
  const write = writes.then(task);
  writes = write.catch(() => {});
  return write;
}

function finish(job, title = null) {
  if (jobs.get(job.id) === job) jobs.delete(job.id);
  job.resolve(title);
}

function invalidateJobs() {
  generation.abort();
  generation = new AbortController();
  clearTimeout(timer);
  timer = undefined;
  queue = [];
  for (const job of jobs.values()) finish(job);
}

function validCacheDays(days) {
  return Number.isInteger(days) && days >= 1 && days <= MAX_CACHE_DAYS;
}

function savedAt(entry) {
  return entry?.savedAt ?? (entry?.expires - DEFAULT_CACHE_DAYS * DAY_MS);
}

function isFresh(entry, days, now) {
  const time = savedAt(entry);
  return Number.isFinite(time) && time + days * DAY_MS > now;
}

function validTitleRequest(item) {
  return typeof item?.id === "string" && VIDEO_ID.test(item.id) &&
    typeof item.originalTitle === "string" && item.originalTitle.trim() && item.originalTitle.length <= 500;
}

function cachedResult(state, item, now) {
  const entry = state.cache[item.id];
  if (entry?.originalTitle !== item.originalTitle || !isFresh(entry, state.cacheDays, now)) return undefined;
  if (entry.title === null || isValidRewrite(entry.title)) return entry.title;
  return undefined;
}

function freshCache(cache, days, now) {
  return Object.fromEntries(Object.entries(cache).filter(([, entry]) => isFresh(entry, days, now)));
}

async function cacheResults(state, signal, batch, results) {
  if (!results.size) return;
  await serializeWrite(async () => {
    if (signal.aborted) return;
    const now = Date.now();
    const cache = freshCache(state.cache, state.cacheDays, now);
    for (const { id, originalTitle } of batch) {
      if (results.has(id)) cache[id] = { originalTitle, title: results.get(id), savedAt: now };
    }
    const ids = Object.keys(cache);
    if (ids.length > CACHE_LIMIT) {
      ids.sort((a, b) => savedAt(cache[a]) - savedAt(cache[b]));
      for (const id of ids.slice(0, ids.length - CACHE_LIMIT)) delete cache[id];
    }
    await storage.set({ [CACHE_KEY]: cache });
    state.cache = cache;
  });
}

async function processBatch(batch, signal) {
  let results = new Map();
  try {
    const state = await initialized;
    if (!state.enabled || !state.apiKey || signal.aborted) return;
    const apiKey = state.apiKey;
    const evidence = await Promise.all(batch.map(async ({ id, originalTitle }) => {
      try {
        const data = await getVideoEvidence(id, AbortSignal.any([signal, AbortSignal.timeout(TRANSCRIPT_MS)]));
        return data ? { id, originalTitle, ...data } : null;
      } catch {
        return null;
      }
    }));
    const now = Date.now();
    const usable = evidence.filter((item, index) => item && batch[index].deadline > now + 350);
    if (usable.length && !signal.aborted) {
      const latestDeadline = Math.max(...batch.map(job => job.deadline));
      const timeout = AbortSignal.timeout(Math.min(LLM_MS, latestDeadline - now));
      const rewritten = await rewriteBatch(usable, apiKey, AbortSignal.any([signal, timeout]));
      await cacheResults(state, signal, batch, rewritten);
      results = rewritten;
    }
  } catch {
    // The feed keeps the original title on network, quota, or model errors.
  } finally {
    for (const job of batch) finish(job, signal.aborted ? null : results.get(job.id));
  }
}

function scheduleBatch() {
  if (timer !== undefined || activeBatches >= MAX_BATCHES || !queue.length) return;
  timer = setTimeout(() => {
    timer = undefined;
    const now = Date.now();
    const batch = queue.splice(0, BATCH_SIZE).filter(job => {
      if (job.deadline > now + 350) return true;
      finish(job);
      return false;
    });
    if (batch.length) {
      activeBatches++;
      processBatch(batch, generation.signal).finally(() => {
        activeBatches--;
        scheduleBatch();
      });
    }
    scheduleBatch();
  }, queue.length >= BATCH_SIZE ? 0 : BATCH_DELAY_MS);
}

async function requestTitle(message) {
  const { id, originalTitle } = message;
  if (!validTitleRequest(message)) return null;
  const state = await initialized;
  if (!state.enabled || !state.apiKey) return null;

  const cached = cachedResult(state, message, Date.now());
  if (cached !== undefined) return cached;
  const existing = jobs.get(id);
  if (existing) return existing.originalTitle === originalTitle ? existing.promise : null;
  if (jobs.size >= MAX_JOBS) return null;

  const job = { id, originalTitle, deadline: Date.now() + JOB_MS };
  job.promise = new Promise(resolve => { job.resolve = resolve; });
  jobs.set(id, job);
  queue.push(job);
  scheduleBatch();
  return job.promise;
}

async function refreshFeeds() {
  const tabs = await chrome.tabs.query({ url: "https://www.youtube.com/*" });
  await Promise.allSettled(tabs.map(tab => chrome.tabs.sendMessage(tab.id, { type: "settings-changed" })));
}

async function handleMessage(message, fromOptions) {
  const state = await initialized;
  switch (message.type) {
    case "feed-settings":
      return { active: state.enabled && Boolean(state.apiKey) };
    case "rewrite":
      return { title: await requestTitle(message) };
    case "cached-titles": {
      if (!state.enabled || !state.apiKey || !Array.isArray(message.items) || message.items.length > 64) return {};
      const now = Date.now();
      return {
        titles: message.items.map(item => validTitleRequest(item) ? cachedResult(state, item, now) ?? null : null)
      };
    }
    case "options-settings":
      return fromOptions ? { enabled: state.enabled, apiKey: state.apiKey, cacheDays: state.cacheDays } : {};
    case "set-enabled":
    case "save-settings": {
      const changingSwitch = message.type === "set-enabled";
      if (!fromOptions || (changingSwitch
        ? typeof message.enabled !== "boolean"
        : typeof message.apiKey !== "string" || message.apiKey.length > 512 || !validCacheDays(message.cacheDays))) return {};
      await serializeWrite(async () => {
        const enabled = changingSwitch ? message.enabled : state.enabled;
        const apiKey = changingSwitch ? state.apiKey : message.apiKey.trim();
        const cacheDays = changingSwitch ? state.cacheDays : message.cacheDays;
        const accessChanged = state.enabled !== enabled || state.apiKey !== apiKey;
        const durationChanged = state.cacheDays !== cacheDays;
        if (!accessChanged && !durationChanged) return;
        const cache = durationChanged
          ? freshCache(state.cache, Math.min(state.cacheDays, cacheDays), Date.now())
          : state.cache;
        await storage.set({ enabled, apiKey, cacheDays, ...(durationChanged && { [CACHE_KEY]: cache }) });
        Object.assign(state, { enabled, apiKey, cacheDays, cache });
        if (accessChanged) invalidateJobs();
      });
      await refreshFeeds().catch(() => {});
      return { ok: true, active: state.enabled && Boolean(state.apiKey) };
    }
    case "clear-cache":
      if (!fromOptions) return {};
      await serializeWrite(async () => {
        await storage.remove(CACHE_KEY);
        state.cache = {};
        invalidateJobs();
      });
      return { ok: true };
    default:
      return {};
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || sender.id !== chrome.runtime.id) return;
  const fromOptions = sender.url === OPTIONS_URL;
  const fromFeed = sender.frameId === 0 && sender.url?.startsWith("https://www.youtube.com/");
  if (!fromOptions && !fromFeed) return;
  handleMessage(message, fromOptions).then(respond, () => respond({}));
  return true;
});
