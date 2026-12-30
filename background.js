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
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const VIDEO_ID = /^[\w-]{11}$/;
const OPTIONS_URL = chrome.runtime.getURL("options.html");
const storage = chrome.storage.local;

const initialized = (async () => {
  await storage.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  const stored = await storage.get(["apiKey", "enabled", CACHE_KEY]);
  return {
    apiKey: stored.apiKey ?? "",
    enabled: stored.enabled !== false,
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

async function cacheResults(state, signal, batch, results) {
  if (!results.size) return;
  await serializeWrite(async () => {
    if (signal.aborted) return;
    const now = Date.now();
    const cache = Object.fromEntries(Object.entries(state.cache).filter(([, entry]) => entry.expires > now));
    for (const { id, originalTitle } of batch) {
      if (results.has(id)) cache[id] = { originalTitle, title: results.get(id), expires: now + CACHE_TTL_MS };
    }
    const ids = Object.keys(cache);
    if (ids.length > CACHE_LIMIT) {
      ids.sort((a, b) => cache[a].expires - cache[b].expires);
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
      results = await rewriteBatch(usable, apiKey, AbortSignal.any([signal, timeout]));
      await cacheResults(state, signal, batch, results).catch(() => {});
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
  if (typeof id !== "string" || !VIDEO_ID.test(id) ||
      typeof originalTitle !== "string" || !originalTitle.trim() || originalTitle.length > 500) return null;
  const state = await initialized;
  if (!state.enabled || !state.apiKey) return null;

  const cached = state.cache[id];
  if (cached?.originalTitle === originalTitle && cached.expires > Date.now()) {
    return isValidRewrite(cached.title) ? cached.title : null;
  }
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
    case "options-settings":
      return fromOptions ? { enabled: state.enabled, apiKey: state.apiKey } : {};
    case "save-settings":
      if (!fromOptions || typeof message.enabled !== "boolean" ||
          typeof message.apiKey !== "string" || message.apiKey.length > 512) return {};
      await serializeWrite(async () => {
        const { enabled } = message;
        const apiKey = message.apiKey.trim();
        if (state.enabled === enabled && state.apiKey === apiKey) return;
        await storage.set({ enabled, apiKey });
        Object.assign(state, { enabled, apiKey });
        invalidateJobs();
      });
      await refreshFeeds().catch(() => {});
      return { ok: true };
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

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage().catch(() => {}));
