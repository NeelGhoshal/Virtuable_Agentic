import { loadExtensionSettings } from "../settings";

/**
 * Wake up the Render free-tier backend silently as soon as the user navigates to Google Meet.
 */
async function warmUpBackend(): Promise<void> {
  const settings = await loadExtensionSettings();
  const base = settings.backendUrl.trim().replace(/\/+$/, "");
  if (!base) return;
  try {
    await fetch(`${base}/health`, { method: "GET" });
  } catch {
    // Silent warm-up; content script handles user-facing status if offline
  }
}

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  const url = tab.url ?? "";
  if (
    changeInfo.status === "loading" &&
    (url.startsWith("https://meet.google.com/") ||
      url.startsWith("https://teams.microsoft.com/") ||
      url.startsWith("https://teams.live.com/"))
  ) {
    void warmUpBackend();
  }
});
