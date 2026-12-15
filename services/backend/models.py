from __future__ import annotations

from typing import Any, Literal, Optional
from pydantic import BaseModel, Field

GestureAction = Literal[
    "TOGGLE_MUTE",
    "TOGGLE_HAND",
    "CONFIRM",
    "CANCEL",
    "PUSH_TO_TALK",
    "NONE",
]

CalibratableGesture = Literal[
    "TOGGLE_MUTE",
    "TOGGLE_HAND",
    "CONFIRM",
    "CANCEL",
    "PUSH_TO_TALK",
]

HandPosition = Literal[
    "center",
    "left",
    "right",
    "top",
    "bottom",
    "cut_off",
    "not_visible",
]

CaptureMode = Literal["single", "filmstrip"]
VerbosityLevel = Literal["quiet", "balanced", "active"]

TrustedActionSource = Literal[
    "user_gesture",
    "user_voice_direct",
    "user_keyboard",
]


class ByokConfig(BaseModel):
    provider: Optional[Literal["gemini", "groq", "openrouter", "mock"]] = None
    api_key: Optional[str] = None
    model: Optional[str] = None


class CalibrationExample(BaseModel):
    gesture: CalibratableGesture
    image_b64: str
    label: Optional[str] = None


class GestureClassification(BaseModel):
    gesture: GestureAction = "NONE"
    confidence: float = Field(default=0.0, ge=0.0, le=1.0)
    hand_position: HandPosition = "not_visible"
    latency_ms: int = 0
    provider: str = "mock"
    model: str = "deterministic-demo"
    reason: Optional[str] = None


class MeetingState(BaseModel):
    platform: Literal["sandbox", "google_meet", "teams", "zoom", "unknown"] = "unknown"
    muted: bool = True
    camera_on: bool = False
    hand_raised: bool = False
    captions_on: bool = False
    screen_share_active: bool = False
    participant_count: int = 1
    in_meeting: bool = True


class CaptionEvent(BaseModel):
    id: str
    speaker: str
    text: str
    timestamp_ms: int
    is_final: bool = True


class ChatMessageEvent(BaseModel):
    id: str
    sender: str
    text: str
    timestamp_ms: int


class ScreenShareFrame(BaseModel):
    image_b64: str
    width: int = 1280
    height: int = 720
    timestamp_ms: int = 0
    hint_text: Optional[str] = None


class SlideDescription(BaseModel):
    title: str = ""
    verbatim_text: str = ""
    charts_or_tables: str = ""
    visual_summary: str = ""
    spoken_text: str = ""
    provider: str = "mock"
    model: str = "deterministic-demo"
    latency_ms: int = 0


class PendingConfirmationInfo(BaseModel):
    confirmation_id: str
    action: Literal["send_chat", "leave_meeting"]
    summary: str
    requires_gesture: bool
    expires_at_ms: int


class OrchestratorToolTrace(BaseModel):
    name: str
    args: dict[str, Any] = Field(default_factory=dict)
    result: dict[str, Any] = Field(default_factory=dict)


class OrchestratorReply(BaseModel):
    reply_text: str
    tool_calls: list[OrchestratorToolTrace] = Field(default_factory=list)
    pending_confirmation: Optional[PendingConfirmationInfo] = None
    latency_ms: int = 0
    provider: str = "mock"
    model: str = "rule-based-demo"


class ClassifyGestureHttpRequest(BaseModel):
    image_b64: str
    capture_mode: CaptureMode = "single"
    calibration: list[CalibrationExample] = Field(default_factory=list)
    byok: Optional[ByokConfig] = None
