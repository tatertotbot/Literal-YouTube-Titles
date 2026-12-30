const controls = document.querySelector("#controls");
const enabled = document.querySelector("#enabled");
const apiKey = document.querySelector("#api-key");
const status = document.querySelector("#status");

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

document.querySelector("#settings").addEventListener("submit", event => {
  event.preventDefault();
  run(async () => {
    const response = await chrome.runtime.sendMessage({
      type: "save-settings", enabled: enabled.checked, apiKey: apiKey.value
    });
    if (!response?.ok) throw new Error("Settings unavailable");
    apiKey.value = apiKey.value.trim();
    status.textContent = "Settings saved.";
  }, "Couldn’t save settings.");
});

document.querySelector("#clear-cache").addEventListener("click", () => {
  run(async () => {
    const response = await chrome.runtime.sendMessage({ type: "clear-cache" });
    if (!response?.ok) throw new Error("Cache unavailable");
    status.textContent = "Title cache cleared. Open feed titles stay as shown until YouTube reloads their tiles.";
  }, "Couldn’t clear the title cache.");
});

async function loadSettings() {
  try {
    const response = await chrome.runtime.sendMessage({ type: "options-settings" });
    if (typeof response?.enabled !== "boolean") throw new Error("Settings unavailable");
    enabled.checked = response.enabled;
    apiKey.value = response.apiKey;
    controls.disabled = false;
  } catch {
    status.textContent = "Couldn’t load settings. Reopen this page to try again.";
  }
}

loadSettings();
