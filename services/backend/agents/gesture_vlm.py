from __future__ import annotations

import json
import re
import time
from typing import Any, Optional

import httpx

from ..config import Settings, settings as default_settings
from ..models import (
    ByokConfig,
    CalibrationExample,
    CaptureMode,
    GestureClassification,
)

GESTURE_SYSTEM_PROMPT = """You are a precision real-time hand-gesture classifier for Virtuable, an accessibility assistant for blind and low-vision users in online meetings.

Classify ONLY intentional, deliberate hand gestures held up toward the webcam.
Return STRICT JSON with keys:
- "gesture": one of ["TOGGLE_MUTE", "TOGGLE_HAND", "CONFIRM", "CANCEL", "PUSH_TO_TALK", "NONE"]
- "confidence": float from 0.0 to 1.0
- "hand_position": one of ["center", "left", "right", "top", "bottom", "cut_off", "not_visible"]
- "reason": brief 3-6 word visual observation

Gesture mapping (unless overridden by user calibration photos):
- TOGGLE_MUTE: Closed fist raised clearly toward camera.
- TOGGLE_HAND: Open palm with fingers spread, raised clearly toward camera (like raising a hand / stop palm).
- CONFIRM: Clear thumbs-up gesture.
- CANCEL: Clear thumbs-down gesture.
- PUSH_TO_TALK: Victory / peace sign (two fingers raised in a V).
- NONE: No intentional hand gesture. ALWAYS return NONE for head nods, shifting posture, touching face/glasses, drinking, typing, or empty/unclear motion.

Critical accessibility rules:
1. Be conservative against false triggers: if uncertain or no clear hand gesture is present, return "NONE" with low confidence.
2. If a hand is visible near a frame edge or partially cropped out, set "hand_position" accurately ("left", "right", "top", "bottom", or "cut_off") so we can give the blind user audio framing guidance.
3. Output ONLY valid JSON. No markdown fences, no extra prose."""

GEMINI_RESPONSE_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "gesture": {
            "type": "STRING",
            "enum": [
                "TOGGLE_MUTE",
                "TOGGLE_HAND",
                "CONFIRM",
                "CANCEL",
                "PUSH_TO_TALK",
                "NONE",
            ],
        },
        "confidence": {"type": "NUMBER"},
        "hand_position": {
            "type": "STRING",
            "enum": [
                "center",
                "left",
                "right",
                "top",
                "bottom",
                "cut_off",
                "not_visible",
            ],
        },
        "reason": {"type": "STRING"},
    },
    "required": ["gesture", "confidence", "hand_position"],
}

VALID_GESTURES = {
    "TOGGLE_MUTE",
    "TOGGLE_HAND",
    "CONFIRM",
    "CANCEL",
    "PUSH_TO_TALK",
    "NONE",
}
VALID_POSITIONS = {
    "center",
    "left",
    "right",
    "top",
    "bottom",
    "cut_off",
    "not_visible",
}


def parse_vlm_json(raw_text: str) -> dict[str, Any]:
    """Robustly parse constrained JSON output from any VLM provider."""
    cleaned = raw_text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)

    try:
        data = json.loads(cleaned)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", cleaned, flags=re.DOTALL)
        if not match:
            return {
                "gesture": "NONE",
                "confidence": 0.0,
                "hand_position": "not_visible",
                "reason": "unparseable_vlm_output",
            }
        data = json.loads(match.group(0))

    gesture = str(data.get("gesture", "NONE")).upper().strip()
    if gesture not in VALID_GESTURES:
        gesture = "NONE"

    try:
        confidence = float(data.get("confidence", 0.0))
    except (TypeError, ValueError):
        confidence = 0.0
    confidence = max(0.0, min(1.0, confidence))

    pos = str(data.get("hand_position", "not_visible")).lower().strip()
    if pos not in VALID_POSITIONS:
        pos = "center" if gesture != "NONE" else "not_visible"

    reason = str(data.get("reason", ""))[:80] or None
    return {
        "gesture": gesture,
        "confidence": round(confidence, 3),
        "hand_position": pos,
        "reason": reason,
    }


class GestureVLMClassifier:
    """Option A Gesture-Tuned VLM Classifier (Gemini Free Tier / Groq / OpenRouter / Demo Mock)."""

    def __init__(self, app_settings: Settings = default_settings) -> None:
        self._settings = app_settings
        self._http: Optional[httpx.AsyncClient] = None

    def _get_http(self) -> httpx.AsyncClient:
        if self._http is None or self._http.is_closed:
            self._http = httpx.AsyncClient(
                timeout=httpx.Timeout(self._settings.vlm_timeout_sec),
                limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
            )
        return self._http

    async def close(self) -> None:
        if self._http is not None and not self._http.is_closed:
            await self._http.aclose()
        self._http = None

    def resolve_provider(self, byok: Optional[ByokConfig]) -> tuple[str, str, str]:
        """Return (provider, model, api_key) honoring per-session BYOK first."""
        if byok and byok.provider:
            p = byok.provider.lower()
            if p == "mock":
                return ("mock", "deterministic-demo", "")
            key = (byok.api_key or "").strip()
            if p == "gemini" and key:
                return ("gemini", byok.model or self._settings.gesture_vlm_model, key)
            if p == "groq" and key:
                return ("groq", byok.model or self._settings.groq_vlm_model, key)
            if p == "openrouter" and key:
                return ("openrouter", byok.model or self._settings.openrouter_vlm_model, key)

        provider, model = self._settings.resolve_default_provider()
        if provider == "gemini":
            return ("gemini", model, self._settings.gemini_api_key)
        if provider == "groq":
            return ("groq", model, self._settings.groq_api_key)
        if provider == "openrouter":
            return ("openrouter", model, self._settings.openrouter_api_key)
        return ("mock", "deterministic-demo", "")

    async def classify(
        self,
        image_b64: str,
        capture_mode: CaptureMode = "single",
        calibration: Optional[list[CalibrationExample]] = None,
        byok: Optional[ByokConfig] = None,
    ) -> GestureClassification:
        started = time.perf_counter()
        provider, model, api_key = self.resolve_provider(byok)
        examples = (calibration or [])[:5]

        if provider == "mock":
            return self._classify_mock(started, capture_mode)

        try:
            if provider == "gemini":
                parsed = await self._call_gemini(
                    api_key=api_key,
                    model=model,
                    image_b64=image_b64,
                    capture_mode=capture_mode,
                    examples=examples,
                )
            elif provider == "groq":
                parsed = await self._call_openai_compat(
                    endpoint="https://api.groq.com/openai/v1/chat/completions",
                    api_key=api_key,
                    model=model,
                    image_b64=image_b64,
                    capture_mode=capture_mode,
                    examples=examples,
                )
            elif provider == "openrouter":
                parsed = await self._call_openai_compat(
                    endpoint="https://openrouter.ai/api/v1/chat/completions",
                    api_key=api_key,
                    model=model,
                    image_b64=image_b64,
                    capture_mode=capture_mode,
                    examples=examples,
                    extra_headers={
                        "HTTP-Referer": "https://virtuable-agentic.onrender.com",
                        "X-Title": "Virtuable Agentic",
                    },
                )
            else:
                return self._classify_mock(started, capture_mode)

            latency_ms = int((time.perf_counter() - started) * 1000)
            return GestureClassification(
                gesture=parsed["gesture"],
                confidence=parsed["confidence"],
                hand_position=parsed["hand_position"],
                latency_ms=latency_ms,
                provider=provider,
                model=model,
                reason=parsed.get("reason"),
            )
        except Exception as exc:
            # Try automatic fallback to Groq if Gemini rate-limits and a Groq key is configured
            if (
                provider == "gemini"
                and not (byok and byok.api_key)
                and self._settings.groq_api_key
            ):
                try:
                    parsed = await self._call_openai_compat(
                        endpoint="https://api.groq.com/openai/v1/chat/completions",
                        api_key=self._settings.groq_api_key,
                        model=self._settings.groq_vlm_model,
                        image_b64=image_b64,
                        capture_mode=capture_mode,
                        examples=examples,
                    )
                    latency_ms = int((time.perf_counter() - started) * 1000)
                    return GestureClassification(
                        gesture=parsed["gesture"],
                        confidence=parsed["confidence"],
                        hand_position=parsed["hand_position"],
                        latency_ms=latency_ms,
                        provider="groq-fallback",
                        model=self._settings.groq_vlm_model,
                        reason=parsed.get("reason"),
                    )
                except Exception:
                    pass

            latency_ms = int((time.perf_counter() - started) * 1000)
            return GestureClassification(
                gesture="NONE",
                confidence=0.0,
                hand_position="not_visible",
                latency_ms=latency_ms,
                provider=provider,
                model=model,
                reason=f"vlm_error: {type(exc).__name__}",
            )

    def _classify_mock(
        self, started: float, capture_mode: CaptureMode
    ) -> GestureClassification:
        """Safe no-key fallback so UI, motion gate, and WSS can be tested without an API key."""
        latency_ms = int((time.perf_counter() - started) * 1000)
        return GestureClassification(
            gesture="NONE",
            confidence=0.0,
            hand_position="center",
            latency_ms=latency_ms,
            provider="mock",
            model="deterministic-demo",
            reason=f"No VLM API key configured ({capture_mode} frame received cleanly)",
        )

    async def _call_gemini(
        self,
        api_key: str,
        model: str,
        image_b64: str,
        capture_mode: CaptureMode,
        examples: list[CalibrationExample],
    ) -> dict[str, Any]:
        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/"
            f"{model}:generateContent?key={api_key}"
        )

        parts: list[dict[str, Any]] = []
        if examples:
            parts.append(
                {
                    "text": (
                        "User-calibrated reference gestures in this user's lighting. "
                        "Use these visual exemplars first when matching:"
                    )
                }
            )
            for ex in examples:
                parts.append({"text": f"Reference gesture = {ex.gesture}:"})
                parts.append(
                    {
                        "inlineData": {
                            "mimeType": "image/jpeg",
                            "data": ex.image_b64,
                        }
                    }
                )

        mode_hint = (
            "The target image is a 2x2 temporal filmstrip ordered top-left, top-right, "
            "bottom-left, bottom-right over 0.6s. Classify the gesture performed."
            if capture_mode == "filmstrip"
            else "Classify the hand gesture in this cropped webcam frame."
        )
        parts.append({"text": mode_hint})
        parts.append({"inlineData": {"mimeType": "image/jpeg", "data": image_b64}})

        payload = {
            "systemInstruction": {"parts": [{"text": GESTURE_SYSTEM_PROMPT}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": {
                "temperature": 0.0,
                "maxOutputTokens": 64,
                "responseMimeType": "application/json",
                "responseSchema": GEMINI_RESPONSE_SCHEMA,
            },
        }

        resp = await self._get_http().post(url, json=payload)
        resp.raise_for_status()
        body = resp.json()
        text = (
            body.get("candidates", [{}])[0]
            .get("content", {})
            .get("parts", [{}])[0]
            .get("text", "")
        )
        return parse_vlm_json(text)

    async def _call_openai_compat(
        self,
        endpoint: str,
        api_key: str,
        model: str,
        image_b64: str,
        capture_mode: CaptureMode,
        examples: list[CalibrationExample],
        extra_headers: Optional[dict[str, str]] = None,
    ) -> dict[str, Any]:
        content: list[dict[str, Any]] = []
        for ex in examples:
            content.append({"type": "text", "text": f"Reference gesture = {ex.gesture}:"})
            content.append(
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:image/jpeg;base64,{ex.image_b64}"},
                }
            )

        mode_hint = (
            "2x2 temporal filmstrip (top-left -> top-right -> bottom-left -> bottom-right). "
            "Return strict JSON only."
            if capture_mode == "filmstrip"
            else "Classify the hand gesture in this cropped webcam frame. Return strict JSON only."
        )
        content.append({"type": "text", "text": mode_hint})
        content.append(
            {
                "type": "image_url",
                "image_url": {"url": f"data:image/jpeg;base64,{image_b64}"},
            }
        )

        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            **(extra_headers or {}),
        }
        payload = {
            "model": model,
            "temperature": 0.0,
            "max_tokens": 64,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": GESTURE_SYSTEM_PROMPT},
                {"role": "user", "content": content},
            ],
        }

        resp = await self._get_http().post(endpoint, headers=headers, json=payload)
        resp.raise_for_status()
        body = resp.json()
        text = body.get("choices", [{}])[0].get("message", {}).get("content", "")
        return parse_vlm_json(text)
