from __future__ import annotations

import asyncio
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Deque, Literal, Optional

from .config import settings
from .models import (
    ByokConfig,
    CalibrationExample,
    CaptionEvent,
    ChatMessageEvent,
    MeetingState,
    PendingConfirmationInfo,
    ScreenShareFrame,
    SlideDescription,
    VerbosityLevel,
)

AdapterSender = Callable[[dict[str, Any]], Awaitable[None]]


@dataclass
class PendingAction:
    confirmation_id: str
    action: Literal["send_chat", "leave_meeting"]
    payload: dict[str, Any]
    summary: str
    requires_gesture: bool
    expires_at_monotonic: float
    expires_at_ms: int

    def to_public_info(self) -> PendingConfirmationInfo:
        return PendingConfirmationInfo(
            confirmation_id=self.confirmation_id,
            action=self.action,
            summary=self.summary,
            requires_gesture=self.requires_gesture,
            expires_at_ms=self.expires_at_ms,
        )


@dataclass
class ArmedTrigger:
    trigger_id: str
    condition: str
    action: str
    expires_at_monotonic: float


@dataclass
class SlideFrameRecord:
    slide_id: str
    frame: ScreenShareFrame
    description: Optional[SlideDescription] = None


@dataclass
class MeetingSession:
    session_id: str
    platform: str = "unknown"
    verbosity: VerbosityLevel = "balanced"
    user_name: str = "Neel"
    byok: Optional[ByokConfig] = None
    meeting_state: MeetingState = field(default_factory=MeetingState)
    calibration: list[CalibrationExample] = field(default_factory=list)
    captions: Deque[CaptionEvent] = field(default_factory=lambda: deque(maxlen=200))
    chat_messages: Deque[ChatMessageEvent] = field(default_factory=lambda: deque(maxlen=100))
    episodic_summaries: list[str] = field(default_factory=list)
    slide_cache: Deque[SlideFrameRecord] = field(default_factory=lambda: deque(maxlen=3))
    armed_triggers: list[ArmedTrigger] = field(default_factory=list)
    queued_updates: Deque[str] = field(default_factory=lambda: deque(maxlen=20))
    watcher_cooldowns: dict[str, float] = field(default_factory=dict)
    pending_action: Optional[PendingAction] = None
    created_at: float = field(default_factory=time.monotonic)
    last_gesture_at: float = 0.0
    _ws_sender: Optional[AdapterSender] = None
    _pending_rpcs: dict[str, asyncio.Future[Any]] = field(default_factory=dict)

    def allow_gesture_call(self, min_interval_sec: float) -> bool:
        now = time.monotonic()
        if now - self.last_gesture_at < min_interval_sec:
            return False
        self.last_gesture_at = now
        return True

    def attach_sender(self, sender: AdapterSender) -> None:
        self._ws_sender = sender

    async def call_adapter(
        self, method: str, params: Optional[dict[str, Any]] = None, timeout: float = 6.0
    ) -> Any:
        """Send an MCP adapter RPC over this user's authenticated WebSocket and await response."""
        if self._ws_sender is None:
            raise RuntimeError("No active meeting adapter connected for this session.")

        rpc_id = f"rpc_{uuid.uuid4().hex[:10]}"
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Any] = loop.create_future()
        self._pending_rpcs[rpc_id] = fut

        try:
            await self._ws_sender(
                {
                    "type": "adapter_rpc_request",
                    "rpc_id": rpc_id,
                    "method": method,
                    "params": params or {},
                }
            )
            return await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self._pending_rpcs.pop(rpc_id, None)

    def resolve_rpc(
        self, rpc_id: str, ok: bool, result: Any = None, error: Optional[str] = None
    ) -> None:
        fut = self._pending_rpcs.get(rpc_id)
        if fut is None or fut.done():
            return
        if ok:
            fut.set_result(result)
        else:
            fut.set_exception(RuntimeError(error or "Adapter RPC failed"))

    def stage_pending_action(
        self,
        action: Literal["send_chat", "leave_meeting"],
        payload: dict[str, Any],
        summary: str,
        requires_gesture: bool,
        ttl_sec: Optional[float] = None,
    ) -> PendingAction:
        ttl = ttl_sec if ttl_sec is not None else settings.confirmation_ttl_sec
        now_mono = time.monotonic()
        now_ms = int(time.time() * 1000)
        pending = PendingAction(
            confirmation_id=f"conf_{uuid.uuid4().hex[:10]}",
            action=action,
            payload=payload,
            summary=summary,
            requires_gesture=requires_gesture,
            expires_at_monotonic=now_mono + ttl,
            expires_at_ms=now_ms + int(ttl * 1000),
        )
        self.pending_action = pending
        return pending

    def get_active_pending_action(self) -> Optional[PendingAction]:
        if self.pending_action is None:
            return None
        if time.monotonic() > self.pending_action.expires_at_monotonic:
            self.pending_action = None
            return None
        return self.pending_action

    def clear_pending_action(self) -> None:
        self.pending_action = None

    def arm_trigger(self, condition: str, action: str, ttl_sec: float = 600.0) -> ArmedTrigger:
        now = time.monotonic()
        self.armed_triggers = [
            t for t in self.armed_triggers if t.expires_at_monotonic > now
        ]
        trig = ArmedTrigger(
            trigger_id=f"trig_{uuid.uuid4().hex[:8]}",
            condition=condition,
            action=action,
            expires_at_monotonic=now + ttl_sec,
        )
        self.armed_triggers.append(trig)
        return trig

    def cleanup(self) -> None:
        for fut in self._pending_rpcs.values():
            if not fut.done():
                fut.cancel()
        self._pending_rpcs.clear()
        self._ws_sender = None
        self.pending_action = None
        self.armed_triggers.clear()
        self.queued_updates.clear()
        self.watcher_cooldowns.clear()
        self.captions.clear()
        self.chat_messages.clear()
        self.calibration.clear()
        self.episodic_summaries.clear()
        self.slide_cache.clear()

    def get_user_name_aliases(self) -> list[str]:
        parts = [p.strip() for p in self.user_name.split() if len(p.strip()) >= 2]
        aliases = [self.user_name.strip()] if self.user_name.strip() else []
        for part in parts:
            if part not in aliases:
                aliases.append(part)
        return aliases or ["Neel"]

    def prune_expired_triggers(self, now_mono: Optional[float] = None) -> None:
        now = now_mono if now_mono is not None else time.monotonic()
        self.armed_triggers = [
            t for t in self.armed_triggers if t.expires_at_monotonic > now
        ]

    def queue_watcher_update(self, text: str) -> None:
        clean = text.strip()
        if clean:
            self.queued_updates.append(clean)

    def drain_queued_updates(self) -> list[str]:
        items = list(self.queued_updates)
        self.queued_updates.clear()
        return items

    def record_slide_frame(self, frame: ScreenShareFrame) -> SlideFrameRecord:
        """Cache at most 3 compressed slide frames in RAM for follow-up Q&A."""
        rec = SlideFrameRecord(
            slide_id=f"slide_{uuid.uuid4().hex[:8]}",
            frame=frame,
        )
        self.slide_cache.append(rec)
        return rec

    def get_latest_slide(self) -> Optional[SlideFrameRecord]:
        return self.slide_cache[-1] if self.slide_cache else None

    def record_caption(self, caption: CaptionEvent) -> None:
        """
        Store a live caption while deduplicating incremental revisions
        (e.g. Meet revising the same utterance token-by-token).
        """
        text = caption.text.strip()
        if not text:
            return
        clean = caption.model_copy(update={"text": text})

        # Update existing caption with same id in place
        for idx in range(len(self.captions) - 1, max(-1, len(self.captions) - 10), -1):
            if self.captions[idx].id == clean.id:
                self.captions[idx] = clean
                return

        # Merge incremental prefix updates from same speaker within 4 seconds
        if self.captions:
            prev = self.captions[-1]
            same_speaker = prev.speaker.strip().lower() == clean.speaker.strip().lower()
            within_window = abs(clean.timestamp_ms - prev.timestamp_ms) <= 4000
            if same_speaker and within_window:
                prev_low = prev.text.lower()
                new_low = clean.text.lower()
                if new_low == prev_low:
                    return
                if new_low.startswith(prev_low):
                    self.captions[-1] = clean
                    return

        # Compact oldest slice into an episodic summary before deque drops it
        if len(self.captions) >= self.captions.maxlen:
            evicted = [self.captions.popleft() for _ in range(25)]
            speakers = sorted({c.speaker for c in evicted})
            snippet = " ".join(f"{c.speaker}: {c.text}" for c in evicted[:6])[:350]
            self.episodic_summaries.append(
                f"Earlier segment ({', '.join(speakers)}): {snippet}"
            )
            if len(self.episodic_summaries) > 12:
                self.episodic_summaries.pop(0)

        self.captions.append(clean)

    def record_chat(self, message: ChatMessageEvent) -> None:
        text = message.text.strip()
        if not text:
            return
        clean = message.model_copy(update={"text": text})
        for existing in list(self.chat_messages)[-10:]:
            if existing.id == clean.id:
                return
        self.chat_messages.append(clean)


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
            oldest = min(self._sessions.values(), key=lambda s: s.created_at)
            oldest.cleanup()
            self._sessions.pop(oldest.session_id, None)
        session = MeetingSession(session_id=session_id)
        self._sessions[session_id] = session
        return session

    def get(self, session_id: str) -> Optional[MeetingSession]:
        return self._sessions.get(session_id)

    def remove(self, session_id: str) -> None:
        session = self._sessions.pop(session_id, None)
        if session is not None:
            session.cleanup()
