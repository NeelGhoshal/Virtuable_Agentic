import type { ByokConfig, CaptureMode, SttMode, VerbosityLevel } from "@virtuable/protocol";

export interface ExtensionSettings {
  backendUrl: string;
  gesturesEnabled: boolean;
  captureMode: CaptureMode;
  sttMode: SttMode;
  verbosity: VerbosityLevel;
  byok?: ByokConfig;
}

export const DEFAULT_EXTENSION_SETTINGS: ExtensionSettings = {
  backendUrl: "http://127.0.0.1:8000",
  gesturesEnabled: false,
  captureMode: "single",
  sttMode: "web_speech",
  verbosity: "balanced",
};

const STORAGE_KEY = "virtuable_ext_settings_v1";

export async function loadExtensionSettings(): Promise<ExtensionSettings> {
  return new Promise((resolve) => {
    chrome.storage.local.get(STORAGE_KEY, (data) => {
      const saved = data[STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
      resolve({ ...DEFAULT_EXTENSION_SETTINGS, ...(saved ?? {}) });
    });
  });
}

export async function saveExtensionSettings(
  patch: Partial<ExtensionSettings>
): Promise<ExtensionSettings> {
  const current = await loadExtensionSettings();
  const next: ExtensionSettings = { ...current, ...patch };
  return new Promise((resolve) => {
    chrome.storage.local.set({ [STORAGE_KEY]: next }, () => resolve(next));
  });
}
