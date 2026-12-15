export interface SlideChangeConfig {
  /** Downscaled grayscale width (default 64) */
  width: number;
  /** Downscaled grayscale height (default 36) */
  height: number;
  /** Per-pixel grayscale intensity threshold (0..255, default 22) */
  pixelThreshold: number;
  /** Fraction of changed pixels required vs last committed slide to detect a new slide (default 0.08) */
  changeRatioThreshold: number;
  /** Frame-to-frame diff below which the slide animation is considered settled (default 0.015) */
  settleDeltaThreshold: number;
  /** How long a changed slide must stay stable before emitting slideChanged (ms, default 1500) */
  settleMs: number;
}

export const DEFAULT_SLIDE_CHANGE_CONFIG: SlideChangeConfig = {
  width: 64,
  height: 36,
  pixelThreshold: 22,
  changeRatioThreshold: 0.08,
  settleDeltaThreshold: 0.015,
  settleMs: 1500,
};

export interface SlideChangeStepResult {
  slideChanged: boolean;
  diffFromCommitted: number;
  frameDelta: number;
  settlingMs: number;
}

/**
 * Pure-math, zero-LLM slide-change detector with transition settle window.
 * Prevents calling the VLM while slides are animating or a presenter moves their pointer.
 */
export class SlideChangeCore {
  private readonly cfg: SlideChangeConfig;
  private committedFrame: Uint8Array | null = null;
  private prevFrame: Uint8Array | null = null;
  private pendingStartMs: number | null = null;

  constructor(config: Partial<SlideChangeConfig> = {}) {
    this.cfg = { ...DEFAULT_SLIDE_CHANGE_CONFIG, ...config };
  }

  public reset(): void {
    this.committedFrame = null;
    this.prevFrame = null;
    this.pendingStartMs = null;
  }

  public step(grayFrame: Uint8Array, nowMs: number): SlideChangeStepResult {
    const total = this.cfg.width * this.cfg.height;
    if (grayFrame.length !== total) {
      throw new Error(`Expected grayscale frame of length ${total}, got ${grayFrame.length}`);
    }

    if (!this.committedFrame || !this.prevFrame) {
      this.committedFrame = Uint8Array.from(grayFrame);
      this.prevFrame = Uint8Array.from(grayFrame);
      return {
        slideChanged: true,
        diffFromCommitted: 1,
        frameDelta: 1,
        settlingMs: 0,
      };
    }

    const thresh = this.cfg.pixelThreshold;
    let diffCommittedCount = 0;
    let diffPrevCount = 0;
    for (let i = 0; i < total; i++) {
      const val = grayFrame[i];
      if (Math.abs(val - this.committedFrame[i]) >= thresh) {
        diffCommittedCount++;
      }
      if (Math.abs(val - this.prevFrame[i]) >= thresh) {
        diffPrevCount++;
      }
    }

    const diffFromCommitted = diffCommittedCount / total;
    const frameDelta = diffPrevCount / total;
    this.prevFrame.set(grayFrame);

    if (diffFromCommitted < this.cfg.changeRatioThreshold) {
      this.pendingStartMs = null;
      return {
        slideChanged: false,
        diffFromCommitted,
        frameDelta,
        settlingMs: 0,
      };
    }

    if (frameDelta > this.cfg.settleDeltaThreshold) {
      // Still animating or scrolling — reset settle timer
      this.pendingStartMs = null;
      return {
        slideChanged: false,
        diffFromCommitted,
        frameDelta,
        settlingMs: 0,
      };
    }

    if (this.pendingStartMs === null) {
      this.pendingStartMs = nowMs;
    }

    const settlingMs = nowMs - this.pendingStartMs;
    if (settlingMs >= this.cfg.settleMs) {
      this.committedFrame.set(grayFrame);
      this.pendingStartMs = null;
      return {
        slideChanged: true,
        diffFromCommitted,
        frameDelta,
        settlingMs,
      };
    }

    return {
      slideChanged: false,
      diffFromCommitted,
      frameDelta,
      settlingMs,
    };
  }
}
