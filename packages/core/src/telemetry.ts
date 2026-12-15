export type TelemetryEventType =
  | "action_latency"
  | "gesture_classified"
  | "false_gesture_flagged"
  | "watcher_rating";

export interface TelemetryEvent {
  type: TelemetryEventType;
  timestamp_ms: number;
  data: Record<string, string | number | boolean | null>;
}

export interface TelemetrySummary {
  session_duration_min: number;
  total_actions: number;
  median_action_ms: number;
  p95_action_ms: number;
  total_gesture_calls: number;
  false_triggers_flagged: number;
  estimated_false_triggers_per_hour: number;
  watcher_helpful_count: number;
  watcher_annoying_count: number;
  watcher_helpfulness_pct: number | null;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return Math.round(sorted[idx]);
}

/**
 * Privacy-preserving, browser-local evaluation telemetry tracker.
 * Stores timings, false-trigger flags, and interruption helpfulness ratings
 * strictly in memory (never uploads transcripts, images, or audio) and exports JSONL.
 */
export class TelemetryTracker {
  private readonly startedAtMs: number;
  private events: TelemetryEvent[] = [];

  constructor(startedAtMs = Date.now()) {
    this.startedAtMs = startedAtMs;
  }

  public recordActionLatency(
    action: string,
    source: string,
    latencyMs: number
  ): void {
    this.events.push({
      type: "action_latency",
      timestamp_ms: Date.now(),
      data: {
        action,
        source,
        latency_ms: Math.max(0, Math.round(latencyMs)),
      },
    });
  }

  public recordGestureClassified(
    gesture: string,
    confidence: number,
    executed: boolean,
    latencyMs: number,
    provider: string
  ): void {
    this.events.push({
      type: "gesture_classified",
      timestamp_ms: Date.now(),
      data: {
        gesture,
        confidence: Number(confidence.toFixed(3)),
        executed,
        latency_ms: Math.max(0, Math.round(latencyMs)),
        provider,
      },
    });
  }

  public flagFalseGestureTrigger(note = "user_flagged"): void {
    this.events.push({
      type: "false_gesture_flagged",
      timestamp_ms: Date.now(),
      data: { note },
    });
  }

  public recordWatcherRating(
    category: string,
    decision: string,
    verbosity: string,
    rating: "helpful" | "annoying"
  ): void {
    this.events.push({
      type: "watcher_rating",
      timestamp_ms: Date.now(),
      data: { category, decision, verbosity, rating },
    });
  }

  public getSummary(nowMs = Date.now()): TelemetrySummary {
    const durationMin = Math.max(0.05, (nowMs - this.startedAtMs) / 60000);

    const latencies = this.events
      .filter((e) => e.type === "action_latency")
      .map((e) => Number(e.data.latency_ms ?? 0))
      .sort((a, b) => a - b);

    const gestureCalls = this.events.filter((e) => e.type === "gesture_classified").length;
    const falseFlags = this.events.filter((e) => e.type === "false_gesture_flagged").length;

    const ratings = this.events.filter((e) => e.type === "watcher_rating");
    const helpful = ratings.filter((e) => e.data.rating === "helpful").length;
    const annoying = ratings.filter((e) => e.data.rating === "annoying").length;
    const totalRated = helpful + annoying;

    return {
      session_duration_min: Number(durationMin.toFixed(2)),
      total_actions: latencies.length,
      median_action_ms: percentile(latencies, 50),
      p95_action_ms: percentile(latencies, 95),
      total_gesture_calls: gestureCalls,
      false_triggers_flagged: falseFlags,
      estimated_false_triggers_per_hour: Number(((falseFlags / durationMin) * 60).toFixed(2)),
      watcher_helpful_count: helpful,
      watcher_annoying_count: annoying,
      watcher_helpfulness_pct:
        totalRated > 0 ? Math.round((helpful / totalRated) * 100) : null,
    };
  }

  public exportJsonl(): string {
    return this.events.map((e) => JSON.stringify(e)).join("\n");
  }

  public clear(): void {
    this.events = [];
  }
}
