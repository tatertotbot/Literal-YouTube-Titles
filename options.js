const controls = document.querySelector("#controls");
const enabled = document.querySelector("#enabled");
const toggleHint = document.querySelector("#toggle-hint");
const apiKey = document.querySelector("#api-key");
const cacheDays = document.querySelector("#cache-days");
const status = document.querySelector("#status");

function updateToggleHint(hasKey) {
  toggleHint.hidden = !enabled.checked || hasKey;
  if (toggleHint.hidden) enabled.removeAttribute("aria-describedby");
  else enabled.setAttribute("aria-describedby", toggleHint.id);
}

async function run(task, fallback) {
  controls.disabled = true;
  status.textContent = "";
  try {
    await task();
  } catch {
    status.textContent = fallback;
  } finally {
    controls.disabled = false;
  }
}

enabled.addEventListener("change", () => {
  const nextEnabled = enabled.checked;
  run(async () => {
    try {
      const response = await chrome.runtime.sendMessage({ type: "set-enabled", enabled: nextEnabled });
      if (!response?.ok) throw new Error("Settings unavailable");
      updateToggleHint(response.active);
    } catch (error) {
      enabled.checked = !nextEnabled;
      throw error;
    }
  }, "Couldn’t update the switch.");
});

document.querySelector("#settings").addEventListener("submit", event => {
  event.preventDefault();
  run(async () => {
    const response = await chrome.runtime.sendMessage({
      type: "save-settings", apiKey: apiKey.value, cacheDays: cacheDays.valueAsNumber
    });
    if (!response?.ok) throw new Error("Settings unavailable");
    apiKey.value = apiKey.value.trim();
    updateToggleHint(Boolean(apiKey.value));
    status.textContent = "Settings saved.";
  }, "Couldn’t save settings.");
});

document.querySelector("#clear-cache").addEventListener("click", () => {
  run(async () => {
    const response = await chrome.runtime.sendMessage({ type: "clear-cache" });
    if (!response?.ok) throw new Error("Cache unavailable");
    status.textContent = "Title cache cleared. Rewritten titles stay visible until YouTube reloads them.";
  }, "Couldn’t clear the title cache.");
});

async function loadSettings() {
  try {
    const response = await chrome.runtime.sendMessage({ type: "options-settings" });
    if (typeof response?.enabled !== "boolean") throw new Error("Settings unavailable");
    enabled.checked = response.enabled;
    apiKey.value = response.apiKey;
    cacheDays.value = response.cacheDays;
    updateToggleHint(Boolean(response.apiKey));
    controls.disabled = false;
  } catch {
    status.textContent = "Couldn’t load settings. Reopen the popup to try again.";
  }
}

const systemTheme = matchMedia("(prefers-color-scheme: dark)");
let youtubeTheme;
function applyTheme() {
  document.documentElement.dataset.theme = youtubeTheme ?? (systemTheme.matches ? "dark" : "light");
}
systemTheme.addEventListener("change", applyTheme);
applyTheme();

async function loadTheme() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url?.startsWith("https://www.youtube.com/")) return;
    const { theme } = await chrome.tabs.sendMessage(tab.id, { type: "popup-theme" });
    if (theme === "dark" || theme === "light") {
      youtubeTheme = theme;
      applyTheme();
    }
  } catch {
    // Keep the system appearance when there is no YouTube content script.
  }
}

loadTheme();
loadSettings();
