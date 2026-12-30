(() => {
  const CONFIG = {
    selectors: {
      tiles: [
        "ytd-rich-item-renderer",
        "ytd-rich-grid-media",
        "ytd-video-renderer",
        "ytd-grid-video-renderer",
        "ytd-compact-video-renderer",
        "ytd-playlist-video-renderer",
        "ytd-reel-item-renderer",
        "yt-lockup-view-model",
        "ytm-shorts-lockup-view-model",
        "ytm-shorts-lockup-view-model-v2"
      ].join(", "),
      titles: [
        "#video-title-link #video-title",
        "a#video-title",
        "#video-title",
        ".yt-lockup-metadata-view-model__title .yt-core-attributed-string",
        ".yt-lockup-metadata-view-model__title",
        "yt-lockup-metadata-view-model h3 a",
        ".shortsLockupViewModelHostMetadataTitle",
        ".shortsLockupViewModelHostOutsideMetadataTitle",
        "a#video-title-link"
      ].join(", "),
      links: 'a[href*="/watch?"], a[href*="/shorts/"], a[href*="/live/"]',
      anchor: "a[href]",
      heading: "h1, h3, h4",
      watch: "ytd-watch-flexy",
      watchTitle: "ytd-watch-metadata #title h1, ytd-watch-metadata h1, #info h1",
      watchMetadata: "ytd-watch-metadata, #info",
      metadata: ":scope > .ytLockupMetadataViewModelMetadata",
      interactive: 'a, button, [role="link"], [role="button"]'
    },
    rootMargin: "120px 0px",
    timeoutMs: 12_000
  };

  const states = new Map();
  const pendingCache = [];
  let cacheScheduled = false;
  let active = false;
  let settingsRequest = 0;
  let navigating = false;

  function send(message) {
    // Reloading an unpacked extension can invalidate a running content script.
    return Promise.resolve().then(() => chrome.runtime.sendMessage(message)).catch(() => null);
  }

  function videoId(link) {
    if (!link) return null;
    try {
      const url = new URL(link.href ?? link, location.href);
      if (url.origin !== location.origin) return null;
      const id = url.pathname === "/watch"
        ? url.searchParams.get("v")
        : /^\/(?:shorts|live)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
      return /^[\w-]{11}$/.test(id ?? "") ? id : null;
    } catch {
      return null;
    }
  }

  function readWatch(watch) {
    if (navigating || location.pathname !== "/watch" || watch.hidden) return null;
    const id = videoId(location.href);
    const loadedId = watch.getAttribute("video-id");
    if (!id || (loadedId && loadedId !== id)) return null;
    const heading = watch.querySelector(CONFIG.selectors.watchTitle);
    const titleNode = heading?.querySelector("yt-formatted-string") ?? heading;
    const title = titleNode?.textContent.trim();
    return title ? { id, title, titleNode, link: null } : null;
  }

  function readTile(tile) {
    if (tile.matches(CONFIG.selectors.watch)) return readWatch(tile);
    const { tiles, titles, links, anchor } = CONFIG.selectors;
    for (const candidate of tile.querySelectorAll(titles)) {
      if (candidate.closest(tiles) !== tile) continue;
      // Prefer the dedicated label inside a title link when it exists.
      const titleNode = candidate.querySelector(titles) ?? candidate;
      const link = titleNode.closest(anchor) ?? titleNode.querySelector(links) ??
        [...tile.querySelectorAll(links)].find(element => element.closest(tiles) === tile);
      const id = videoId(link);
      const title = titleNode.textContent.trim();
      if (id && title) return { id, title, titleNode, link };
    }
    return null;
  }

  function buttonPosition(state) {
    const { heading, metadata, interactive } = CONFIG.selectors;
    const titleHeading = state.titleNode.closest(heading);
    let position = state.tile.contains(titleHeading) ? titleHeading : state.titleNode;
    // A title or even a whole card can be wrapped in a link.
    for (let parent = position; parent && parent !== state.tile; parent = parent.parentElement) {
      if (parent.matches(interactive)) position = parent;
    }
    position = position.parentElement?.querySelector(metadata) ?? position;
    return position.parentElement?.closest(interactive) ? null : position;
  }

  function showButton(state) {
    const position = buttonPosition(state);
    if (!position) {
      state.button?.remove();
      return;
    }
    if (!state.button) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "literal-yt-rewrite";
      button.textContent = "Rewrite title";
      button.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        request(state);
      });
      state.button = button;
      queueCachedTitle(state);
    }
    if (position.nextElementSibling !== state.button) position.after(state.button);
  }

  function queueCachedTitle(state) {
    pendingCache.push(state);
    if (cacheScheduled) return;
    cacheScheduled = true;
    queueMicrotask(restoreCachedTitles);
  }

  async function restoreCachedTitles() {
    cacheScheduled = false;
    const queued = pendingCache.splice(0);
    for (let start = 0; start < queued.length; start += 64) {
      const batch = queued.slice(start, start + 64).filter(state => states.get(state.tile) === state);
      if (!batch.length) continue;
      const items = batch.map(({ id, title }) => ({ id, originalTitle: title }));
      const response = await send({ type: "cached-titles", items });
      response?.titles?.forEach((title, index) => {
        if (typeof title !== "string") return;
        const state = batch[index];
        reconcile(state.tile);
        if (states.get(state.tile) === state && state.timer === undefined && !state.displayed) {
          showRewrite(state, title);
        }
      });
    }
  }

  function restore(state) {
    clearTimeout(state.timer);
    state.button?.remove();
    nearViewport.unobserve(state.tile);
    for (const { node, original, written } of state.textEdits ?? []) {
      if (state.titleNode.contains(node) && node.data === written) node.data = original;
    }
    for (const { node, name, original, written } of state.attributeEdits ?? []) {
      if (node.getAttribute(name) !== written) continue;
      if (original === null) node.removeAttribute(name);
      else node.setAttribute(name, original);
    }
    states.delete(state.tile);
  }

  function applyTitle(state, title) {
    const walker = document.createTreeWalker(state.titleNode, NodeFilter.SHOW_TEXT);
    state.textEdits = [];
    state.attributeEdits = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.data.trim()) continue;
      const written = state.textEdits.length ? "" : title;
      state.textEdits.push({ node, original: node.data, written });
      node.data = written;
    }
    state.displayed = title;

    function setAttribute(node, name, written) {
      const original = node.getAttribute(name);
      if (original === written) return;
      state.attributeEdits.push({ node, name, original, written });
      node.setAttribute(name, written);
    }

    setAttribute(state.titleNode, "title", state.title);
    const label = state.link?.getAttribute("aria-label");
    if (label?.startsWith(state.title)) {
      setAttribute(state.link, "aria-label", title + label.slice(state.title.length));
    }
  }

  function showRewrite(state, title) {
    if (title === state.title) return;
    applyTitle(state, title);
    state.button.textContent = "Title rewritten";
    state.button.setAttribute("aria-disabled", "true");
  }

  function reconcile(tile) {
    const previous = states.get(tile);
    if (!tile.isConnected || !active) {
      if (previous) restore(previous);
      return;
    }

    let current = readTile(tile);
    if (previous && current?.id === previous.id && current.titleNode === previous.titleNode &&
        current.link === previous.link && current.title === (previous.displayed ?? previous.title)) {
      if (previous.button) showButton(previous);
      return;
    }
    if (previous) {
      restore(previous);
      current = readTile(tile);
    }
    if (!current) return;

    const state = { ...current, tile };
    states.set(tile, state);
    if (tile.matches(CONFIG.selectors.watch)) showButton(state);
    else nearViewport.observe(tile);
  }

  async function request(state) {
    reconcile(state.tile);
    if (states.get(state.tile) !== state || state.timer !== undefined || state.displayed) return;

    const button = state.button;
    button.textContent = "Rewriting…";
    button.setAttribute("aria-disabled", "true");
    function resetButton() {
      clearTimeout(state.timer);
      state.timer = undefined;
      button.textContent = "Rewrite title";
      button.removeAttribute("aria-disabled");
    }
    const timer = setTimeout(resetButton, CONFIG.timeoutMs);
    state.timer = timer;

    const { title } = await send({
      type: "rewrite", id: state.id, originalTitle: state.title
    }) ?? {};
    reconcile(state.tile);
    if (states.get(state.tile) !== state || state.timer !== timer) return;
    resetButton();
    if (typeof title === "string") showRewrite(state, title);
  }

  const nearViewport = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const state = states.get(entry.target);
      if (state) showButton(state);
      if (state?.button) nearViewport.unobserve(entry.target);
    }
  }, { rootMargin: CONFIG.rootMargin });

  function scanWatch() {
    for (const watch of document.querySelectorAll(CONFIG.selectors.watch)) reconcile(watch);
  }

  function scan() {
    for (const tile of states.keys()) {
      if (!tile.isConnected) restore(states.get(tile));
    }
    for (const tile of document.querySelectorAll(CONFIG.selectors.tiles)) reconcile(tile);
    scanWatch();
  }

  const mutations = new MutationObserver(records => {
    if (!active) return;
    const candidates = new Set();
    let removedNodes = false;
    const { tiles, watch, watchMetadata } = CONFIG.selectors;
    let watchChanged = false;
    for (const record of records) {
      const target = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
      watchChanged ||= Boolean(target?.matches(watch) || target?.closest(watchMetadata));
      // Nested renderer changes can affect the outer tile's fallback link.
      for (let element = target?.closest(tiles); element; element = element.parentElement?.closest(tiles)) {
        candidates.add(element);
      }
      for (const node of record.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        watchChanged ||= Boolean(node.matches(watch) || node.querySelector(watch));
        if (node.matches(tiles)) candidates.add(node);
        for (const tile of node.querySelectorAll(tiles)) candidates.add(tile);
      }
      removedNodes ||= [...record.removedNodes].some(node => node.nodeType === Node.ELEMENT_NODE);
    }
    if (removedNodes) {
      for (const [tile, state] of states) {
        if (!tile.isConnected) restore(state);
      }
    }
    for (const tile of candidates) reconcile(tile);
    if (watchChanged) scanWatch();
  });

  async function syncSettings() {
    const version = ++settingsRequest;
    const settings = await send({ type: "feed-settings" });
    if (version !== settingsRequest) return;
    active = settings?.active === true;
    if (!active) {
      for (const state of states.values()) restore(state);
      return;
    }
    scan();
  }

  mutations.observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["href", "video-id", "hidden"] });
  document.addEventListener("yt-navigate-start", () => {
    navigating = true;
    if (active) scanWatch();
  });
  document.addEventListener("yt-navigate-finish", () => {
    navigating = false;
    if (active) scan();
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type === "settings-changed") syncSettings();
    if (message?.type === "popup-theme") {
      const dark = document.documentElement.matches('html[dark]:not([dark="false"])');
      respond({ theme: dark ? "dark" : "light" });
    }
  });
  syncSettings();
})();
