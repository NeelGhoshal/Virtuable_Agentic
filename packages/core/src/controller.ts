import type {
  ActionSource,
  AdapterRpcMethod,
  ByokConfig,
  CalibrationExample,
  CaptureMode,
  GestureClassification,
  HandPosition,
  MeetingState,
  OrchestratorReply,
  PendingConfirmationInfo,
  SttMode,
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
import { SpeechInputManager } from "./speech.js";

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
  onListeningChange?: (listening: boolean) => void;
  onVoiceTranscript?: (transcript: string, engine: SttMode) => void;
  onOrchestratorReply?: (reply: OrchestratorReply) => void;
  onPendingConfirmationChange?: (confirmation: PendingConfirmationInfo | null) => void;
  onWatcherEvent?: (event: {
    decision: "INTERRUPT_NOW" | "QUEUE" | "DROP";
    category: string;
    text: string;
    triggered_action?: string;
  }) => void;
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
  userName?: string;
  sttMode?: SttMode;
  byok?: ByokConfig;
  motionGateConfig?: Partial<MotionGateConfig>;
  callbacks?: ControllerCallbacks;
}

export class VirtuableController {
  public readonly aria: AriaAnnouncer;
  public readonly audio: AudioFeedbackEngine;
  public readonly client: VirtuableSessionClient;
  public readonly speech: SpeechInputManager;

  private readonly adapter: MeetingAdapter;
  private readonly confidenceThreshold: number;
  private readonly callbacks: ControllerCallbacks;
  private readonly shortcuts: KeyboardShortcutManager;
  private readonly unsubscribeAdapter: () => void;
  private readonly unsubscribeAria: () => void;

  private motionGate: WebcamMotionGate | null = null;
  private pendingLocalConfirmation: PendingConfirmation | null = null;
  private pendingServerConfirmation: PendingConfirmationInfo | null = null;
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
      userName: options.userName,
      byok: options.byok,
      onStatusChange: (status, detail) => {
        this.callbacks.onConnectionStatus?.(status, detail);
      },
      onSessionReady: (info) => {
        this.callbacks.onSessionReady?.(info);
        this.client.sendMeetingState(this.adapter.getState());
        this.aria.announce(
          `Virtuable connected using ${info.active_provider}. Gestures, voice orchestrator, and keyboard shortcuts ready.`,
          "polite"
        );
      },
      onGestureResult: (requestId, result) => {
        if (this.inFlightRequestId === requestId) {
          this.inFlightRequestId = null;
        }
        void this.handleGestureResult(result);
      },
      onOrchestratorReply: (_requestId, reply) => {
        this.pendingServerConfirmation = reply.pending_confirmation;
        this.callbacks.onPendingConfirmationChange?.(reply.pending_confirmation);
        if (reply.pending_confirmation) {
          this.audio.play("confirm_pending");
        }
        if (reply.reply_text) {
          this.aria.announce(
            reply.reply_text,
            reply.pending_confirmation ? "assertive" : "polite"
          );
        }
        this.callbacks.onOrchestratorReply?.(reply);
      },
      onPendingConfirmation: (confirmation) => {
        this.pendingServerConfirmation = confirmation;
        this.callbacks.onPendingConfirmationChange?.(confirmation);
      },
      onAdapterRpc: (method, params) => this.executeAdapterRpc(method, params),
      onAriaAnnounce: (priority, text) => {
        this.aria.announce(text, priority);
      },
      onWatcherEvent: (ev) => {
        this.callbacks.onWatcherEvent?.(ev);
      },
      onError: (code, message) => {
        this.inFlightRequestId = null;
        this.audio.play("error");
        this.callbacks.onError?.(code, message);
      },
    });

    this.speech = new SpeechInputManager(
      (blob) => this.client.transcribeAudio(blob),
      {
        onListeningChange: (listening) => {
          this.callbacks.onListeningChange?.(listening);
        },
        onTranscript: (transcript, engine) => {
          this.callbacks.onVoiceTranscript?.(transcript, engine);
          this.sendVoiceCommand(transcript, "user_voice_direct");
        },
        onError: (msg) => {
          this.audio.play("error");
          this.aria.announce(msg, "polite");
          this.callbacks.onError?.("STT_ERROR", msg);
        },
      }
    );
    if (options.sttMode) {
      this.speech.setMode(options.sttMode);
    }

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
      onPushToTalk: () => void this.togglePushToTalk(),
      onConfirm: () => void this.confirmPending("user_keyboard"),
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

  public setSttMode(mode: SttMode): void {
    this.speech.setMode(mode);
  }

  public setByok(byok?: ByokConfig): void {
    this.client.setByok(byok);
  }

  public setVerbosity(verbosity: VerbosityLevel): void {
    this.client.setVerbosity(verbosity);
  }

  public setUserName(userName: string): void {
    this.client.setUserName(userName);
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

  public async togglePushToTalk(): Promise<void> {
    if (!this.speech.isListening()) {
      this.audio.play("ptt_start");
      this.aria.announce("Listening for voice command.", "polite");
      this.callbacks.onPushToTalk?.();
    }
    await this.speech.toggle();
  }

  public sendVoiceCommand(
    transcript: string,
    source: "user_voice_direct" | "user_keyboard" = "user_voice_direct"
  ): void {
    const clean = transcript.trim();
    if (!clean) return;
    if (this.client.getStatus() !== "connected") {
      this.aria.announce(
        "Voice assistant is still waking up. Keyboard shortcuts Alt Shift M and Alt Shift H work immediately.",
        "polite"
      );
      return;
    }
    this.client.sendVoiceCommand(clean, source);
  }

  public stageConfirmation(pending: Omit<PendingConfirmation, "id">): PendingConfirmation {
    const full: PendingConfirmation = {
      ...pending,
      id: `conf_${Date.now()}`,
    };
    this.pendingLocalConfirmation = full;
    this.audio.play("confirm_pending");
    const how = full.requiresGesture
      ? "Show thumbs up gesture to confirm, or thumbs down to cancel."
      : "Show thumbs up or press Alt Shift Y to confirm, or Escape to cancel.";
    this.aria.announce(`${full.description} ${how}`, "assertive");
    return full;
  }

  public getPendingLocalConfirmation(): PendingConfirmation | null {
    if (
      this.pendingLocalConfirmation &&
      Date.now() > this.pendingLocalConfirmation.expiresAtMs
    ) {
      this.pendingLocalConfirmation = null;
    }
    return this.pendingLocalConfirmation;
  }

  public async confirmPending(source: ActionSource): Promise<boolean> {
    if (this.pendingServerConfirmation) {
      this.client.sendConfirmAction(source, this.pendingServerConfirmation.confirmation_id);
      return true;
    }

    const pending = this.getPendingLocalConfirmation();
    if (!pending) {
      return false;
    }
    if (pending.requiresGesture && source !== "user_gesture") {
      this.aria.announce(
        "This action requires a confirming thumbs up gesture.",
        "assertive"
      );
      return false;
    }
    this.pendingLocalConfirmation = null;
    this.audio.play("confirmed");
    await pending.onConfirm();
    return true;
  }

  public cancelPendingOrSilence(): void {
    this.aria.interrupt();
    if (this.speech.isListening()) {
      this.speech.stop();
    }
    if (this.pendingServerConfirmation) {
      this.client.sendCancelAction(this.pendingServerConfirmation.confirmation_id);
      this.pendingServerConfirmation = null;
      this.callbacks.onPendingConfirmationChange?.(null);
      this.audio.play("cancelled");
      return;
    }
    if (this.pendingLocalConfirmation) {
      this.pendingLocalConfirmation = null;
      this.audio.play("cancelled");
      this.aria.announce("Cancelled.", "polite");
    }
  }

  public destroy(): void {
    this.detachWebcam();
    this.speech.destroy();
    this.shortcuts.detach();
    this.unsubscribeAdapter();
    this.unsubscribeAria();
    this.client.destroy();
    this.audio.destroy();
    this.aria.destroy();
  }

  private async executeAdapterRpc(
    method: AdapterRpcMethod,
    params: Record<string, unknown>
  ): Promise<unknown> {
    switch (method) {
      case "get_meeting_state":
        return this.adapter.getState();
      case "list_participants":
        return await this.adapter.listParticipants();
      case "set_mute": {
        const next = await this.adapter.setMute(Boolean(params.muted));
        this.audio.play(next.muted ? "muted" : "unmuted");
        return next;
      }
      case "set_hand_raised": {
        const next = await this.adapter.setHandRaised(Boolean(params.raised));
        this.audio.play(next.hand_raised ? "hand_raised" : "hand_lowered");
        return next;
      }
      case "set_camera":
        return await this.adapter.setCamera(Boolean(params.on));
      case "send_chat": {
        const ok = await this.adapter.sendChat(String(params.text ?? ""));
        if (ok) this.audio.play("confirmed");
        return { sent: ok };
      }
      case "leave":
        await this.adapter.leave();
        this.audio.play("confirmed");
        return { left: true };
      case "capture_screen_share":
        if (typeof this.adapter.captureScreenShare !== "function") {
          return null;
        }
        return await this.adapter.captureScreenShare();
      default:
        throw new Error(`Unsupported adapter RPC method: ${String(method)}`);
    }
  }

  private submitGesturePayload(payload: CapturedGesturePayload): void {
    if (this.inFlightRequestId) {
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
        executed = await this.confirmPending("user_gesture");
        if (!executed) {
          this.aria.announce("No pending action to confirm.", "polite");
        }
        break;
      case "CANCEL":
        this.cancelPendingOrSilence();
        break;
      case "PUSH_TO_TALK":
        await this.togglePushToTalk();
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
      this.aria.announce(
        "Hand partially out of frame. Center your hand slightly back.",
        "polite"
      );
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
