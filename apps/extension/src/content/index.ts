import { VirtuableController } from "@virtuable/core";
import { loadExtensionSettings, type ExtensionSettings } from "../settings";
import { GoogleMeetAdapter } from "./meetAdapter";
import { MicrosoftTeamsAdapter } from "./teamsAdapter";

let controller: VirtuableController | null = null;
let adapter: GoogleMeetAdapter | MicrosoftTeamsAdapter | null = null;
let hiddenVideo: HTMLVideoElement | null = null;
let mediaStream: MediaStream | null = null;

async function startCameraForGate(settings: ExtensionSettings): Promise<void> {
  if (!controller || mediaStream) return;
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 12 } },
      audio: false,
    });
    hiddenVideo = document.createElement("video");
    hiddenVideo.muted = true;
    hiddenVideo.playsInline = true;
    hiddenVideo.style.cssText =
      "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;bottom:0;right:0;";
    hiddenVideo.srcObject = mediaStream;
    document.body.appendChild(hiddenVideo);
    await hiddenVideo.play();
    controller.attachWebcam(hiddenVideo, { captureMode: settings.captureMode });
    controller.aria.announce("Virtuable gesture detection enabled.", "polite");
  } catch (err) {
    controller.aria.announce(
      `Virtuable could not access webcam: ${err instanceof Error ? err.message : "denied"}`,
      "assertive"
    );
  }
}

function stopCameraForGate(): void {
  controller?.detachWebcam();
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
  if (hiddenVideo && hiddenVideo.parentNode) {
    hiddenVideo.parentNode.removeChild(hiddenVideo);
    hiddenVideo = null;
  }
}

async function init(): Promise<void> {
  const settings = await loadExtensionSettings();
  const isTeams = window.location.hostname.includes("teams.");
  adapter = isTeams ? new MicrosoftTeamsAdapter() : new GoogleMeetAdapter();
  const platformLabel = isTeams ? "Microsoft Teams" : "Google Meet";

  controller = new VirtuableController({
    adapter,
    backendUrl: settings.backendUrl,
    verbosity: settings.verbosity,
    sttMode: settings.sttMode,
    byok: settings.byok,
  });

  controller.start(true);

  setTimeout(() => {
    if (!adapter || !controller) return;
    const check = adapter.selfCheck();
    if (check.ready.length > 0) {
      const msg =
        check.missing.length > 0
          ? `Virtuable ready on ${platformLabel}. Controls bound: ${check.ready.join(", ")}. Unavailable: ${check.missing.join(", ")}.`
          : `Virtuable ready on ${platformLabel}. All controls bound.`;
      controller.aria.announce(msg, "polite");
    }
  }, 2500);

  if (settings.gesturesEnabled) {
    await startCameraForGate(settings);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!controller) {
    sendResponse({ ok: false, reason: "not_initialized" });
    return;
  }

  if (message?.type === "UPDATE_SETTINGS") {
    const next = message.settings as ExtensionSettings;
    controller.setCaptureMode(next.captureMode);
    controller.setSttMode(next.sttMode);
    controller.setByok(next.byok);
    if (next.gesturesEnabled) {
      void startCameraForGate(next);
    } else {
      stopCameraForGate();
    }
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "PUSH_TO_TALK") {
    void controller.togglePushToTalk();
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "SNAP_GESTURE") {
    controller.triggerManualGestureCheck();
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "GET_STATUS") {
    sendResponse({
      ok: true,
      connectionStatus: controller.client.getStatus(),
      meetingState: adapter?.getState() ?? null,
      cameraActive: Boolean(mediaStream),
    });
  }
});

void init();
