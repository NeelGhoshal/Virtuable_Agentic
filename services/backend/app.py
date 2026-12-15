from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, File, Header, HTTPException, Query, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from .agents.context import ContextAgent
from .agents.describer import DescriberAgent
from .agents.gesture_vlm import GestureVLMClassifier
from .agents.orchestrator import VoiceOrchestratorAgent
from .agents.stt import GroqWhisperSTT
from .agents.watcher import MeetingWatcher, WatcherOutcome
from .config import settings
from .mcp_server import MeetingControlService, create_mcp_server
from .models import (
    ByokConfig,
    CalibrationExample,
    CaptionEvent,
    ChatMessageEvent,
    ClassifyGestureHttpRequest,
    GestureClassification,
    MeetingState,
    ScreenShareFrame,
)
from .session import SessionManager

REPO_ROOT = Path(__file__).resolve().parents[2]
SANDBOX_DIST = REPO_ROOT / "apps" / "sandbox" / "dist"

session_manager = SessionManager(max_sessions=settings.max_concurrent_sessions)
context_agent = ContextAgent(settings)
describer_agent = DescriberAgent(settings)
control_service = MeetingControlService(
    session_manager,
    context_agent=context_agent,
    describer_agent=describer_agent,
)
mcp_server = create_mcp_server(control_service)
gesture_classifier = GestureVLMClassifier(settings)
orchestrator_agent = VoiceOrchestratorAgent(control_service, settings)
stt_service = GroqWhisperSTT(settings)
meeting_watcher = MeetingWatcher()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield
    await gesture_classifier.close()
    await orchestrator_agent.close()
    await context_agent.close()
    await describer_agent.close()
    await stt_service.close()


app = FastAPI(
    title="Virtuable Agentic Backend",
    version=settings.server_version,
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
async def health() -> dict[str, Any]:
    vlm_provider, vlm_model = settings.resolve_default_provider()
    orch_provider, orch_model = settings.resolve_orchestrator_provider()
    return {
        "status": "ok",
        "version": settings.server_version,
        "active_sessions": session_manager.count(),
        "default_provider": vlm_provider,
        "default_model": vlm_model,
        "orchestrator_provider": orch_provider,
        "orchestrator_model": orch_model,
        "groq_stt_ready": bool(settings.groq_api_key),
        "sandbox_ready": SANDBOX_DIST.is_dir(),
    }


@app.get("/api/mcp/tools")
async def list_mcp_tools() -> dict[str, Any]:
    tools = await mcp_server.list_tools()
    return {
        "server": mcp_server.name,
        "tools": [
            {"name": t.name, "description": t.description}
            for t in tools
        ],
    }


@app.post("/api/gesture/classify", response_model=GestureClassification)
async def classify_gesture_http(
    req: ClassifyGestureHttpRequest,
) -> GestureClassification:
    return await gesture_classifier.classify(
        image_b64=req.image_b64,
        capture_mode=req.capture_mode,
        calibration=req.calibration,
        byok=req.byok,
    )


@app.post("/api/stt/transcribe")
async def transcribe_audio_http(
    file: UploadFile = File(...),
    x_groq_api_key: Optional[str] = Header(default=None),
) -> dict[str, str]:
    audio_bytes = await file.read()
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Audio file is empty.")
    try:
        return await stt_service.transcribe(
            audio_bytes=audio_bytes,
            filename=file.filename or "command.webm",
            content_type=file.content_type or "audio/webm",
            override_api_key=x_groq_api_key,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"STT upstream error: {type(exc).__name__}") from exc


@app.websocket("/ws")
async def session_ws(
    websocket: WebSocket,
    session_id: str = Query(..., min_length=4, max_length=128),
) -> None:
    await websocket.accept()
    session = session_manager.create(session_id)
    send_lock = asyncio.Lock()
    active_tasks: set[asyncio.Task[Any]] = set()

    async def safe_send(payload: dict[str, Any]) -> None:
        async with send_lock:
            await websocket.send_json(payload)

    session.attach_sender(safe_send)

    def spawn(coro: Any) -> None:
        task = asyncio.create_task(coro)
        active_tasks.add(task)
        task.add_done_callback(active_tasks.discard)

    async def handle_gesture_frame(msg: dict[str, Any]) -> None:
        request_id = str(msg.get("request_id", "req"))
        if not session.allow_gesture_call(settings.min_gesture_interval_sec):
            await safe_send(
                {
                    "type": "gesture_result",
                    "request_id": request_id,
                    "result": GestureClassification(
                        gesture="NONE",
                        confidence=0.0,
                        hand_position="center",
                        latency_ms=0,
                        provider="rate_limiter",
                        model="session-guard",
                        reason="cooldown_throttled",
                    ).model_dump(),
                }
            )
            return

        image_b64 = str(msg.get("image_b64", ""))
        capture_mode = (
            "filmstrip" if msg.get("capture_mode") == "filmstrip" else "single"
        )
        result = await gesture_classifier.classify(
            image_b64=image_b64,
            capture_mode=capture_mode,
            calibration=session.calibration,
            byok=session.byok,
        )
        await safe_send(
            {
                "type": "gesture_result",
                "request_id": request_id,
                "result": result.model_dump(),
            }
        )

    async def handle_voice_command(msg: dict[str, Any]) -> None:
        request_id = str(msg.get("request_id", "voice"))
        transcript = str(msg.get("transcript", ""))
        source = str(msg.get("source", "untrusted"))
        reply = await orchestrator_agent.handle_command(
            session=session,
            transcript=transcript,
            source=source,
        )
        await safe_send(
            {
                "type": "orchestrator_reply",
                "request_id": request_id,
                "reply": reply.model_dump(),
            }
        )

    async def handle_confirm_action(msg: dict[str, Any]) -> None:
        source = str(msg.get("source", "untrusted"))
        confirmation_id = msg.get("confirmation_id")
        res = await control_service.confirm_action(
            session_id=session.session_id,
            source=source,
            confirmation_id=str(confirmation_id) if confirmation_id else None,
        )
        pending = session.get_active_pending_action()
        await safe_send(
            {
                "type": "pending_confirmation",
                "confirmation": pending.to_public_info().model_dump() if pending else None,
            }
        )
        await safe_send(
            {
                "type": "aria_announce",
                "priority": "assertive" if res.get("blocked") else "polite",
                "text": str(res.get("message", "Done.")),
            }
        )

    async def handle_cancel_action(msg: dict[str, Any]) -> None:
        confirmation_id = msg.get("confirmation_id")
        res = await control_service.cancel_action(
            session_id=session.session_id,
            confirmation_id=str(confirmation_id) if confirmation_id else None,
        )
        await safe_send({"type": "pending_confirmation", "confirmation": None})
        await safe_send(
            {
                "type": "aria_announce",
                "priority": "polite",
                "text": str(res.get("message", "Cancelled.")),
            }
        )

    async def emit_watcher_outcome(outcome: WatcherOutcome) -> None:
        await safe_send(
            {
                "type": "watcher_event",
                "decision": outcome.decision,
                "category": outcome.category,
                "text": outcome.text,
                "triggered_action": outcome.triggered_action,
            }
        )
        if outcome.decision == "INTERRUPT_NOW" and outcome.text:
            await safe_send(
                {
                    "type": "aria_announce",
                    "priority": outcome.aria_priority,
                    "text": outcome.text,
                }
            )
        if outcome.triggered_action == "unmute":
            try:
                await control_service.set_mute(session.session_id, False)
            except Exception:
                pass

    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                await safe_send(
                    {
                        "type": "error",
                        "code": "INVALID_JSON",
                        "message": "WebSocket frame was not valid JSON.",
                    }
                )
                continue

            msg_type = msg.get("type")

            if msg_type == "adapter_rpc_response":
                session.resolve_rpc(
                    rpc_id=str(msg.get("rpc_id", "")),
                    ok=bool(msg.get("ok", False)),
                    result=msg.get("result"),
                    error=msg.get("error"),
                )

            elif msg_type == "session_hello":
                session.platform = str(msg.get("platform", "unknown"))
                verbosity = msg.get("verbosity", "balanced")
                if verbosity in ("quiet", "balanced", "active"):
                    session.verbosity = verbosity
                user_name = msg.get("user_name")
                if isinstance(user_name, str) and user_name.strip():
                    session.user_name = user_name.strip()[:60]
                byok_raw = msg.get("byok")
                session.byok = (
                    ByokConfig(**byok_raw) if isinstance(byok_raw, dict) else None
                )
                provider, model, _ = gesture_classifier.resolve_provider(session.byok)
                await safe_send(
                    {
                        "type": "session_ready",
                        "session_id": session.session_id,
                        "active_provider": provider,
                        "active_model": model,
                        "server_version": settings.server_version,
                    }
                )

            elif msg_type == "set_calibration":
                raw_examples = msg.get("examples", [])
                parsed: list[CalibrationExample] = []
                for item in raw_examples[:6]:
                    try:
                        parsed.append(CalibrationExample(**item))
                    except Exception:
                        continue
                session.calibration = parsed
                await safe_send({"type": "calibration_ack", "count": len(parsed)})

            elif msg_type == "gesture_frame":
                spawn(handle_gesture_frame(msg))

            elif msg_type == "voice_command":
                spawn(handle_voice_command(msg))

            elif msg_type == "confirm_action":
                spawn(handle_confirm_action(msg))

            elif msg_type == "cancel_action":
                spawn(handle_cancel_action(msg))

            elif msg_type == "meeting_state_update":
                state_raw = msg.get("state")
                if isinstance(state_raw, dict):
                    try:
                        session.meeting_state = MeetingState(**state_raw)
                    except Exception:
                        pass

            elif msg_type == "caption_event":
                cap_raw = msg.get("caption")
                if isinstance(cap_raw, dict):
                    try:
                        cap = CaptionEvent(**cap_raw)
                        session.record_caption(cap)
                        outcome = meeting_watcher.evaluate_caption(session, cap)
                        if outcome.decision != "DROP":
                            spawn(emit_watcher_outcome(outcome))
                    except Exception:
                        pass

            elif msg_type == "chat_event":
                chat_raw = msg.get("message")
                if isinstance(chat_raw, dict):
                    try:
                        chat_msg = ChatMessageEvent(**chat_raw)
                        session.record_chat(chat_msg)
                        outcome = meeting_watcher.evaluate_chat(session, chat_msg)
                        if outcome.decision != "DROP":
                            spawn(emit_watcher_outcome(outcome))
                    except Exception:
                        pass

            elif msg_type == "slide_frame":
                frame_raw = msg.get("frame")
                if isinstance(frame_raw, dict) and frame_raw.get("image_b64"):
                    try:
                        frame = ScreenShareFrame(**frame_raw)
                        session.record_slide_frame(frame)
                        outcome = meeting_watcher.evaluate_slide_change(session, frame)
                        if outcome.decision != "DROP":
                            spawn(emit_watcher_outcome(outcome))
                    except Exception:
                        pass

            elif msg_type == "ping":
                await safe_send(
                    {"type": "pong", "timestamp_ms": msg.get("timestamp_ms", 0)}
                )

    except WebSocketDisconnect:
        pass
    finally:
        for task in list(active_tasks):
            task.cancel()
        session_manager.remove(session_id)


if SANDBOX_DIST.is_dir():
    app.mount("/", StaticFiles(directory=str(SANDBOX_DIST), html=True), name="sandbox")
else:

    @app.get("/")
    async def root_info() -> JSONResponse:
        return JSONResponse(
            {
                "name": "Virtuable Agentic Backend",
                "message": "Run `npm run build:sandbox` to serve the Prop Meeting Sandbox at /.",
                "health": "/health",
                "mcp_tools": "/api/mcp/tools",
                "websocket": "/ws?session_id=<uuid>",
            }
        )
