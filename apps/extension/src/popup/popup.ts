import type { ByokConfig, CaptureMode, SttMode } from "@virtuable/protocol";
import { loadExtensionSettings, saveExtensionSettings } from "../settings";

const backendUrlEl = document.getElementById("backend-url") as HTMLInputElement;
const sttModeEl = document.getElementById("stt-mode") as HTMLSelectElement;
const captureModeEl = document.getElementById("capture-mode") as HTMLSelectElement;
const byokProviderEl = document.getElementById("byok-provider") as HTMLSelectElement;
const byokKeyEl = document.getElementById("byok-key") as HTMLInputElement;
const gesturesEnabledEl = document.getElementById("gestures-enabled") as HTMLInputElement;
const btnSave = document.getElementById("btn-save") as HTMLButtonElement;
const btnPtt = document.getElementById("btn-ptt") as HTMLButtonElement;
const btnSnap = document.getElementById("btn-snap") as HTMLButtonElement;
const statusEl = document.getElementById("status") as HTMLDivElement;

async function sendToActiveMeetTab(payload: unknown): Promise<boolean> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url ?? "";
  const supported =
    url.startsWith("https://meet.google.com/") ||
    url.startsWith("https://teams.microsoft.com/") ||
    url.startsWith("https://teams.live.com/");
  if (!tab?.id || !supported) {
    return false;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, payload);
    return true;
  } catch {
    return false;
  }
}

async function hydrate(): Promise<void> {
  const s = await loadExtensionSettings();
  backendUrlEl.value = s.backendUrl;
  sttModeEl.value = s.sttMode;
  captureModeEl.value = s.captureMode;
  byokProviderEl.value = s.byok?.provider ?? "";
  byokKeyEl.value = s.byok?.api_key ?? "";
  gesturesEnabledEl.checked = s.gesturesEnabled;
}

btnSave.addEventListener("click", async () => {
  const provider = byokProviderEl.value as ByokConfig["provider"] | "";
  const api_key = byokKeyEl.value.trim();
  const next = await saveExtensionSettings({
    backendUrl: backendUrlEl.value.trim() || "http://127.0.0.1:8000",
    sttMode: sttModeEl.value as SttMode,
    captureMode: captureModeEl.value as CaptureMode,
    gesturesEnabled: gesturesEnabledEl.checked,
    byok: provider ? { provider, api_key: api_key || undefined } : undefined,
  });

  const pushed = await sendToActiveMeetTab({
    type: "UPDATE_SETTINGS",
    settings: next,
  });
  statusEl.textContent = pushed
    ? "Saved and applied to active Google Meet tab."
    : "Saved. Open a Google Meet tab to activate.";
});

btnPtt.addEventListener("click", async () => {
  const pushed = await sendToActiveMeetTab({ type: "PUSH_TO_TALK" });
  statusEl.textContent = pushed
    ? "Toggled voice command listening."
    : "No active Google Meet tab detected.";
});

btnSnap.addEventListener("click", async () => {
  const pushed = await sendToActiveMeetTab({ type: "SNAP_GESTURE" });
  statusEl.textContent = pushed
    ? "Triggered manual VLM gesture check."
    : "No active Google Meet tab detected.";
});

void hydrate();
