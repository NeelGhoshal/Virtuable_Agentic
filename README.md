# Virtuable Agentic

Accessibility-first, multi-agent virtual meeting assistant for blind and low-vision users—evolving the original [Virtuable](https://github.com/NeelGhoshal/Virtuable) hackathon project into a **Render Free-Tier deployable**, platform-agnostic system powered by a **Python MCP Control Server**, **VLM-Only Gesture Detection (Option A)**, screen-reader-harmonious ARIA live regions, distinct Web Audio earcons, and both a **Prop Meeting Sandbox** and a **Chrome MV3 Extension (Google Meet & Microsoft Teams Web)**.

See [BUILD_PLAN.md](BUILD_PLAN.md) for the complete architectural design and [docs/co-design-protocol.md](docs/co-design-protocol.md) for the user-study protocol.

## Implemented Capabilities (Phases 1–6)

1. **VLM-Only Gesture Pipeline (Option A):** Browser zero-ML pixel-diff stability gate (`64×36` grayscale, 350 ms hold) -> cropped `256×256` ROI JPEG (or `320×320` 2×2 temporal filmstrip) -> constrained-JSON Cloud VLM (`Gemini Free Tier` / `Groq` / `OpenRouter` + few-shot user calibration) + offline `<50 ms` keyboard fallbacks (`Alt+Shift+M/H/G/V/Y`, `Escape`).
2. **Python MCP Control Server & Voice Orchestrator:** Official `FastMCP("virtuable-meeting-controls")` tool catalog (`set_mute`, `set_hand_raised`, `set_camera`, `list_participants`, `get_meeting_state`, `draft_chat_message`, `request_leave_meeting`, `arm_trigger`, `query_meeting_context`, `describe_current_slide`, `get_queued_updates`), hard confirmation gates (gesture-locked leave, readback-before-send chat), prompt-injection isolation, and dual free STT (**Chrome Web Speech API** + **Groq Free Whisper**).
3. **Read-Only Context Agent:** Live caption revision deduplication, rolling 10-minute verbatim memory + episodic summaries, speaker-attributed Q&A (*"What did I miss?"*, *"What deadline did Sam mention?"*, *"What's the question in chat?"*), and automatic privacy wipe on disconnect.
4. **Read-Only Describer Agent (Screen Share VLM):** Local zero-LLM slide-change detector (1.5 s settle window), 3-slide rolling cache, and verbatim-text-first + exact-chart-value narration.
5. **Meeting Watcher, Interrupt Policy & Multi-Platform Portability:** `Quiet` / `Balanced` / `Active` verbosity modes, anti-flood cooldowns, one-shot user-armed conditional triggers (*"Raise my hand and unmute me when the host calls on me"*), plus both **Google Meet** and **Microsoft Teams Web** adapters in the Chrome MV3 extension.
6. **Evaluation Harness & Local Telemetry:** Privacy-safe browser-local `TelemetryTracker` (JSONL export of action latency, false gesture flags, and interruption helpfulness ratings) plus automated benchmarks (`evals/run_all_evals.py`).

## Quick Start (Local)

```powershell
# 1. Install JS workspaces & build protocol, core, sandbox, and Chrome extension
npm install
npm run build

# 2. Create Python virtualenv & install lightweight backend dependencies
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r services/backend/requirements.txt

# 3. Copy .env.example -> .env and add your free GEMINI_API_KEY (and optional GROQ_API_KEY)
Copy-Item .env.example .env

# 4. Run the unified Render-ready backend (serves Prop Meeting Sandbox at http://127.0.0.1:8000)
uvicorn services.backend.app:app --host 127.0.0.1 --port 8000
```

## Run All Tests & Benchmarks

```powershell
# TypeScript core unit tests (MotionGateCore, SlideChangeCore, TelemetryTracker)
npm run test:core

# Unified Python evaluation scorecard (Backend, Prompt-Injection, Slide WER, Watcher Replay)
.\.venv\Scripts\python.exe evals/run_all_evals.py
```

## Load the Chrome MV3 Extension (Google Meet & Microsoft Teams Web)
1. Run `npm run build:extension`.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `apps/extension/dist`.
3. Click the extension icon to point it at your Render URL (or `http://127.0.0.1:8000`), choose your STT engine, and enable gesture detection.

## Deploy to Render (Free Tier)
1. Push this repo to GitHub (`.env` is strictly gitignored).
2. In Render, choose **New -> Blueprint** and select [render.yaml](render.yaml).
3. Add `GEMINI_API_KEY` (and optionally `GROQ_API_KEY`) in Render's Environment Variables.
4. Render builds `apps/sandbox` and hosts both the public Prop Meeting Sandbox (`/`) and the WebSocket + MCP backend (`/ws`, `/api/mcp/tools`, `/health`) within the 512 MB Free Plan.
