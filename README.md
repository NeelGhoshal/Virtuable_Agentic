# Virtuable Agentic

Accessibility-first agentic meeting assistant for blind and low-vision users, evolving the original [Virtuable](https://github.com/NeelGhoshal/Virtuable) project into a **Render Free-Tier deployable**, platform-agnostic system with **VLM-Only Gesture Detection (Option A)**, screen-reader-harmonious ARIA live regions, distinct Web Audio earcons, and a Prop Meeting Sandbox + Chrome MV3 Extension.

See [BUILD_PLAN.md](BUILD_PLAN.md) for the complete architecture and 6-phase roadmap.

## Phase 1 Highlights (Implemented)

* **Zero-ML Pixel-Diff Stability Gate (`packages/core`)**: Pure browser math (`64×36` grayscale) waits for a held gesture (`350 ms`) and crops a compact `256×256` ROI JPEG (or `320×320` 2×2 temporal filmstrip) before calling the VLM—cutting API calls by >99%.
* **Gesture-Tuned Cloud VLM Classifier (`services/backend`)**: Option A constrained-JSON classifier supporting **Google Gemini Free Tier**, **Groq Free Tier**, **OpenRouter Free Tier**, optional **few-shot user calibration photos**, and a zero-key demo mock mode.
* **Accessible I/O (`packages/core`)**: `aria-live="polite"` / `aria-live="assertive"` announcements for NVDA/JAWS/VoiceOver, synthesized Web Audio earcons with stereo left/right framing cues, meeting audio ducking, and offline-safe keyboard fallback shortcuts (`Alt+Shift+M`, `Alt+Shift+H`, `Alt+Shift+G`, `Alt+Shift+Y`, `Escape`).
* **Prop Meeting Sandbox (`apps/sandbox`)**: Hosted directly at `/` by FastAPI on Render for one-click public testing & demos.
* **Chrome MV3 Extension (`apps/extension`)**: Shares `@virtuable/core` with a resilient ARIA-label `GoogleMeetAdapter`.

## Quick Start (Local)

```powershell
# 1. Install JS workspaces & build protocol, core, sandbox, and Chrome extension
npm install
npm run build

# 2. Create Python virtualenv & install lightweight backend deps
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r services/backend/requirements.txt

# 3. Optional: set a free Gemini or Groq key (or leave unset for Demo Mock / BYOK in UI)
$env:GEMINI_API_KEY="your-free-gemini-key"

# 4. Run the unified Render-ready backend (serves Prop Meeting Sandbox at http://127.0.0.1:8000)
uvicorn services.backend.app:app --host 127.0.0.1 --port 8000
```

### Load the Chrome Extension (Google Meet)
1. Run `npm run build:extension`.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `apps/extension/dist`.
3. Click the extension icon to set your Render URL (or `http://127.0.0.1:8000`) and enable gesture detection on Google Meet.

### Deploy to Render (Free Tier)
Push this repository to GitHub, select **New -> Blueprint** in Render, and point it at [render.yaml](render.yaml). Set `GEMINI_API_KEY` (or `GROQ_API_KEY`) in Render environment variables—or let public users supply their own free key via BYOK in the UI.
