export type GestureAction =
  | "TOGGLE_MUTE"
  | "TOGGLE_HAND"
  | "CONFIRM"
  | "CANCEL"
  | "PUSH_TO_TALK"
  | "NONE";

export type CalibratableGesture = Exclude<GestureAction, "NONE">;

export type HandPosition =
  | "center"
  | "left"
  | "right"
  | "top"
  | "bottom"
  | "cut_off"
  | "not_visible";

export type VerbosityLevel = "quiet" | "balanced" | "active";

export type CaptureMode = "single" | "filmstrip";

export interface GestureClassification {
  gesture: GestureAction;
  confidence: number;
  hand_position: HandPosition;
  latency_ms: number;
  provider: string;
  model: string;
  reason?: string;
}

export interface CalibrationExample {
  gesture: CalibratableGesture;
  image_b64: string;
  label?: string;
}

export interface MeetingState {
  platform: "sandbox" | "google_meet" | "teams" | "zoom" | "unknown";
  muted: boolean;
  camera_on: boolean;
  hand_raised: boolean;
  captions_on: boolean;
  screen_share_active: boolean;
  participant_count: number;
  in_meeting: boolean;
}

export interface ParticipantInfo {
  id: string;
  display_name: string;
  role: "host" | "presenter" | "participant";
  hand_raised?: boolean;
  muted?: boolean;
}

export interface CaptionEvent {
  id: string;
  speaker: string;
  text: string;
  timestamp_ms: number;
  is_final: boolean;
}

export interface ChatMessageEvent {
  id: string;
  sender: string;
  text: string;
  timestamp_ms: number;
}

export interface RoiBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ByokConfig {
  provider?: "gemini" | "groq" | "openrouter" | "mock";
  api_key?: string;
  model?: string;
}

export type WsClientMessage =
  | {
      type: "session_hello";
      session_id: string;
      platform: MeetingState["platform"];
      verbosity: VerbosityLevel;
      byok?: ByokConfig;
    }
  | {
      type: "gesture_frame";
      request_id: string;
      image_b64: string;
      capture_mode: CaptureMode;
      roi?: RoiBox;
      timestamp_ms: number;
    }
  | {
      type: "set_calibration";
      examples: CalibrationExample[];
    }
  | {
      type: "meeting_state_update";
      state: MeetingState;
    }
  | {
      type: "caption_event";
      caption: CaptionEvent;
    }
  | {
      type: "chat_event";
      message: ChatMessageEvent;
    }
  | {
      type: "ping";
      timestamp_ms: number;
    };

export type WsServerMessage =
  | {
      type: "session_ready";
      session_id: string;
      active_provider: string;
      active_model: string;
      server_version: string;
    }
  | {
      type: "gesture_result";
      request_id: string;
      result: GestureClassification;
    }
  | {
      type: "calibration_ack";
      count: number;
    }
  | {
      type: "aria_announce";
      priority: "polite" | "assertive";
      text: string;
    }
  | {
      type: "pong";
      timestamp_ms: number;
    }
  | {
      type: "error";
      code: string;
      message: string;
      request_id?: string;
    };
