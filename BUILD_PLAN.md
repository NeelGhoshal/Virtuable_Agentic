# Virtuable Agentic — Engineering Build Plan

> **Core Architectural Principle**: Combine a **zero-ML browser motion/stability gate** with a **gesture-tuned Visual LLM (Option A: Prompt + Few-Shot + Constrained JSON Output)** and isolate all meeting controls behind a standardized **Python MCP Server** deployed on **Render's Free Plan** so anyone can use the app with zero local Python or local model installs.

---

## 1. System Architecture

The system splits cleanly into four planes: **Shared Browser Core (`packages/core`)**, **Dual Frontends (Prop Sandbox + Chrome MV3 Extension)**, **Render Free-Tier Cloud Backend (FastAPI + Python MCP Server)**, and **Free-Tier Cloud AI Services (LLM / VLM / STT)**.

```mermaid
flowchart LR
    subgraph User["User & Assistive Tech"]
        Cam["Webcam (Hand Gestures)"]
        Mic["Mic (Push-to-Talk / Voice)"]
        SR["Screen Reader (NVDA / JAWS / VoiceOver)"]
        Audio["Audio Output (Earcons + Ducked Meeting Audio)"]
    end

    subgraph Client["Shared Browser Core (packages/core)"]
        Gate["Zero-ML Pixel-Diff Stability Gate (~2 ms)\nMotion -> Held Steady 350 ms -> ROI Crop 256x256"]
        Adapter["MeetingAdapter Interface (Sandbox App OR Chrome Ext: Meet / Teams)"]
        Observers["Observers (Captions, Chat, Roster, Screen Share)"]
        AriaIO["ARIA Live Regions + Earcon & Ducking Engine"]
    end

    subgraph Backend["Render Free-Tier Cloud Backend (Python FastAPI + MCP Server)"]
        SandboxHost["Static Host: Prop Meeting Sandbox (apps/sandbox)"]
        subgraph Control["MCP Control Plane (Session-Scoped)"]
            Tools["Standardized MCP Tools (Action, Read, Watcher)"]
            Guard["Safety & Confirmation Gate"]
        end
        subgraph Agents["Agentic AI Runtime (Free Cloud APIs Only)"]
            GestVLM["Gesture-Tuned VLM Classifier (Option A)\nConstrained JSON + Few-Shot Calibration"]
            STT["Cloud / Browser STT (Web Speech API / Groq Whisper Free)"]
            Orch["Orchestrator Agent (Tool-Use Loop)"]
            Ctx["Context Agent (Rolling Captions + Chat)"]
            Desc["Describer Agent (VLM Slide Reader)"]
            Watch["Meeting Watcher & Interrupt Policy"]
        end
    end

    Cam --> Gate
    Gate -->|"Cropped 256x256 JPEG / 2x2 Filmstrip over WSS"| GestVLM
    GestVLM -->|"Constrained Action + Framing Cue"| Adapter
    GestVLM -->|"Distinct Earcons + Framing Audio"| AriaIO

    Mic --> STT --> Orch
    Orch <--> Guard
    Guard <--> Tools
    Tools <-->|"Authenticated WSS (wss://*.onrender.com/ws)"| Adapter

    Observers -->|"Untrusted Data Stream"| Ctx
    Observers -->|"Changed Slide Frames"| Desc
    Observers -->|"Meeting Events"| Watch

    Orch --> Ctx
    Orch --> Desc
    Orch -->|"Arm Conditional Rules"| Watch
    Watch -->|"Interrupt / Queue / Drop"| AriaIO
    Orch -->|"ARIA Announcements & Confirm Prompts"| AriaIO

    AriaIO --> SR
    AriaIO --> Audio
```

### Trust & Latency Boundaries

| Path | Latency Target | Network Required? | Allowed to Mutate Meeting State? |
| :--- | :--- | :--- | :--- |
| **Gesture Path (VLM-Only, Option A)** (Pixel Gate -> 256×256 Crop -> Tuned Cloud VLM) | `~500 – 900 ms` | Yes (Render + Free Cloud VLM API) | Yes (mute, hand raise, confirm/cancel, PTT — confidence `>= 0.85` + cooldown) |
| **Keyboard Fallback Shortcuts** (Browser-local) | `< 50 ms` | No (works offline / during Render wake-up) | Yes (mute, hand raise, confirm/cancel, stop speech) |
| **Voice Orchestrator** (STT -> Cloud LLM -> MCP) | `1.0 – 2.5 s` | Yes (Render + Free Cloud LLM API) | Only via MCP Gate (irreversible actions require confirmation) |
| **Context & Describer Agents** | `1.5 – 4.0 s` | Yes (Render + Free Cloud LLM/VLM API) | **No** (strictly read-only; outputs are data, never commands) |
| **Meeting Watcher** | `200 ms – 1.5 s` | Optional lightweight Cloud LLM | **No** (except executing explicit user-armed triggers with TTL + audio cue) |

---

## 2. Repository Layout & Confirmed ($0 / Render Free-Tier) Stack

```text
Virtuable_Agentic/
├── packages/
│   ├── protocol/                  # Shared JSON/TS schemas (WSS messages, VLM gesture responses, MCP payloads)
│   └── core/                      # Shared browser SDK: Pixel-Diff Gate, ROI/Filmstrip cropper, earcons, audio ducking, ARIA overlay, WSS client, MeetingAdapter interface
├── apps/
│   ├── sandbox/                   # Prop Meeting Sandbox web app (Vite + TS, served statically by Render for instant public demo & testing)
│   └── extension/                 # Chrome Manifest V3 extension (Vite + TS) wrapping packages/core for Google Meet & Teams tabs
├── services/
│   └── backend/                   # Single lightweight Python service (Render Free Tier, <120MB RAM)
│       ├── mcp_server/            # Python MCP server (Streamable HTTP / SSE) + confirmation gate
│       ├── agents/                # Gesture VLM Classifier (Option A), Orchestrator, Context, Describer, Watcher + Model Router
│       ├── session/               # Multi-user ephemeral session manager (per-WebSocket isolation)
│       └── app.py                 # FastAPI entrypoint (serves apps/sandbox + WSS bridge + MCP + /health + Gesture/STT endpoints)
├── evals/                         # Gesture, prompt-injection, slide VLM, and watcher benchmarks
├── render.yaml                    # Render Free-Tier Blueprint (one-click deploy)
└── docs/                          # Co-design protocol and evaluation rubric
```

---

## 3. Phased Build Roadmap

1. **Phase 1 — Shared Core + VLM-Only Gesture Pipeline (Option A) + Prop Meeting Sandbox + Chrome MV3 Extension**:
   - `packages/protocol` + `packages/core` (zero-ML pixel-diff stability gate, `256×256` ROI cropper + 2×2 filmstrip builder, Web Audio earcons, audio ducking, ARIA live regions, keyboard fallbacks, WSS client, `MeetingAdapter` interface).
   - `services/backend` (FastAPI + Render `render.yaml`, multi-user `MeetingSession`, `/health`, `/ws`, Option A Gesture-Tuned VLM Classifier with Gemini Free Tier + Groq/OpenRouter fallback + deterministic mock fallback).
   - `apps/sandbox` (Prop Meeting Website served by Render with live webcam, motion-gate visualizer, few-shot calibration, simulated captions/chat/prompt-injection tests, and sample slide deck).
   - `apps/extension` (Chrome MV3 extension wrapping `packages/core` with `GoogleMeetAdapter` + accessible popup).
2. **Phase 2 — Python MCP Control Server + Voice Orchestrator**:
   - Session-scoped MCP tools (`set_mute`, `set_hand_raised`, `set_camera`, `list_participants`, `draft_chat_message`, `confirm_action`, `request_leave_meeting`, `get_meeting_state`), confirmation gate, free STT + Orchestrator tool-use loop, and `evals/injection-bench`.
3. **Phase 3 — Context Agent (Captions & Chat Memory)**:
   - Live caption/chat ingestion, rolling memory, speaker-attributed Q&A, automatic privacy wipe on disconnect.
4. **Phase 4 — Describer Agent (Screen Share VLM)**:
   - Browser slide-change detector + verbatim-first VLM slide & chart reader + 3-slide follow-up memory + `evals/slide-bench`.
5. **Phase 5 — Meeting Watcher, Interrupt Policy & Teams Adapter**:
   - Event bus, `Quiet`/`Balanced`/`Active` interrupt policy, user-armed triggers (*"unmute me when called on"*), and `MicrosoftTeamsAdapter`.
6. **Phase 6 — Evaluation & Co-Design Study**:
   - Track action completion time, false gesture triggers/hr, slide description accuracy, interruption helpfulness vs. annoyance, and Free vs. Paid model benchmarks.
