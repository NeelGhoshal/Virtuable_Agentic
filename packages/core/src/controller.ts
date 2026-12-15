import type {
  ByokConfig,
  CalibrationExample,
  CaptureMode,
  GestureClassification,
  HandPosition,
  MeetingState,
  VerbosityLevel,
} from "@virtuable/protocol";
import type { MeetingAdapter } from "./adapter.js";
import { AriaAnnouncer, type AriaAnnouncement } from "./aria.js";
import { AudioFeedbackEngine } from "./audio.js";
import { VirtuableSessionClient, type ConnectionStatus } from "./client.js";
import {
  WebcamMotionGate,
  type CapturedGesturePayload,
  type GateStepResult,
  type MotionGateConfig,
} from "./motionGate.js";
import { KeyboardShortcutManager } from "./shortcuts.js";

export interface PendingConfirmation {
  id: string;
  description: string;
  requiresGesture: boolean;
  expiresAtMs: number;
  onConfirm: () => Promise<void>;
}

export interface ControllerCallbacks {
  onConnectionStatus?: (status: ConnectionStatus, detail?: string) => void;
  onSessionReady?: (info: { active_provider: string; active_model: string }) => void;
  onGateStep?: (step: GateStepResult) => void;
  onCaptureSent?: (payload: CapturedGesturePayload) => void;
  onGestureClassified?: (result: GestureClassification, executed: boolean) => void;
  onStateChange?: (state: MeetingState) => void;
  onAnnouncement?: (announcement: AriaAnnouncement) => void;
  onPushToTalk?: () => void;
  onError?: (code: string, message: string) => void;
}

export interface VirtuableControllerOptions {
  adapter: MeetingAdapter;
  backendUrl: string;
  confidenceThreshold?: number;
  verbosity?: VerbosityLevel;
  byok?: ByokConfig;
  motionGateConfig?: Partial<MotionGateConfig>;
  callbacks?: ControllerCallbacks;
}

export class VirtuableController {
  public readonly aria: AriaAnnouncer;
  public readonly audio: AudioFeedbackEngine;
  public readonly client: VirtuableSessionClient;

  private readonly adapter: MeetingAdapter;
  private readonly confidenceThreshold: number;
  private readonly callbacks: ControllerCallbacks;
  private readonly shortcuts: KeyboardShortcutManager;
  private readonly unsubscribeAdapter: () => void;
  private readonly unsubscribeAria: () => void;

  private motionGate: WebcamMotionGate | null = null;
  private pendingConfirmation: PendingConfirmation | null = null;
  private inFlightRequestId: string | null = null;

  constructor(options: VirtuableControllerOptions) {
    this.adapter = options.adapter;
    this.confidenceThreshold = options.confidenceThreshold ?? 0.85;
    this.callbacks = options.callbacks ?? {};

    this.aria = new AriaAnnouncer();
    this.audio = new AudioFeedbackEngine();

    this.unsubscribeAria = this.aria.onAnnounce((a) => {
      this.callbacks.onAnnouncement?.(a);
    });

    this.client = new VirtuableSessionClient({
      backendUrl: options.backendUrl,
      platform: options.adapter.platform,
      verbosity: options.verbosity ?? "balanced",
      byok: options.byok,
      onStatusChange: (status, detail) => {
        this.callbacks.onConnectionStatus?.(status, detail);
      },
      onSessionReady: (info) => {
        this.callbacks.onSessionReady?.(info);
        this.client.sendMeetingState(this.adapter.getState());
        this.aria.announce(
          `Virtuable connected using ${info.active_provider}. Gesture detection and keyboard shortcuts ready.`,
          "polite"
        );
      },
      onGestureResult: (requestId, result) => {
        if (this.inFlightRequestId === requestId) {
          this.inFlightRequestId = null;
        }
        void this.handleGestureResult(result);
      },
      onAriaAnnounce: (priority, text) => {
        this.aria.announce(text, priority);
      },
      onError: (code, message) => {
        this.inFlightRequestId = null;
        this.audio.play("error");
        this.callbacks.onError?.(code, message);
      },
    });

    this.unsubscribeAdapter = this.adapter.subscribe({
      onStateChange: (state) => {
        this.client.sendMeetingState(state);
        this.callbacks.onStateChange?.(state);
      },
      onCaption: (caption) => {
        this.client.sendCaption(caption);
      },
      onChatMessage: (message) => {
        this.client.sendChatEvent(message);
      },
    });

    this.shortcuts = new KeyboardShortcutManager({
      onToggleMute: () => void this.executeToggleMute("keyboard"),
      onToggleHand: () => void this.executeToggleHand("keyboard"),
      onManualGestureSnap: () => this.triggerManualGestureCheck(),
      onConfirm: () => void this.confirmPending("keyboard"),
      onCancelOrSilence: () => this.cancelPendingOrSilence(),
    });
  }

  public start(attachShortcuts = true): void {
    if (attachShortcuts && typeof window !== "undefined") {
      this.shortcuts.attach(window);
    }
    void this.client.connect();
  }

  public attachWebcam(video: HTMLVideoElement, config?: Partial<MotionGateConfig>): void {
    if (this.motionGate) {
      this.motionGate.stop();
    }
    this.motionGate = new WebcamMotionGate({
      video,
      config,
      onStep: (step) => this.callbacks.onGateStep?.(step),
      onCapture: (payload) => this.submitGesturePayload(payload),
    });
    this.motionGate.start();
  }

  public detachWebcam(): void {
    if (this.motionGate) {
      this.motionGate.stop();
      this.motionGate = null;
    }
  }

  public setCaptureMode(mode: CaptureMode): void {
    this.motionGate?.updateConfig({ captureMode: mode });
  }

  public setByok(byok?: ByokConfig): void {
    this.client.setByok(byok);
  }

  public setCalibrationExamples(examples: CalibrationExample[]): void {
    this.client.setCalibrationExamples(examples);
  }

  public captureCalibrationThumbnail(): string | null {
    const payload = this.motionGate?.captureManualFrame(128);
    return payload?.image_b64 ?? null;
  }

  public triggerManualGestureCheck(): void {
    const payload = this.motionGate?.captureManualFrame(256);
    if (!payload) {
      this.aria.announce("Camera is not active for gesture capture.", "polite");
      return;
    }
    this.submitGesturePayload(payload);
  }

  public stageConfirmation(pending: Omit<PendingConfirmation, "id">): PendingConfirmation {
    const full: PendingConfirmation = {
      ...pending,
      id: `conf_${Date.now()}`,
    };
    this.pendingConfirmation = full;
    this.audio.play("confirm_pending");
    const how = full.requiresGesture
      ? "Show thumbs up gesture to confirm, or thumbs down to cancel."
      : "Show thumbs up or press Alt Shift Y to confirm, or Escape to cancel.";
    this.aria.announce(`${full.description} ${how}`, "assertive");
    return full;
  }

  public getPendingConfirmation(): PendingConfirmation | null {
    if (this.pendingConfirmation && Date.now() > this.pendingConfirmation.expiresAtMs) {
      this.pendingConfirmation = null;
    }
    return this.pendingConfirmation;
  }

  public async confirmPending(source: "gesture" | "keyboard" | "voice"): Promise<boolean> {
    const pending = this.getPendingConfirmation();
    if (!pending) {
      return false;
    }
    if (pending.requiresGesture && source !== "gesture") {
      this.aria.announce(
        "This action requires a confirming thumbs up gesture.",
        "assertive"
      );
      return false;
    }
    this.pendingConfirmation = null;
    this.audio.play("confirmed");
    await pending.onConfirm();
    return true;
  }

  public cancelPendingOrSilence(): void {
    this.aria.interrupt();
    if (this.pendingConfirmation) {
      this.pendingConfirmation = null;
      this.audio.play("cancelled");
      this.aria.announce("Cancelled.", "polite");
    }
  }

  public destroy(): void {
    this.detachWebcam();
    this.shortcuts.detach();
    this.unsubscribeAdapter();
    this.unsubscribeAria();
    this.client.destroy();
    this.audio.destroy();
    this.aria.destroy();
  }

  private submitGesturePayload(payload: CapturedGesturePayload): void {
    if (this.inFlightRequestId) {
      // Avoid queuing overlapping VLM calls on slow networks
      return;
    }
    if (this.client.getStatus() !== "connected") {
      this.aria.announce(
        "Gesture backend is still connecting. Keyboard shortcuts Alt Shift M and Alt Shift H work immediately.",
        "polite"
      );
      return;
    }
    this.audio.play("vlm_capture", 0);
    const reqId = this.client.sendGestureFrame(
      payload.image_b64,
      payload.capture_mode,
      payload.roi
    );
    if (reqId) {
      this.inFlightRequestId = reqId;
      this.callbacks.onCaptureSent?.(payload);
    }
  }

  private async handleGestureResult(result: GestureClassification): Promise<void> {
    this.handleFramingCue(result.hand_position);

    const confident =
      result.gesture !== "NONE" && result.confidence >= this.confidenceThreshold;

    if (!confident) {
      this.callbacks.onGestureClassified?.(result, false);
      return;
    }

    let executed = true;
    switch (result.gesture) {
      case "TOGGLE_MUTE":
        await this.executeToggleMute("gesture");
        break;
      case "TOGGLE_HAND":
        await this.executeToggleHand("gesture");
        break;
      case "CONFIRM":
        executed = await this.confirmPending("gesture");
        if (!executed) {
          this.aria.announce("No pending action to confirm.", "polite");
        }
        break;
      case "CANCEL":
        this.cancelPendingOrSilence();
        break;
      case "PUSH_TO_TALK":
        this.audio.play("ptt_start");
        this.aria.announce("Listening for voice command.", "polite");
        this.callbacks.onPushToTalk?.();
        break;
      default:
        executed = false;
        break;
    }

    this.callbacks.onGestureClassified?.(result, executed);
  }

  private handleFramingCue(position: HandPosition): void {
    if (position === "center") return;
    if (position === "left") {
      this.audio.play("framing_left", 250);
      this.aria.announce("Hand near left edge of camera.", "polite");
    } else if (position === "right") {
      this.audio.play("framing_right", 250);
      this.aria.announce("Hand near right edge of camera.", "polite");
    } else if (position === "cut_off" || position === "top" || position === "bottom") {
      this.audio.play("framing_warning", 250);
      this.aria.announce("Hand partially out of frame. Center your hand slightly back.", "polite");
    }
  }

  private async executeToggleMute(_source: "gesture" | "keyboard"): Promise<void> {
    const next = await this.adapter.toggleMute();
    this.audio.play(next.muted ? "muted" : "unmuted");
    this.aria.announce(next.muted ? "Microphone muted." : "Microphone unmuted.", "polite");
  }

  private async executeToggleHand(_source: "gesture" | "keyboard"): Promise<void> {
    const next = await this.adapter.toggleHand();
    this.audio.play(next.hand_raised ? "hand_raised" : "hand_lowered");
    this.aria.announce(next.hand_raised ? "Hand raised." : "Hand lowered.", "polite");
  }
}
