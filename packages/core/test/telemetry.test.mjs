import test from "node:test";
import assert from "node:assert/strict";
import { TelemetryTracker } from "../dist/telemetry.js";

test("TelemetryTracker computes median/p95 latency, false-trigger rate, and helpfulness pct", () => {
  const start = 1_000_000;
  const tracker = new TelemetryTracker(start);

  tracker.recordActionLatency("toggle_mute", "gesture", 620);
  tracker.recordActionLatency("toggle_hand", "gesture", 780);
  tracker.recordActionLatency("who_is_here", "voice", 1400);
  tracker.recordGestureClassified("TOGGLE_MUTE", 0.94, true, 620, "gemini");
  tracker.flagFalseGestureTrigger("head_nod");

  tracker.recordWatcherRating("direct_mention", "INTERRUPT_NOW", "balanced", "helpful");
  tracker.recordWatcherRating("chat_question", "QUEUE", "balanced", "helpful");
  tracker.recordWatcherRating("slide_change", "INTERRUPT_NOW", "active", "annoying");

  // Simulate 30 minutes elapsed -> 1 false trigger => 2.0 / hour
  const summary = tracker.getSummary(start + 30 * 60 * 1000);
  assert.equal(summary.total_actions, 3);
  assert.equal(summary.median_action_ms, 780);
  assert.equal(summary.p95_action_ms, 1400);
  assert.equal(summary.false_triggers_flagged, 1);
  assert.equal(summary.estimated_false_triggers_per_hour, 2);
  assert.equal(summary.watcher_helpfulness_pct, 67);

  const lines = tracker.exportJsonl().split("\n");
  assert.equal(lines.length, 8);
});
