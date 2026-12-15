import type { CaptureMode, RoiBox } from "@virtuable/protocol";

export type GateState = "IDLE" | "MOVING" | "STEADY" | "COOLDOWN";

export interface MotionGateConfig {
  /** Width of low-res grayscale analysis buffer (default 64) */
  analysisWidth: number;
  /** Height of low-res grayscale analysis buffer (default 36) */
  analysisHeight: number;
  /** Minimum per-pixel intensity diff (0..255) to count as active foreground change */
  pixelDeltaThreshold: number;
  /** Fraction of pixels differing from background to enter MOVING (default 0.04) */
  motionStartRatio: number;
  /** Fraction of pixels differing frame-to-frame below which pose is considered steady (default 0.018) */
  steadyDeltaRatio: number;
  /** How long the pose must stay steady before triggering VLM capture (ms, default 350) */
  steadyHoldMs: number;
  /** Minimum cooldown after a capture before next capture can fire (ms, default 1500) */
  cooldownMs: number;
  /** EMA alpha for background adaptation while IDLE */
  bgAlpha: number;
  /** Padding ratio applied around motion bounding box when cropping ROI (default 0.25) */
  roiPadding: number;
  /** Output crop width/height for single-frame VLM upload (default 256) */
  outputSize: number;
  /** Capture mode: single 256x256 crop or 2x2 temporal filmstrip */
  captureMode: CaptureMode;
}

export const DEFAULT_MOTION_GATE_CONFIG: MotionGateConfig = {
  analysisWidth: 64,
  analysisHeight: 36,
  pixelDeltaThreshold: 24,
  motionStartRatio: 0.04,
  steadyDeltaRatio: 0.018,
  steadyHoldMs: 350,
  cooldownMs: 1500,
  bgAlpha: 0.06,
  roiPadding: 0.25,
  outputSize: 256,
  captureMode: "single",
};

export interface GateStepResult {
  state: GateState;
  shouldCapture: boolean;
  bgDiffRatio: number;
  frameDeltaRatio: number;
  steadyMs: number;
  cooldownRemainingMs: number;
  /** Normalized 0..1 bounding box of active foreground region */
  roi: RoiBox | null;
}

/**
 * Pure-math, zero-ML pixel-diff stability gate.
 * Tracks rolling background and frame-to-frame deltas to fire exactly one
 * VLM snapshot when a hand/gesture enters the frame and holds steady.
 */
export class MotionGateCore {
  private readonly cfg: MotionGateConfig;
  private background: Float32Array | null = null;
  private prevFrame: Uint8Array | null = null;
  private state: GateState = "IDLE";
  private steadyStartMs: number | null = null;
  private cooldownUntilMs = 0;
  private lastRoi: RoiBox | null = null;

  constructor(config: Partial<MotionGateConfig> = {}) {
    this.cfg = { ...DEFAULT_MOTION_GATE_CONFIG, ...config };
  }

  public getConfig(): MotionGateConfig {
    return { ...this.cfg };
  }

  public updateConfig(patch: Partial<MotionGateConfig>): void {
    Object.assign(this.cfg, patch);
  }

  public reset(): void {
    this.background = null;
    this.prevFrame = null;
    this.state = "IDLE";
    this.steadyStartMs = null;
    this.cooldownUntilMs = 0;
    this.lastRoi = null;
  }

  /**
   * Process a grayscale frame of length `analysisWidth * analysisHeight` (values 0..255).
   */
  public step(grayFrame: Uint8Array, nowMs: number): GateStepResult {
    const { analysisWidth: w, analysisHeight: h } = this.cfg;
    const total = w * h;
    if (grayFrame.length !== total) {
      throw new Error(`Expected grayscale buffer of length ${total}, got ${grayFrame.length}`);
    }

    if (!this.background || !this.prevFrame) {
      this.background = Float32Array.from(grayFrame);
      this.prevFrame = Uint8Array.from(grayFrame);
      return {
        state: "IDLE",
        shouldCapture: false,
        bgDiffRatio: 0,
        frameDeltaRatio: 0,
        steadyMs: 0,
        cooldownRemainingMs: 0,
        roi: null,
      };
    }

    const thresh = this.cfg.pixelDeltaThreshold;
    let bgChanged = 0;
    let frameChanged = 0;
    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;

    for (let i = 0; i < total; i++) {
      const val = grayFrame[i];
      const bgDiff = Math.abs(val - this.background[i]);
      const fDiff = Math.abs(val - this.prevFrame[i]);

      if (bgDiff >= thresh) {
        bgChanged++;
        const x = i % w;
        const y = (i - x) / w;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      if (fDiff >= thresh) {
        frameChanged++;
      }
    }

    const bgDiffRatio = bgChanged / total;
    const frameDeltaRatio = frameChanged / total;

    const roi =
      maxX >= minX && maxY >= minY
        ? this.computePaddedRoi(minX, minY, maxX, maxY, w, h)
        : null;
    if (roi) {
      this.lastRoi = roi;
    }

    let shouldCapture = false;
    let steadyMs = 0;

    if (nowMs < this.cooldownUntilMs) {
      this.state = "COOLDOWN";
      this.steadyStartMs = null;
      // Gently adapt background during cooldown so post-gesture scene settles cleanly
      this.adaptBackground(grayFrame, this.cfg.bgAlpha * 0.5);
    } else {
      if (this.state === "COOLDOWN") {
        this.state = "IDLE";
      }

      if (this.state === "IDLE") {
        if (bgDiffRatio >= this.cfg.motionStartRatio) {
          this.state = "MOVING";
          this.steadyStartMs = null;
        } else {
          this.adaptBackground(grayFrame, this.cfg.bgAlpha);
        }
      } else if (this.state === "MOVING" || this.state === "STEADY") {
        if (bgDiffRatio < this.cfg.motionStartRatio * 0.55) {
          // Foreground returned to background
          this.state = "IDLE";
          this.steadyStartMs = null;
          this.adaptBackground(grayFrame, this.cfg.bgAlpha);
        } else if (frameDeltaRatio <= this.cfg.steadyDeltaRatio) {
          this.state = "STEADY";
          if (this.steadyStartMs === null) {
            this.steadyStartMs = nowMs;
          }
          steadyMs = nowMs - this.steadyStartMs;
          if (steadyMs >= this.cfg.steadyHoldMs) {
            shouldCapture = true;
            this.state = "COOLDOWN";
            this.cooldownUntilMs = nowMs + this.cfg.cooldownMs;
            this.steadyStartMs = null;
          }
        } else {
          // Still moving — reset steady hold timer
          this.state = "MOVING";
          this.steadyStartMs = null;
        }
      }
    }

    this.prevFrame.set(grayFrame);

    return {
      state: this.state,
      shouldCapture,
      bgDiffRatio,
      frameDeltaRatio,
      steadyMs,
      cooldownRemainingMs: Math.max(0, this.cooldownUntilMs - nowMs),
      roi: roi ?? this.lastRoi,
    };
  }

  private adaptBackground(grayFrame: Uint8Array, alpha: number): void {
    if (!this.background) return;
    const inv = 1 - alpha;
    for (let i = 0; i < grayFrame.length; i++) {
      this.background[i] = this.background[i] * inv + grayFrame[i] * alpha;
    }
  }

  private computePaddedRoi(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    w: number,
    h: number
  ): RoiBox {
    const rawW = (maxX - minX + 1) / w;
    const rawH = (maxY - minY + 1) / h;
    const padX = Math.max(rawW * this.cfg.roiPadding, 0.08);
    const padY = Math.max(rawH * this.cfg.roiPadding, 0.08);

    const x1 = Math.max(0, minX / w - padX);
    const y1 = Math.max(0, minY / h - padY);
    const x2 = Math.min(1, (maxX + 1) / w + padX);
    const y2 = Math.min(1, (maxY + 1) / h + padY);

    // Ensure crop is at least 35% of frame so hand context is preserved for the VLM
    const width = Math.max(0.35, x2 - x1);
    const height = Math.max(0.35, y2 - y1);
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const clampedX = Math.max(0, Math.min(1 - width, cx - width / 2));
    const clampedY = Math.max(0, Math.min(1 - height, cy - height / 2));

    return {
      x: Number(clampedX.toFixed(4)),
      y: Number(clampedY.toFixed(4)),
      width: Number(Math.min(1, width).toFixed(4)),
      height: Number(Math.min(1, height).toFixed(4)),
    };
  }
}

export interface CapturedGesturePayload {
  image_b64: string;
  capture_mode: CaptureMode;
  roi: RoiBox;
  timestamp_ms: number;
}

export interface WebcamMotionGateOptions {
  video: HTMLVideoElement;
  config?: Partial<MotionGateConfig>;
  sampleIntervalMs?: number;
  onStep?: (step: GateStepResult) => void;
  onCapture: (payload: CapturedGesturePayload) => void;
}

/**
 * Browser wrapper around MotionGateCore that samples a webcam <video>,
 * computes ROI crops (256x256 JPEG) or 2x2 temporal filmstrips (320x320 JPEG),
 * and emits compact base64 frames for the VLM classifier.
 */
export class WebcamMotionGate {
  private readonly core: MotionGateCore;
  private readonly video: HTMLVideoElement;
  private readonly sampleIntervalMs: number;
  private readonly onStep?: (step: GateStepResult) => void;
  private readonly onCapture: (payload: CapturedGesturePayload) => void;

  private readonly analysisCanvas: HTMLCanvasElement;
  private readonly analysisCtx: CanvasRenderingContext2D;
  private readonly cropCanvas: HTMLCanvasElement;
  private readonly cropCtx: CanvasRenderingContext2D;

  private timer: ReturnType<typeof setInterval> | null = null;
  private ringBuffer: HTMLCanvasElement[] = [];
  private lastRingCaptureMs = 0;

  constructor(options: WebcamMotionGateOptions) {
    this.core = new MotionGateCore(options.config);
    this.video = options.video;
    this.sampleIntervalMs = options.sampleIntervalMs ?? 100; // 10 FPS
    this.onStep = options.onStep;
    this.onCapture = options.onCapture;

    const cfg = this.core.getConfig();
    this.analysisCanvas = document.createElement("canvas");
    this.analysisCanvas.width = cfg.analysisWidth;
    this.analysisCanvas.height = cfg.analysisHeight;
    const aCtx = this.analysisCanvas.getContext("2d", { willReadFrequently: true });
    if (!aCtx) throw new Error("Failed to acquire 2D context for motion gate analysis");
    this.analysisCtx = aCtx;

    this.cropCanvas = document.createElement("canvas");
    this.cropCanvas.width = cfg.outputSize;
    this.cropCanvas.height = cfg.outputSize;
    const cCtx = this.cropCanvas.getContext("2d");
    if (!cCtx) throw new Error("Failed to acquire 2D context for gesture cropper");
    this.cropCtx = cCtx;
  }

  public start(): void {
    if (this.timer) return;
    this.core.reset();
    this.ringBuffer = [];
    this.timer = setInterval(() => this.tick(), this.sampleIntervalMs);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.ringBuffer = [];
  }

  public isRunning(): boolean {
    return this.timer !== null;
  }

  public resetBackground(): void {
    this.core.reset();
  }

  public updateConfig(patch: Partial<MotionGateConfig>): void {
    this.core.updateConfig(patch);
  }

  /**
   * Capture a manual snapshot immediately (used for calibration or Alt+Shift+G manual trigger).
   */
  public captureManualFrame(
    size = 256,
    roi: RoiBox = { x: 0, y: 0, width: 1, height: 1 }
  ): CapturedGesturePayload | null {
    if (this.video.readyState < 2 || this.video.videoWidth === 0) return null;
    const b64 = this.cropToBase64(roi, size, 0.72);
    return {
      image_b64: b64,
      capture_mode: "single",
      roi,
      timestamp_ms: Date.now(),
    };
  }

  private tick(): void {
    if (this.video.readyState < 2 || this.video.videoWidth === 0) return;
    const cfg = this.core.getConfig();
    const now = Date.now();

    this.analysisCtx.drawImage(this.video, 0, 0, cfg.analysisWidth, cfg.analysisHeight);
    const img = this.analysisCtx.getImageData(0, 0, cfg.analysisWidth, cfg.analysisHeight).data;
    const gray = new Uint8Array(cfg.analysisWidth * cfg.analysisHeight);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = (img[p] * 77 + img[p + 1] * 150 + img[p + 2] * 29) >> 8;
    }

    const result = this.core.step(gray, now);
    this.onStep?.(result);

    if (
      cfg.captureMode === "filmstrip" &&
      (result.state === "MOVING" || result.state === "STEADY") &&
      now - this.lastRingCaptureMs >= 150
    ) {
      this.pushRingFrame(result.roi ?? { x: 0, y: 0, width: 1, height: 1 });
      this.lastRingCaptureMs = now;
    }

    if (result.shouldCapture) {
      const roi = result.roi ?? { x: 0, y: 0, width: 1, height: 1 };
      let image_b64: string;
      let capture_mode: CaptureMode = cfg.captureMode;

      if (cfg.captureMode === "filmstrip" && this.ringBuffer.length >= 2) {
        this.pushRingFrame(roi);
        image_b64 = this.composeFilmstripBase64();
      } else {
        capture_mode = "single";
        image_b64 = this.cropToBase64(roi, cfg.outputSize, 0.72);
      }

      this.ringBuffer = [];
      this.onCapture({
        image_b64,
        capture_mode,
        roi,
        timestamp_ms: now,
      });
    }
  }

  private cropToBase64(roi: RoiBox, size: number, quality: number): string {
    this.cropCanvas.width = size;
    this.cropCanvas.height = size;
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;

    const sx = Math.round(roi.x * vw);
    const sy = Math.round(roi.y * vh);
    const sw = Math.max(1, Math.round(roi.width * vw));
    const sh = Math.max(1, Math.round(roi.height * vh));

    this.cropCtx.drawImage(this.video, sx, sy, sw, sh, 0, 0, size, size);
    const dataUrl = this.cropCanvas.toDataURL("image/jpeg", quality);
    return dataUrl.replace(/^data:image\/jpeg;base64,/, "");
  }

  private pushRingFrame(roi: RoiBox): void {
    const tile = document.createElement("canvas");
    tile.width = 160;
    tile.height = 160;
    const ctx = tile.getContext("2d");
    if (!ctx) return;

    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    ctx.drawImage(
      this.video,
      Math.round(roi.x * vw),
      Math.round(roi.y * vh),
      Math.max(1, Math.round(roi.width * vw)),
      Math.max(1, Math.round(roi.height * vh)),
      0,
      0,
      160,
      160
    );

    this.ringBuffer.push(tile);
    if (this.ringBuffer.length > 4) {
      this.ringBuffer.shift();
    }
  }

  private composeFilmstripBase64(): string {
    const grid = document.createElement("canvas");
    grid.width = 320;
    grid.height = 320;
    const ctx = grid.getContext("2d");
    if (!ctx) return this.cropToBase64({ x: 0, y: 0, width: 1, height: 1 }, 256, 0.72);

    const frames = this.ringBuffer.slice(-4);
    while (frames.length < 4) {
      frames.unshift(frames[0]);
    }
    const coords = [
      [0, 0],
      [160, 0],
      [0, 160],
      [160, 160],
    ];
    frames.forEach((frame, idx) => {
      const [dx, dy] = coords[idx];
      ctx.drawImage(frame, dx, dy, 160, 160);
    });
    return grid.toDataURL("image/jpeg", 0.72).replace(/^data:image\/jpeg;base64,/, "");
  }
}
