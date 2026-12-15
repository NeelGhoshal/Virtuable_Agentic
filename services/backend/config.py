from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    gesture_vlm_provider: str = os.getenv("GESTURE_VLM_PROVIDER", "gemini").strip().lower()
    gesture_vlm_model: str = os.getenv("GESTURE_VLM_MODEL", "gemini-2.5-flash").strip()
    gemini_api_key: str = os.getenv("GEMINI_API_KEY", "").strip()
    groq_api_key: str = os.getenv("GROQ_API_KEY", "").strip()
    openrouter_api_key: str = os.getenv("OPENROUTER_API_KEY", "").strip()
    groq_vlm_model: str = os.getenv(
        "GROQ_VLM_MODEL", "meta-llama/llama-4-scout-17b-16e-instruct"
    ).strip()
    openrouter_vlm_model: str = os.getenv(
        "OPENROUTER_VLM_MODEL", "google/gemini-2.0-flash-exp:free"
    ).strip()
    max_concurrent_sessions: int = int(os.getenv("MAX_CONCURRENT_SESSIONS", "50"))
    min_gesture_interval_sec: float = float(os.getenv("MIN_GESTURE_INTERVAL_SEC", "1.0"))
    vlm_timeout_sec: float = float(os.getenv("VLM_TIMEOUT_SEC", "12.0"))
    server_version: str = "0.1.0-phase1"

    def resolve_default_provider(self) -> tuple[str, str]:
        """Pick configured provider if key exists, otherwise fall back cleanly."""
        if self.gesture_vlm_provider == "gemini" and self.gemini_api_key:
            return ("gemini", self.gesture_vlm_model)
        if self.gesture_vlm_provider == "groq" and self.groq_api_key:
            return ("groq", self.groq_vlm_model)
        if self.gesture_vlm_provider == "openrouter" and self.openrouter_api_key:
            return ("openrouter", self.openrouter_vlm_model)
        # Try any available free-tier key
        if self.gemini_api_key:
            return ("gemini", self.gesture_vlm_model)
        if self.groq_api_key:
            return ("groq", self.groq_vlm_model)
        if self.openrouter_api_key:
            return ("openrouter", self.openrouter_vlm_model)
        return ("mock", "deterministic-demo")


settings = Settings()
