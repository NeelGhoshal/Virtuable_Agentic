from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

_REPO_ROOT = Path(__file__).resolve().parents[2]
load_dotenv(_REPO_ROOT / ".env", override=False)


@dataclass(frozen=True)
class Settings:
    gesture_vlm_provider: str = os.getenv("GESTURE_VLM_PROVIDER", "gemini").strip().lower()
    gesture_vlm_model: str = os.getenv("GESTURE_VLM_MODEL", "gemini-2.5-flash").strip()
    orchestrator_provider: str = os.getenv("ORCHESTRATOR_PROVIDER", "gemini").strip().lower()
    orchestrator_model: str = os.getenv("ORCHESTRATOR_MODEL", "gemini-2.5-flash").strip()
    gemini_api_key: str = os.getenv("GEMINI_API_KEY", "").strip()
    groq_api_key: str = os.getenv("GROQ_API_KEY", "").strip()
    openrouter_api_key: str = os.getenv("OPENROUTER_API_KEY", "").strip()
    groq_vlm_model: str = os.getenv(
        "GROQ_VLM_MODEL", "meta-llama/llama-4-scout-17b-16e-instruct"
    ).strip()
    groq_orchestrator_model: str = os.getenv(
        "GROQ_ORCHESTRATOR_MODEL", "llama-3.3-70b-versatile"
    ).strip()
    groq_stt_model: str = os.getenv("GROQ_STT_MODEL", "whisper-large-v3-turbo").strip()
    openrouter_vlm_model: str = os.getenv(
        "OPENROUTER_VLM_MODEL", "google/gemini-2.0-flash-exp:free"
    ).strip()
    max_concurrent_sessions: int = int(os.getenv("MAX_CONCURRENT_SESSIONS", "50"))
    min_gesture_interval_sec: float = float(os.getenv("MIN_GESTURE_INTERVAL_SEC", "1.0"))
    confirmation_ttl_sec: float = float(os.getenv("CONFIRMATION_TTL_SEC", "25.0"))
    vlm_timeout_sec: float = float(os.getenv("VLM_TIMEOUT_SEC", "12.0"))
    server_version: str = "0.3.0-phase3"

    def resolve_default_provider(self) -> tuple[str, str]:
        """Pick configured VLM provider if key exists, otherwise fall back cleanly."""
        if self.gesture_vlm_provider == "gemini" and self.gemini_api_key:
            return ("gemini", self.gesture_vlm_model)
        if self.gesture_vlm_provider == "groq" and self.groq_api_key:
            return ("groq", self.groq_vlm_model)
        if self.gesture_vlm_provider == "openrouter" and self.openrouter_api_key:
            return ("openrouter", self.openrouter_vlm_model)
        if self.gemini_api_key:
            return ("gemini", self.gesture_vlm_model)
        if self.groq_api_key:
            return ("groq", self.groq_vlm_model)
        if self.openrouter_api_key:
            return ("openrouter", self.openrouter_vlm_model)
        return ("mock", "deterministic-demo")

    def resolve_orchestrator_provider(self) -> tuple[str, str]:
        """Pick configured Orchestrator LLM provider if key exists, else fallback."""
        if self.orchestrator_provider == "gemini" and self.gemini_api_key:
            return ("gemini", self.orchestrator_model)
        if self.orchestrator_provider == "groq" and self.groq_api_key:
            return ("groq", self.groq_orchestrator_model)
        if self.gemini_api_key:
            return ("gemini", self.orchestrator_model)
        if self.groq_api_key:
            return ("groq", self.groq_orchestrator_model)
        return ("mock", "rule-based-demo")


settings = Settings()
