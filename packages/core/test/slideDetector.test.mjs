import test from "node:test";
import assert from "node:assert/strict";
import { SlideChangeCore } from "../dist/slideDetector.js";

function makeSlideFrame(width, height, fill = 40, accentRect = null) {
  const buf = new Uint8Array(width * height).fill(fill);
  if (accentRect) {
    for (let y = accentRect.y; y < accentRect.y + accentRect.h; y++) {
      for (let x = accentRect.x; x < accentRect.x + accentRect.w; x++) {
        buf[y * width + x] = accentRect.val;
      }
    }
  }
  return buf;
}

test("SlideChangeCore waits for 1.5s settle window and ignores small cursor motion", () => {
  const detector = new SlideChangeCore({
    width: 16,
    height: 10,
    changeRatioThreshold: 0.08,
    settleDeltaThreshold: 0.02,
    settleMs: 1500,
  });

  const slide1 = makeSlideFrame(16, 10, 40);
  // First frame commits immediately
  let res = detector.step(slide1, 0);
  assert.equal(res.slideChanged, true);

  // Small mouse pointer move (< 8% of pixels) should NOT trigger slide change
  const cursorMove = makeSlideFrame(16, 10, 40, { x: 2, y: 2, w: 2, h: 2, val: 220 });
  res = detector.step(cursorMove, 1000);
  assert.equal(res.slideChanged, false);

  // Major new slide arrives (40% changed), still animating on first frame
  const slide2 = makeSlideFrame(16, 10, 40, { x: 0, y: 0, w: 10, h: 8, val: 210 });
  res = detector.step(slide2, 2000);
  assert.equal(res.slideChanged, false);

  // Slide2 holds steady at 3000ms (0ms -> starts settling timer)
  res = detector.step(slide2, 3000);
  assert.equal(res.slideChanged, false);

  // Still settling at 4000ms (1000ms < 1500ms)
  res = detector.step(slide2, 4000);
  assert.equal(res.slideChanged, false);

  // Settled at 4600ms (1600ms >= 1500ms) -> commits new slide!
  res = detector.step(slide2, 4600);
  assert.equal(res.slideChanged, true);

  // Subsequent identical frame does NOT re-trigger
  res = detector.step(slide2, 5600);
  assert.equal(res.slideChanged, false);
});
