from __future__ import annotations

import re
import time
from dataclasses import dataclass
from typing import Literal, Optional

from ..models import CaptionEvent, ChatMessageEvent, ScreenShareFrame
from ..session import MeetingSession

InterruptDecision = Literal["INTERRUPT_NOW", "QUEUE", "DROP"]

# Category-level anti-flood cooldowns (seconds)
CATEGORY_COOLDOWNS: dict[str, float] = {
    "direct_mention": 4.0,
    "host_acknowledgement": 5.0,
    "slide_change": 8.0,
    "chat_question": 6.0,
    "chat_message": 10.0,
}

CALL_ON_CUES = (
    "go ahead",
    "over to you",
    "would you like",
    "your turn",
    "what do you think",
    "hand is up",
    "raised hand",
    "floor is yours",
    "please share",
    "do you want to",
)


@dataclass
class WatcherOutcome:
    decision: InterruptDecision
    category: str
    text: str
    aria_priority: Literal["polite", "assertive"] = "polite"
    triggered_action: Optional[str] = None


def _matches_user_name(text: str, user_names: list[str]) -> bool:
    low = text.lower()
    for name in user_names:
        clean = name.strip().lower()
        if len(clean) < 2:
            continue
        if re.search(rf"\b{re.escape(clean)}\b", low):
            return True
        if f"@{clean}" in low:
            return True
    return False


def _looks_like_call_on(text: str) -> bool:
    low = text.lower()
    return "?" in low or any(cue in low for cue in CALL_ON_CUES)


class MeetingWatcher:
    """
    Background event watcher & interrupt policy engine.
    Evaluates captions, chat messages, and slide changes against user verbosity
    (`quiet`, `balanced`, `active`), anti-flood cooldowns, and user-armed triggers.
    """

    def _within_cooldown(
        self, session: MeetingSession, category: str, now_mono: float
    ) -> bool:
        cooldown = CATEGORY_COOLDOWNS.get(category, 6.0)
        last = session.watcher_cooldowns.get(category, -1e9)
        if now_mono - last < cooldown:
            return True
        session.watcher_cooldowns[category] = now_mono
        return False

    def evaluate_caption(
        self,
        session: MeetingSession,
        caption: CaptionEvent,
        now_mono: Optional[float] = None,
    ) -> WatcherOutcome:
        now = now_mono if now_mono is not None else time.monotonic()
        user_names = session.get_user_name_aliases()
        name_hit = _matches_user_name(caption.text, user_names)
        call_on = _looks_like_call_on(caption.text)

        # Check active user-armed conditional triggers first (e.g., "unmute me when host calls on me")
        session.prune_expired_triggers(now)
        if name_hit and call_on and session.armed_triggers:
            for idx, trig in enumerate(session.armed_triggers):
                if trig.condition in ("host_calls_on_user", "host_acknowledges_hand", "name_mentioned"):
                    session.armed_triggers.pop(idx)
                    if trig.action == "unmute":
                        return WatcherOutcome(
                            decision="INTERRUPT_NOW",
                            category="armed_trigger",
                            text=f"{caption.speaker} called on you. Unmuting your microphone now.",
                            aria_priority="assertive",
                            triggered_action="unmute",
                        )
                    return WatcherOutcome(
                        decision="INTERRUPT_NOW",
                        category="armed_trigger",
                        text=f"Triggered alert: {caption.speaker} said {caption.text}",
                        aria_priority="assertive",
                        triggered_action="notify_only",
                    )

        if name_hit:
            if self._within_cooldown(session, "direct_mention", now):
                return WatcherOutcome(
                    decision="DROP",
                    category="direct_mention",
                    text="",
                )
            label = "asked you" if call_on else "mentioned you"
            return WatcherOutcome(
                decision="INTERRUPT_NOW",
                category="direct_mention",
                text=f"{caption.speaker} {label}: {caption.text}",
                aria_priority="assertive",
            )

        # Host acknowledges raised hand without saying user's name explicitly
        if session.meeting_state.hand_raised and any(
            cue in caption.text.lower() for cue in ("hand is up", "raised hand", "go ahead")
        ):
            if self._within_cooldown(session, "host_acknowledgement", now):
                return WatcherOutcome(decision="DROP", category="host_acknowledgement", text="")
            decision: InterruptDecision = (
                "QUEUE" if session.verbosity == "quiet" else "INTERRUPT_NOW"
            )
            outcome = WatcherOutcome(
                decision=decision,
                category="host_acknowledgement",
                text=f"{caption.speaker} may be calling on your raised hand: {caption.text}",
                aria_priority="assertive" if decision == "INTERRUPT_NOW" else "polite",
            )
            if decision == "QUEUE":
                session.queue_watcher_update(outcome.text)
            return outcome

        return WatcherOutcome(decision="DROP", category="caption_background", text="")

    def evaluate_chat(
        self,
        session: MeetingSession,
        message: ChatMessageEvent,
        now_mono: Optional[float] = None,
    ) -> WatcherOutcome:
        now = now_mono if now_mono is not None else time.monotonic()
        # Never alert the user about messages they sent themselves
        if "(you)" in message.sender.lower():
            return WatcherOutcome(decision="DROP", category="self_chat", text="")

        user_names = session.get_user_name_aliases()
        name_hit = _matches_user_name(message.text, user_names)
        is_question = "?" in message.text

        if name_hit:
            if self._within_cooldown(session, "direct_mention", now):
                return WatcherOutcome(decision="DROP", category="direct_mention", text="")
            return WatcherOutcome(
                decision="INTERRUPT_NOW",
                category="direct_mention",
                text=f"In chat, {message.sender} mentioned you: {message.text}",
                aria_priority="assertive",
            )

        if session.verbosity == "quiet":
            return WatcherOutcome(decision="DROP", category="chat_message", text="")

        if session.verbosity == "balanced":
            if not is_question:
                return WatcherOutcome(decision="DROP", category="chat_message", text="")
            if self._within_cooldown(session, "chat_question", now):
                return WatcherOutcome(decision="DROP", category="chat_question", text="")
            text = f"Question in chat from {message.sender}: {message.text}"
            session.queue_watcher_update(text)
            return WatcherOutcome(
                decision="QUEUE",
                category="chat_question",
                text=text,
                aria_priority="polite",
            )

        # Active verbosity: queue all non-flooded chat messages
        if self._within_cooldown(session, "chat_message", now):
            return WatcherOutcome(decision="DROP", category="chat_message", text="")
        text = f"Chat from {message.sender}: {message.text}"
        session.queue_watcher_update(text)
        return WatcherOutcome(
            decision="QUEUE",
            category="chat_message",
            text=text,
            aria_priority="polite",
        )

    def evaluate_slide_change(
        self,
        session: MeetingSession,
        frame: ScreenShareFrame,
        now_mono: Optional[float] = None,
    ) -> WatcherOutcome:
        now = now_mono if now_mono is not None else time.monotonic()
        if session.verbosity == "quiet":
            return WatcherOutcome(decision="DROP", category="slide_change", text="")

        if self._within_cooldown(session, "slide_change", now):
            return WatcherOutcome(decision="DROP", category="slide_change", text="")

        title_hint = (frame.hint_text or "").split(".")[0].strip()
        text = (
            f"New slide shared: {title_hint}. Say describe this slide for full details."
            if title_hint
            else "A new slide is being shared. Say describe this slide to hear it."
        )

        if session.verbosity == "active":
            return WatcherOutcome(
                decision="INTERRUPT_NOW",
                category="slide_change",
                text=text,
                aria_priority="polite",
            )

        session.queue_watcher_update(text)
        return WatcherOutcome(
            decision="QUEUE",
            category="slide_change",
            text=text,
            aria_priority="polite",
        )
