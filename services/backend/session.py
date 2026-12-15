from __future__ import annotations

import time
from collections import deque
from dataclasses import dataclass, field
from typing import Deque, Optional

from .config import settings
from .models import (
    ByokConfig,
    CalibrationExample,
    CaptionEvent,
    ChatMessageEvent,
    MeetingState,
    VerbosityLevel,
)


@dataclass
class MeetingSession:
    session_id: str
    platform: str = "unknown"
    verbosity: VerbosityLevel = "balanced"
    byok: Optional[ByokConfig] = None
    meeting_state: MeetingState = field(default_factory=MeetingState)
    calibration: list[CalibrationExample] = field(default_factory=list)
    captions: Deque[CaptionEvent] = field(default_factory=lambda: deque(maxlen=200))
    chat_messages: Deque[ChatMessageEvent] = field(default_factory=lambda: deque(maxlen=100))
    created_at: float = field(default_factory=time.monotonic)
    last_gesture_at: float = 0.0

    def allow_gesture_call(self, min_interval_sec: float) -> bool:
        now = time.monotonic()
        if now - self.last_gesture_at < min_interval_sec:
            return False
        self.last_gesture_at = now
        return True


class SessionManager:
    """Ephemeral in-memory multi-user session store. Wiped automatically on disconnect."""

    def __init__(self, max_sessions: int = settings.max_concurrent_sessions) -> None:
        self._max_sessions = max_sessions
        self._sessions: dict[str, MeetingSession] = {}

    def count(self) -> int:
        return len(self._sessions)

    def create(self, session_id: str) -> MeetingSession:
        if session_id in self._sessions:
            return self._sessions[session_id]
        if len(self._sessions) >= self._max_sessions:
            # Evict oldest session to keep Render 512MB RAM bounded
            oldest_id = min(
                self._sessions.values(), key=lambda s: s.created_at
            ).session_id
            self._sessions.pop(oldest_id, None)
        session = MeetingSession(session_id=session_id)
        self._sessions[session_id] = session
        return session

    def get(self, session_id: str) -> Optional[MeetingSession]:
        return self._sessions.get(session_id)

    def remove(self, session_id: str) -> None:
        self._sessions.pop(session_id, None)
