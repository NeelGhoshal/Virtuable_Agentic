from __future__ import annotations

from fastapi.testclient import TestClient

from services.backend.agents.gesture_vlm import parse_vlm_json
from services.backend.app import app


def test_parse_vlm_json_handles_fences_and_clamping() -> None:
    raw = '```json\n{"gesture":"toggle_mute","confidence":1.4,"hand_position":"LEFT","reason":"closed fist"}\n```'
    parsed = parse_vlm_json(raw)
    assert parsed["gesture"] == "TOGGLE_MUTE"
    assert parsed["confidence"] == 1.0
    assert parsed["hand_position"] == "left"
    assert parsed["reason"] == "closed fist"


def test_parse_vlm_json_rejects_unknown_gesture() -> None:
    parsed = parse_vlm_json('{"gesture":"LEAVE_CALL","confidence":0.99,"hand_position":"center"}')
    assert parsed["gesture"] == "NONE"


def test_health_endpoint() -> None:
    with TestClient(app) as client:
        resp = client.get("/health")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "ok"
        assert "default_provider" in body


def test_http_gesture_classify_mock() -> None:
    with TestClient(app) as client:
        resp = client.post(
            "/api/gesture/classify",
            json={
                "image_b64": "AAAA",
                "capture_mode": "single",
                "byok": {"provider": "mock"},
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["provider"] == "mock"
        assert body["gesture"] == "NONE"


def test_websocket_session_lifecycle_and_ephemeral_cleanup() -> None:
    with TestClient(app) as client:
        with client.websocket_connect("/ws?session_id=test-session-1234") as ws:
            ws.send_json(
                {
                    "type": "session_hello",
                    "session_id": "test-session-1234",
                    "platform": "sandbox",
                    "verbosity": "balanced",
                    "byok": {"provider": "mock"},
                }
            )
            ready = ws.receive_json()
            assert ready["type"] == "session_ready"
            assert ready["active_provider"] == "mock"

            ws.send_json(
                {
                    "type": "set_calibration",
                    "examples": [
                        {"gesture": "TOGGLE_MUTE", "image_b64": "AAAA", "label": "fist"}
                    ],
                }
            )
            ack = ws.receive_json()
            assert ack == {"type": "calibration_ack", "count": 1}

            ws.send_json(
                {
                    "type": "gesture_frame",
                    "request_id": "req-1",
                    "image_b64": "AAAA",
                    "capture_mode": "single",
                    "timestamp_ms": 1000,
                }
            )
            res = ws.receive_json()
            assert res["type"] == "gesture_result"
            assert res["request_id"] == "req-1"
            assert res["result"]["provider"] == "mock"

        # Verify ephemeral session was wiped immediately on disconnect
        health = client.get("/health").json()
        assert health["active_sessions"] == 0


def test_mcp_tools_endpoint() -> None:
    with TestClient(app) as client:
        resp = client.get("/api/mcp/tools")
        assert resp.status_code == 200
        body = resp.json()
        assert body["server"] == "virtuable-meeting-controls"
        names = {t["name"] for t in body["tools"]}
        assert "draft_chat_message" in names
        assert "request_leave_meeting" in names
        assert "send_chat" not in names
        assert "leave" not in names


def test_websocket_voice_command_with_adapter_rpc_roundtrip() -> None:
    with TestClient(app) as client:
        with client.websocket_connect("/ws?session_id=voice-rpc-session") as ws:
            ws.send_json(
                {
                    "type": "session_hello",
                    "session_id": "voice-rpc-session",
                    "platform": "sandbox",
                    "verbosity": "balanced",
                    "byok": {"provider": "mock"},
                }
            )
            assert ws.receive_json()["type"] == "session_ready"

            ws.send_json(
                {
                    "type": "voice_command",
                    "request_id": "v-1",
                    "transcript": "Who's here?",
                    "source": "user_voice_direct",
                }
            )

            # Backend MCP tool asks client adapter for participants over WSS
            rpc_req = ws.receive_json()
            assert rpc_req["type"] == "adapter_rpc_request"
            assert rpc_req["method"] == "list_participants"

            ws.send_json(
                {
                    "type": "adapter_rpc_response",
                    "rpc_id": rpc_req["rpc_id"],
                    "ok": True,
                    "result": [
                        {"id": "p1", "display_name": "Maya Chen", "role": "host"},
                        {"id": "p2", "display_name": "Sam Patel", "role": "presenter"},
                    ],
                }
            )

            reply_msg = ws.receive_json()
            assert reply_msg["type"] == "orchestrator_reply"
            assert reply_msg["request_id"] == "v-1"
            assert "Maya Chen" in reply_msg["reply"]["reply_text"]
            assert "Sam Patel" in reply_msg["reply"]["reply_text"]
