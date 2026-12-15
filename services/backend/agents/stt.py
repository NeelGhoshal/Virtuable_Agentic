from __future__ import annotations

from typing import Optional

import httpx

from ..config import Settings, settings as default_settings


class GroqWhisperSTT:
    """Zero-local-RAM cloud STT using Groq's Free Tier Whisper (whisper-large-v3-turbo)."""

    def __init__(self, app_settings: Settings = default_settings) -> None:
        self._settings = app_settings
        self._http: Optional[httpx.AsyncClient] = None

    def _get_http(self) -> httpx.AsyncClient:
        if self._http is None or self._http.is_closed:
            self._http = httpx.AsyncClient(timeout=httpx.Timeout(15.0))
        return self._http

    async def close(self) -> None:
        if self._http is not None and not self._http.is_closed:
            await self._http.aclose()
        self._http = None

    async def transcribe(
        self,
        audio_bytes: bytes,
        filename: str = "command.webm",
        content_type: str = "audio/webm",
        override_api_key: Optional[str] = None,
    ) -> dict[str, str]:
        api_key = (override_api_key or self._settings.groq_api_key).strip()
        if not api_key:
            raise ValueError(
                "No GROQ_API_KEY configured for Whisper STT. Use Chrome Web Speech API or supply a Groq key."
            )

        resp = await self._get_http().post(
            "https://api.groq.com/openai/v1/audio/transcriptions",
            headers={"Authorization": f"Bearer {api_key}"},
            data={
                "model": self._settings.groq_stt_model,
                "language": "en",
                "response_format": "json",
            },
            files={"file": (filename, audio_bytes, content_type)},
        )
        resp.raise_for_status()
        data = resp.json()
        return {
            "text": str(data.get("text", "")).strip(),
            "provider": "groq",
            "model": self._settings.groq_stt_model,
        }
