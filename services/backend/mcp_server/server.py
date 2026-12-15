from __future__ import annotations

from typing import Any, Optional

from mcp.server.fastmcp import FastMCP

from ..agents.context import ContextAgent, SourceFilter
from ..agents.describer import DescriberAgent
from ..models import MeetingState, ScreenShareFrame
from ..session import MeetingSession, SessionManager

TRUSTED_CONFIRMATION_SOURCES = {
    "user_gesture",
    "user_voice_direct",
    "user_keyboard",
}

ALLOWED_TRIGGER_CONDITIONS = {
    "host_calls_on_user",
    "host_acknowledges_hand",
    "name_mentioned",
}

ALLOWED_TRIGGER_ACTIONS = {
    "unmute",
    "notify_only",
}


class MeetingControlService:
    """
    Platform-agnostic meeting control layer with hard safety & confirmation gates.
    All agents and external MCP clients interact strictly through these methods,
    never touching platform DOM selectors.
    """

    def __init__(
        self,
        sessions: SessionManager,
        context_agent: Optional[ContextAgent] = None,
        describer_agent: Optional[DescriberAgent] = None,
    ) -> None:
        self._sessions = sessions
        self._context_agent = context_agent or ContextAgent()
        self._describer_agent = describer_agent or DescriberAgent()

    async def describe_current_slide(
        self,
        session_id: str,
        focus: Optional[str] = None,
        use_cached_if_available: bool = False,
    ) -> dict[str, Any]:
        """
        Read-only Describer Agent tool: captures the live shared slide frame via the
        platform adapter (or uses the 3-slide cache for follow-up Q&A) and returns
        verbatim text first followed by chart/visual summaries.
        """
        session = self._require_session(session_id)
        frame: Optional[ScreenShareFrame] = None

        if use_cached_if_available:
            latest = session.get_latest_slide()
            if latest is not None:
                frame = latest.frame

        if frame is None and session._ws_sender is not None:
            try:
                raw = await session.call_adapter("capture_screen_share", {})
                if isinstance(raw, dict) and raw.get("image_b64"):
                    frame = ScreenShareFrame(**raw)
                    session.record_slide_frame(frame)
            except Exception:
                frame = None

        if frame is None:
            latest = session.get_latest_slide()
            if latest is not None:
                frame = latest.frame

        if frame is None:
            return {
                "ok": False,
                "spoken_text": "No shared screen or slide is currently active.",
            }

        desc = await self._describer_agent.describe_slide(
            session=session,
            frame=frame,
            focus=focus,
        )
        latest = session.get_latest_slide()
        if latest is not None:
            latest.description = desc
        return {
            "ok": True,
            **desc.model_dump(),
        }

    async def query_meeting_context(
        self,
        session_id: str,
        question: str,
        window_minutes: int = 10,
        source_filter: SourceFilter = "all",
    ) -> dict[str, Any]:
        """Read-only Context Agent tool querying rolling captions and chat memory."""
        session = self._require_session(session_id)
        return await self._context_agent.answer_question(
            session=session,
            question=question,
            window_minutes=window_minutes,
            source_filter=source_filter,
        )

    def _require_session(self, session_id: str) -> MeetingSession:
        session = self._sessions.get(session_id)
        if session is None:
            raise ValueError(f"Unknown or disconnected session: {session_id}")
        return session

    async def get_queued_updates(self, session_id: str) -> dict[str, Any]:
        """Read-only: return and clear queued Watcher notifications for this session."""
        session = self._require_session(session_id)
        items = session.drain_queued_updates()
        return {
            "ok": True,
            "count": len(items),
            "updates": items,
            "spoken_text": (
                " ".join(items)
                if items
                else "No queued meeting updates right now."
            ),
        }

    async def get_meeting_state(self, session_id: str) -> dict[str, Any]:
        session = self._require_session(session_id)
        if session._ws_sender is not None:
            try:
                live = await session.call_adapter("get_meeting_state")
                if isinstance(live, dict):
                    session.meeting_state = MeetingState(**live)
                    return session.meeting_state.model_dump()
            except Exception:
                pass
        return session.meeting_state.model_dump()

    async def list_participants(self, session_id: str) -> dict[str, Any]:
        session = self._require_session(session_id)
        participants = await session.call_adapter("list_participants")
        items = participants if isinstance(participants, list) else []
        return {
            "count": len(items),
            "participants": items,
        }

    async def set_mute(self, session_id: str, muted: bool) -> dict[str, Any]:
        session = self._require_session(session_id)
        res = await session.call_adapter("set_mute", {"muted": bool(muted)})
        if isinstance(res, dict):
            session.meeting_state = MeetingState(**res)
        return {
            "ok": True,
            "muted": session.meeting_state.muted,
        }

    async def set_hand_raised(self, session_id: str, raised: bool) -> dict[str, Any]:
        session = self._require_session(session_id)
        res = await session.call_adapter("set_hand_raised", {"raised": bool(raised)})
        if isinstance(res, dict):
            session.meeting_state = MeetingState(**res)
        return {
            "ok": True,
            "hand_raised": session.meeting_state.hand_raised,
        }

    async def set_camera(self, session_id: str, on: bool) -> dict[str, Any]:
        session = self._require_session(session_id)
        res = await session.call_adapter("set_camera", {"on": bool(on)})
        if isinstance(res, dict):
            session.meeting_state = MeetingState(**res)
        return {
            "ok": True,
            "camera_on": session.meeting_state.camera_on,
        }

    async def draft_chat_message(self, session_id: str, text: str) -> dict[str, Any]:
        """
        Confirm-gated tool: stages a chat message and requires out-of-band confirmation
        before sending. Never dispatches directly to the meeting chat.
        """
        session = self._require_session(session_id)
        clean = text.strip()
        if not clean:
            return {"ok": False, "error": "Chat message cannot be empty."}
        if len(clean) > 500:
            clean = clean[:500]

        summary = f'Draft chat message: "{clean}"'
        pending = session.stage_pending_action(
            action="send_chat",
            payload={"text": clean},
            summary=summary,
            requires_gesture=False,
        )
        return {
            "ok": True,
            "status": "awaiting_confirmation",
            "confirmation": pending.to_public_info().model_dump(),
            "readback": f'{summary}. Show thumbs up, say confirm, or press Alt Shift Y to send, or say cancel.',
        }

    async def request_leave_meeting(self, session_id: str) -> dict[str, Any]:
        """
        Confirm-gated irreversible tool: stages leave_meeting with requires_gesture=True
        so voice alone or injected text can never abruptly drop a user from their call.
        """
        session = self._require_session(session_id)
        summary = "Leave the current meeting"
        pending = session.stage_pending_action(
            action="leave_meeting",
            payload={},
            summary=summary,
            requires_gesture=True,
        )
        return {
            "ok": True,
            "status": "awaiting_gesture_confirmation",
            "confirmation": pending.to_public_info().model_dump(),
            "readback": "Leave meeting staged. Show a confirming thumbs up gesture to leave, or thumbs down to cancel.",
        }

    async def arm_trigger(
        self,
        session_id: str,
        condition: str,
        action: str = "unmute",
        ttl_sec: int = 600,
    ) -> dict[str, Any]:
        """Arm a scoped conditional watcher rule (e.g. unmute when host calls on user)."""
        session = self._require_session(session_id)
        cond = condition.strip().lower()
        act = action.strip().lower()
        if cond not in ALLOWED_TRIGGER_CONDITIONS:
            cond = "host_calls_on_user"
        if act not in ALLOWED_TRIGGER_ACTIONS:
            act = "notify_only"
        clamped_ttl = max(30, min(1800, int(ttl_sec)))

        trig = session.arm_trigger(condition=cond, action=act, ttl_sec=float(clamped_ttl))
        return {
            "ok": True,
            "trigger_id": trig.trigger_id,
            "condition": trig.condition,
            "action": trig.action,
            "ttl_sec": clamped_ttl,
        }

    async def confirm_action(
        self,
        session_id: str,
        source: str,
        confirmation_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Hard security gate: executes staged send_chat or leave_meeting ONLY when
        triggered from a trusted direct user source and matching safety rules.
        """
        session = self._require_session(session_id)
        if source not in TRUSTED_CONFIRMATION_SOURCES:
            return {
                "ok": False,
                "blocked": True,
                "reason": "untrusted_source",
                "message": "Action confirmation blocked: untrusted origin.",
            }

        pending = session.get_active_pending_action()
        if pending is None:
            return {
                "ok": False,
                "blocked": True,
                "reason": "no_pending_or_expired",
                "message": "No active pending action to confirm (it may have expired).",
            }

        if confirmation_id and pending.confirmation_id != confirmation_id:
            return {
                "ok": False,
                "blocked": True,
                "reason": "confirmation_id_mismatch",
                "message": "Confirmation token does not match the active staged action.",
            }

        if pending.requires_gesture and source != "user_gesture":
            return {
                "ok": False,
                "blocked": True,
                "reason": "requires_gesture",
                "message": "Leaving the meeting requires a confirming thumbs up gesture.",
            }

        session.clear_pending_action()

        if pending.action == "send_chat":
            text = str(pending.payload.get("text", ""))
            res = await session.call_adapter("send_chat", {"text": text})
            sent = bool(res.get("sent", True)) if isinstance(res, dict) else bool(res)
            return {
                "ok": sent,
                "executed_action": "send_chat",
                "message": "Chat message sent." if sent else "Failed to send chat message.",
            }

        if pending.action == "leave_meeting":
            await session.call_adapter("leave", {})
            session.meeting_state.in_meeting = False
            return {
                "ok": True,
                "executed_action": "leave_meeting",
                "message": "You have left the meeting.",
            }

        return {
            "ok": False,
            "blocked": True,
            "reason": "unknown_action",
            "message": "Unsupported staged action.",
        }

    async def cancel_action(
        self, session_id: str, confirmation_id: Optional[str] = None
    ) -> dict[str, Any]:
        session = self._require_session(session_id)
        pending = session.get_active_pending_action()
        if pending is None:
            return {"ok": True, "cancelled": False, "message": "Nothing to cancel."}
        if confirmation_id and pending.confirmation_id != confirmation_id:
            return {"ok": False, "cancelled": False, "message": "Confirmation ID mismatch."}
        session.clear_pending_action()
        return {"ok": True, "cancelled": True, "message": "Pending action cancelled."}


def create_mcp_server(control_service: MeetingControlService) -> FastMCP:
    """
    Create the official Python MCP Server exposing platform-agnostic meeting controls.
    Notice that direct `send_chat` and `leave` are intentionally NOT exposed — only
    confirm-gated staging tools (`draft_chat_message`, `request_leave_meeting`).
    """
    mcp = FastMCP("virtuable-meeting-controls")

    @mcp.tool()
    async def get_meeting_state(session_id: str) -> dict[str, Any]:
        """Get current muted, camera, hand-raised, captions, and participant count state."""
        return await control_service.get_meeting_state(session_id)

    @mcp.tool()
    async def list_participants(session_id: str) -> dict[str, Any]:
        """List current meeting participants by platform display name and role."""
        return await control_service.list_participants(session_id)

    @mcp.tool()
    async def set_mute(session_id: str, muted: bool) -> dict[str, Any]:
        """Idempotently mute (true) or unmute (false) the user's microphone."""
        return await control_service.set_mute(session_id, muted)

    @mcp.tool()
    async def set_hand_raised(session_id: str, raised: bool) -> dict[str, Any]:
        """Idempotently raise (true) or lower (false) the user's virtual hand."""
        return await control_service.set_hand_raised(session_id, raised)

    @mcp.tool()
    async def set_camera(session_id: str, on: bool) -> dict[str, Any]:
        """Idempotently turn the user's camera on (true) or off (false)."""
        return await control_service.set_camera(session_id, on)

    @mcp.tool()
    async def draft_chat_message(session_id: str, text: str) -> dict[str, Any]:
        """Stage a chat message for verbatim readback and explicit user confirmation before sending."""
        return await control_service.draft_chat_message(session_id, text)

    @mcp.tool()
    async def request_leave_meeting(session_id: str) -> dict[str, Any]:
        """Stage leaving the meeting; requires an explicit confirming thumbs-up gesture to execute."""
        return await control_service.request_leave_meeting(session_id)

    @mcp.tool()
    async def arm_trigger(
        session_id: str,
        condition: str,
        action: str = "unmute",
        ttl_sec: int = 600,
    ) -> dict[str, Any]:
        """Arm a temporary watcher trigger such as unmuting when the host calls on the user."""
        return await control_service.arm_trigger(session_id, condition, action, ttl_sec)

    @mcp.tool()
    async def query_meeting_context(
        session_id: str,
        question: str,
        window_minutes: int = 10,
        source_filter: SourceFilter = "all",
    ) -> dict[str, Any]:
        """Read-only: answer questions from rolling meeting captions and chat log (e.g. 'what did I miss?', 'what deadline did Sam mention?', 'what is in chat?')."""
        return await control_service.query_meeting_context(
            session_id=session_id,
            question=question,
            window_minutes=window_minutes,
            source_filter=source_filter,
        )

    @mcp.tool()
    async def describe_current_slide(
        session_id: str,
        focus: Optional[str] = None,
    ) -> dict[str, Any]:
        """Read-only: capture the active shared slide/screen and read slide text verbatim first, then summarize charts and visuals."""
        return await control_service.describe_current_slide(
            session_id=session_id,
            focus=focus,
        )

    @mcp.tool()
    async def get_queued_updates(session_id: str) -> dict[str, Any]:
        """Read-only: read and clear queued non-urgent watcher notifications (e.g. 'any updates?')."""
        return await control_service.get_queued_updates(session_id)

    return mcp
