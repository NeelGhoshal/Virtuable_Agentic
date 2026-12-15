import test from "node:test";
import assert from "node:assert/strict";
import { MotionGateCore } from "../dist/motionGate.js";

function makeFrame(width, height, bgValue = 100, patch = null) {
  const buf = new Uint8Array(width * height).fill(bgValue);
  if (patch) {
    for (let y = patch.y; y < patch.y + patch.h; y++) {
      for (let x = patch.x; x < patch.x + patch.w; x++) {
        buf[y * width + x] = patch.value;
      }
    }
  }
  return buf;
}

test("MotionGateCore transitions IDLE -> MOVING -> STEADY -> CAPTURE -> COOLDOWN", () => {
  const gate = new MotionGateCore({
    analysisWidth: 16,
    analysisHeight: 10,
    steadyHoldMs: 300,
    cooldownMs: 1000,
    motionStartRatio: 0.05,
    steadyDeltaRatio: 0.02,
  });

  const bg = makeFrame(16, 10, 100);
  // Seed background
  let res = gate.step(bg, 0);
  assert.equal(res.state, "IDLE");
  assert.equal(res.shouldCapture, false);

  // Hand enters center-right region (moving)
  const hand1 = makeFrame(16, 10, 100, { x: 8, y: 3, w: 5, h: 4, value: 220 });
  res = gate.step(hand1, 100);
  assert.equal(res.state, "MOVING");
  assert.equal(res.shouldCapture, false);
  assert.ok(res.roi !== null);

  // Hand holds steady for 150ms (not long enough yet)
  res = gate.step(hand1, 250);
  assert.equal(res.state, "STEADY");
  assert.equal(res.shouldCapture, false);

  // Hand still steady at 550ms (>= 300ms after first steady timestamp at 250ms) -> CAPTURE!
  res = gate.step(hand1, 560);
  assert.equal(res.shouldCapture, true);
  assert.equal(res.state, "COOLDOWN");
  assert.ok(res.cooldownRemainingMs > 0);

  // During cooldown, no double captures fire
  res = gate.step(hand1, 900);
  assert.equal(res.shouldCapture, false);
  assert.equal(res.state, "COOLDOWN");
});

test("MotionGateCore ignores sub-threshold camera noise", () => {
  const gate = new MotionGateCore({
    analysisWidth: 16,
    analysisHeight: 10,
    pixelDeltaThreshold: 24,
    motionStartRatio: 0.05,
  });

  const bg = makeFrame(16, 10, 120);
  gate.step(bg, 0);

  // Small lighting flicker (+/- 8 intensity) should remain IDLE
  const noisy = makeFrame(16, 10, 128);
  const res = gate.step(noisy, 100);
  assert.equal(res.state, "IDLE");
  assert.equal(res.shouldCapture, false);
});
