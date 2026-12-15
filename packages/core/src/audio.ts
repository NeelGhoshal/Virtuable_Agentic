export type EarconName =
  | "unmuted"
  | "muted"
  | "hand_raised"
  | "hand_lowered"
  | "confirm_pending"
  | "confirmed"
  | "cancelled"
  | "framing_warning"
  | "framing_left"
  | "framing_right"
  | "ptt_start"
  | "vlm_capture"
  | "error";

interface ToneStep {
  freq: number;
  durationSec: number;
  delaySec: number;
  type?: OscillatorType;
  gain?: number;
  pan?: number;
}

const EARCON_PATTERNS: Record<EarconName, ToneStep[]> = {
  // Rising major third: open / active
  unmuted: [
    { freq: 523.25, durationSec: 0.08, delaySec: 0, type: "sine", gain: 0.16 },
    { freq: 659.25, durationSec: 0.12, delaySec: 0.08, type: "sine", gain: 0.18 },
  ],
  // Falling minor third: closed / muted
  muted: [
    { freq: 523.25, durationSec: 0.08, delaySec: 0, type: "triangle", gain: 0.15 },
    { freq: 440.0, durationSec: 0.14, delaySec: 0.08, type: "triangle", gain: 0.15 },
  ],
  // Warm rising triad bell: hand raised
  hand_raised: [
    { freq: 587.33, durationSec: 0.09, delaySec: 0, type: "sine", gain: 0.15 },
    { freq: 783.99, durationSec: 0.16, delaySec: 0.09, type: "sine", gain: 0.18 },
  ],
  // Soft descending chime: hand lowered
  hand_lowered: [
    { freq: 783.99, durationSec: 0.08, delaySec: 0, type: "sine", gain: 0.13 },
    { freq: 587.33, durationSec: 0.14, delaySec: 0.08, type: "sine", gain: 0.13 },
  ],
  // Double click alert: waiting for confirmation
  confirm_pending: [
    { freq: 880, durationSec: 0.05, delaySec: 0, type: "sine", gain: 0.14 },
    { freq: 880, durationSec: 0.05, delaySec: 0.09, type: "sine", gain: 0.14 },
  ],
  // Crisp upward confirm chime
  confirmed: [
    { freq: 659.25, durationSec: 0.07, delaySec: 0, type: "sine", gain: 0.15 },
    { freq: 987.77, durationSec: 0.14, delaySec: 0.07, type: "sine", gain: 0.17 },
  ],
  // Soft low tone: cancelled / silenced
  cancelled: [
    { freq: 349.23, durationSec: 0.12, delaySec: 0, type: "triangle", gain: 0.14 },
  ],
  // Low double pulse: hand out of frame / cut off
  framing_warning: [
    { freq: 240, durationSec: 0.08, delaySec: 0, type: "sine", gain: 0.16 },
    { freq: 220, durationSec: 0.1, delaySec: 0.11, type: "sine", gain: 0.16 },
  ],
  // Stereo panned left framing hint
  framing_left: [
    { freq: 320, durationSec: 0.1, delaySec: 0, type: "sine", gain: 0.16, pan: -0.75 },
    { freq: 392, durationSec: 0.1, delaySec: 0.11, type: "sine", gain: 0.16, pan: -0.4 },
  ],
  // Stereo panned right framing hint
  framing_right: [
    { freq: 320, durationSec: 0.1, delaySec: 0, type: "sine", gain: 0.16, pan: 0.75 },
    { freq: 392, durationSec: 0.1, delaySec: 0.11, type: "sine", gain: 0.16, pan: 0.4 },
  ],
  // Crisp tick: push to talk started
  ptt_start: [
    { freq: 740, durationSec: 0.06, delaySec: 0, type: "sine", gain: 0.15 },
  ],
  // Subtle camera shutter click when pixel gate captures a frame for VLM
  vlm_capture: [
    { freq: 1120, durationSec: 0.03, delaySec: 0, type: "sine", gain: 0.07 },
  ],
  // Error buzz
  error: [
    { freq: 220, durationSec: 0.14, delaySec: 0, type: "sawtooth", gain: 0.09 },
    { freq: 196, durationSec: 0.16, delaySec: 0.15, type: "sawtooth", gain: 0.09 },
  ],
};

export class AudioFeedbackEngine {
  private ctx: AudioContext | null = null;
  private enabled = true;
  private duckLevel = 0.3;
  private originalVolumes = new WeakMap<HTMLMediaElement, number>();
  private activeDuckTimer: ReturnType<typeof setTimeout> | null = null;

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  private getContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    if (!this.ctx) {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      this.ctx = new Ctor();
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  public play(name: EarconName, duckDurationMs = 350): void {
    if (!this.enabled) return;
    const ctx = this.getContext();
    if (!ctx) return;

    if (name !== "vlm_capture" && duckDurationMs > 0) {
      this.duckMeetingAudio(duckDurationMs);
    }

    const pattern = EARCON_PATTERNS[name];
    const now = ctx.currentTime;

    for (const step of pattern) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = step.type ?? "sine";
      osc.frequency.setValueAtTime(step.freq, now + step.delaySec);

      const peak = step.gain ?? 0.15;
      gain.gain.setValueAtTime(0.0001, now + step.delaySec);
      gain.gain.exponentialRampToValueAtTime(peak, now + step.delaySec + 0.015);
      gain.gain.exponentialRampToValueAtTime(
        0.0001,
        now + step.delaySec + step.durationSec
      );

      if (typeof ctx.createStereoPanner === "function" && step.pan !== undefined) {
        const panner = ctx.createStereoPanner();
        panner.pan.setValueAtTime(step.pan, now + step.delaySec);
        osc.connect(gain);
        gain.connect(panner);
        panner.connect(ctx.destination);
      } else {
        osc.connect(gain);
        gain.connect(ctx.destination);
      }

      osc.start(now + step.delaySec);
      osc.stop(now + step.delaySec + step.durationSec + 0.02);
    }
  }

  public duckMeetingAudio(durationMs = 600): void {
    if (typeof document === "undefined") return;
    const mediaElements = document.querySelectorAll<HTMLMediaElement>("audio, video");
    mediaElements.forEach((el) => {
      if (el.muted || el.paused) return;
      if (!this.originalVolumes.has(el)) {
        this.originalVolumes.set(el, el.volume);
      }
      const orig = this.originalVolumes.get(el) ?? 1;
      el.volume = Math.max(0.05, orig * this.duckLevel);
    });

    if (this.activeDuckTimer) {
      clearTimeout(this.activeDuckTimer);
    }
    this.activeDuckTimer = setTimeout(() => {
      this.restoreMeetingAudio();
    }, durationMs);
  }

  public restoreMeetingAudio(): void {
    if (typeof document === "undefined") return;
    const mediaElements = document.querySelectorAll<HTMLMediaElement>("audio, video");
    mediaElements.forEach((el) => {
      const orig = this.originalVolumes.get(el);
      if (orig !== undefined) {
        el.volume = orig;
        this.originalVolumes.delete(el);
      }
    });
    this.activeDuckTimer = null;
  }

  public destroy(): void {
    if (this.activeDuckTimer) {
      clearTimeout(this.activeDuckTimer);
      this.activeDuckTimer = null;
    }
    this.restoreMeetingAudio();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
