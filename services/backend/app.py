from __future__ import annotations

import json
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from .agents.gesture_vlm import GestureVLMClassifier
from .config import settings
from .models import (
    ByokConfig,
    CalibrationExample,
    CaptionEvent,
    ChatMessageEvent,
    ClassifyGestureHttpRequest,
    GestureClassification,
    MeetingState,
)
from .session import SessionManager

REPO_ROOT = Path(__file__).resolve().parents[2]
SANDBOX_DIST = REPO_ROOT / "apps" / "sandbox" / "dist"

session_manager = SessionManager(max_sessions=settings.max_concurrent_sessions)
gesture_classifier = GestureVLMClassifier(settings)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield
    await gesture_classifier.close()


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
    provider, model = settings.resolve_default_provider()
    return {
        "status": "ok",
        "version": settings.server_version,
        "active_sessions": session_manager.count(),
        "default_provider": provider,
        "default_model": model,
        "sandbox_ready": SANDBOX_DIST.is_dir(),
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


@app.websocket("/ws")
async def session_ws(
    websocket: WebSocket,
    session_id: str = Query(..., min_length=4, max_length=128),
) -> None:
    await websocket.accept()
    session = session_manager.create(session_id)

    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                await websocket.send_json(
                    {
                        "type": "error",
                        "code": "INVALID_JSON",
                        "message": "WebSocket frame was not valid JSON.",
                    }
                )
                continue

            msg_type = msg.get("type")

            if msg_type == "session_hello":
                session.platform = str(msg.get("platform", "unknown"))
                verbosity = msg.get("verbosity", "balanced")
                if verbosity in ("quiet", "balanced", "active"):
                    session.verbosity = verbosity
                byok_raw = msg.get("byok")
                session.byok = ByokConfig(**byok_raw) if isinstance(byok_raw, dict) else None
                provider, model, _ = gesture_classifier.resolve_provider(session.byok)
                await websocket.send_json(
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
                await websocket.send_json(
                    {"type": "calibration_ack", "count": len(parsed)}
                )

            elif msg_type == "gesture_frame":
                request_id = str(msg.get("request_id", "req"))
                if not session.allow_gesture_call(settings.min_gesture_interval_sec):
                    await websocket.send_json(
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
                    continue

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
                await websocket.send_json(
                    {
                        "type": "gesture_result",
                        "request_id": request_id,
                        "result": result.model_dump(),
                    }
                )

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
                        session.captions.append(CaptionEvent(**cap_raw))
                    except Exception:
                        pass

            elif msg_type == "chat_event":
                chat_raw = msg.get("message")
                if isinstance(chat_raw, dict):
                    try:
                        session.chat_messages.append(ChatMessageEvent(**chat_raw))
                    except Exception:
                        pass

            elif msg_type == "ping":
                await websocket.send_json(
                    {"type": "pong", "timestamp_ms": msg.get("timestamp_ms", 0)}
                )

    except WebSocketDisconnect:
        pass
    finally:
        # Ephemeral privacy guarantee: wipe session memory immediately on disconnect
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
                "websocket": "/ws?session_id=<uuid>",
            }
        )
