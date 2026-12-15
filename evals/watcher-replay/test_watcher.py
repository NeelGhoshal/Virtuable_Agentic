from __future__ import annotations

import time

from fastapi.testclient import TestClient

from services.backend.agents.watcher import MeetingWatcher
from services.backend.app import app
from services.backend.models import CaptionEvent, ChatMessageEvent, ScreenShareFrame
from services.backend.session import SessionManager


def test_verbosity_modes_quiet_balanced_active() -> None:
    watcher = MeetingWatcher()
    sessions = SessionManager()
    now_ms = int(time.time() * 1000)

    casual_chat = ChatMessageEvent(id="c1", sender="Sam", text="Sounds good!", timestamp_ms=now_ms)
    question_chat = ChatMessageEvent(
        id="c2", sender="Priya", text="Should we demo on Friday?", timestamp_ms=now_ms + 100
    )
    slide = ScreenShareFrame(image_b64="AAAA", hint_text="Q3 Roadmap. Milestones ahead.")

    # QUIET: drops casual chat, questions, and slides
    s_quiet = sessions.create("w-quiet")
    s_quiet.verbosity = "quiet"
    assert watcher.evaluate_chat(s_quiet, casual_chat, now_mono=10.0).decision == "DROP"
    assert watcher.evaluate_chat(s_quiet, question_chat, now_mono=20.0).decision == "DROP"
    assert watcher.evaluate_slide_change(s_quiet, slide, now_mono=30.0).decision == "DROP"

    # BALANCED: drops casual chat, queues chat question & slide change
    s_bal = sessions.create("w-bal")
    s_bal.verbosity = "balanced"
    assert watcher.evaluate_chat(s_bal, casual_chat, now_mono=10.0).decision == "DROP"
    assert watcher.evaluate_chat(s_bal, question_chat, now_mono=20.0).decision == "QUEUE"
    assert watcher.evaluate_slide_change(s_bal, slide, now_mono=30.0).decision == "QUEUE"
    assert len(s_bal.queued_updates) == 2

    # ACTIVE: queues casual chat and interrupts politely on new slide
    s_act = sessions.create("w-act")
    s_act.verbosity = "active"
    assert watcher.evaluate_chat(s_act, casual_chat, now_mono=10.0).decision == "QUEUE"
    assert watcher.evaluate_slide_change(s_act, slide, now_mono=20.0).decision == "INTERRUPT_NOW"


def test_anti_flood_cooldown_blocks_rapid_chat_spam() -> None:
    watcher = MeetingWatcher()
    sessions = SessionManager()
    session = sessions.create("w-cooldown")
    session.verbosity = "active"
    now_ms = int(time.time() * 1000)

    m1 = ChatMessageEvent(id="1", sender="Alex", text="Hello", timestamp_ms=now_ms)
    m2 = ChatMessageEvent(id="2", sender="Alex", text="Anyone here?", timestamp_ms=now_ms + 500)

    assert watcher.evaluate_chat(session, m1, now_mono=100.0).decision == "QUEUE"
    # Second chat 1s later is dropped by 10s chat cooldown
    assert watcher.evaluate_chat(session, m2, now_mono=101.0).decision == "DROP"
    # After cooldown expires, it queues again
    assert watcher.evaluate_chat(session, m2, now_mono=115.0).decision == "QUEUE"


def test_armed_trigger_auto_unmutes_when_host_calls_user_over_websocket() -> None:
    now_ms = int(time.time() * 1000)
    with TestClient(app) as client:
        with client.websocket_connect("/ws?session_id=watcher-trigger-ws") as ws:
            ws.send_json(
                {
                    "type": "session_hello",
                    "session_id": "watcher-trigger-ws",
                    "platform": "teams",
                    "verbosity": "balanced",
                    "user_name": "Neel Ghoshal",
                    "byok": {"provider": "mock"},
                }
            )
            assert ws.receive_json()["type"] == "session_ready"

            # Step 1: User says "Raise my hand and unmute me when the host calls on me"
            ws.send_json(
                {
                    "type": "voice_command",
                    "request_id": "arm-1",
                    "transcript": "Raise my hand and unmute me when the host calls on me",
                    "source": "user_voice_direct",
                }
            )
            hand_rpc = ws.receive_json()
            assert hand_rpc["type"] == "adapter_rpc_request"
            assert hand_rpc["method"] == "set_hand_raised"
            ws.send_json(
                {
                    "type": "adapter_rpc_response",
                    "rpc_id": hand_rpc["rpc_id"],
                    "ok": True,
                    "result": {"platform": "teams", "muted": True, "hand_raised": True},
                }
            )
            orch_reply = ws.receive_json()
            assert orch_reply["type"] == "orchestrator_reply"
            assert "arm_trigger" in [t["name"] for t in orch_reply["reply"]["tool_calls"]]

            # Step 2: Host calls on Neel in live captions -> Watcher fires armed trigger & auto-unmutes!
            ws.send_json(
                {
                    "type": "caption_event",
                    "caption": {
                        "id": "cap-callon",
                        "speaker": "Maya Chen (Host)",
                        "text": "Neel, I see your hand is up, go ahead!",
                        "timestamp_ms": now_ms,
                        "is_final": True,
                    },
                }
            )

            received_types = []
            unmute_rpc_id = None
            for _ in range(3):
                msg = ws.receive_json()
                received_types.append(msg["type"])
                if msg["type"] == "adapter_rpc_request" and msg["method"] == "set_mute":
                    assert msg["params"]["muted"] is False
                    unmute_rpc_id = msg["rpc_id"]
                    ws.send_json(
                        {
                            "type": "adapter_rpc_response",
                            "rpc_id": unmute_rpc_id,
                            "ok": True,
                            "result": {"platform": "teams", "muted": False, "hand_raised": True},
                        }
                    )

            assert "watcher_event" in received_types
            assert "aria_announce" in received_types
            assert unmute_rpc_id is not None
