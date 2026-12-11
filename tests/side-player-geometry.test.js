import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SIDE_PLAYER_MIN_WIDTH,
  SIDE_PLAYER_MAX_WIDTH,
  clampSidePlayerWidth,
  resolveFloatingPosition,
  computeMovedPrefs,
  computeResizedPrefs
} from "../src/lib/sidePlayerGeometry.js";

test("clampSidePlayerWidth enforces desktop and mobile bounds", () => {
  assert.equal(clampSidePlayerWidth(120, 1440, false), SIDE_PLAYER_MIN_WIDTH);
  assert.equal(clampSidePlayerWidth(1500, 1440, false), SIDE_PLAYER_MAX_WIDTH);
  assert.equal(clampSidePlayerWidth(500, 1440, false), 500);
  assert.equal(clampSidePlayerWidth(600, 500, true), 440);
  assert.equal(clampSidePlayerWidth(600, 360, true), 336);
});

test("resolveFloatingPosition clamps stale off-screen offsets inside viewport", () => {
  const pos = resolveFloatingPosition({
    prefs: { width: 420, side: "right", vertical: "bottom", offsetX: 900, offsetY: 700 },
    viewportWidth: 800,
    viewportHeight: 600,
    isMobileView: false
  });
  assert.equal(pos.width, 420);
  assert.equal(pos.side, "right");
  assert.equal(pos.vertical, "bottom");
  assert.ok(pos.offsetX <= 800 - 420 - 12);
  assert.ok(pos.offsetY <= 600 - 200);
});

test("resolveFloatingPosition respects mobile bottom nav inset", () => {
  const pos = resolveFloatingPosition({
    prefs: { width: 320, side: "right", vertical: "bottom", offsetX: 0, offsetY: 0 },
    viewportWidth: 390,
    viewportHeight: 844,
    isMobileView: true
  });
  assert.equal(pos.offsetX, 12);
  assert.equal(pos.offsetY, 68);
});

test("computeMovedPrefs clamps to viewport and anchors to nearest quadrant", () => {
  const startRect = { left: 800, top: 450, right: 1200, bottom: 730, width: 400, height: 280 };
  const movedTopLeft = computeMovedPrefs({
    startRect,
    dx: -1200,
    dy: -1000,
    viewportWidth: 1280,
    viewportHeight: 800,
    isMobileView: false
  });
  assert.equal(movedTopLeft.side, "left");
  assert.equal(movedTopLeft.vertical, "top");
  assert.equal(movedTopLeft.offsetX, 12);
  assert.equal(movedTopLeft.offsetY, 68);

  const movedBottomRight = computeMovedPrefs({
    startRect,
    dx: 500,
    dy: 500,
    viewportWidth: 1280,
    viewportHeight: 800,
    isMobileView: false
  });
  assert.equal(movedBottomRight.side, "right");
  assert.equal(movedBottomRight.vertical, "bottom");
  assert.equal(movedBottomRight.offsetX, 12);
  assert.equal(movedBottomRight.offsetY, 12);
});

test("computeResizedPrefs anchors opposite edges on horizontal, vertical, and corner drags", () => {
  const startRect = { left: 856, top: 495, right: 1256, bottom: 776, width: 400, height: 281 };

  // Dragging left edge left widens while anchoring right edge
  const leftResize = computeResizedPrefs({
    edge: "left",
    startRect,
    dx: -100,
    dy: 0,
    viewportWidth: 1280,
    viewportHeight: 800,
    currentSide: "right",
    currentVertical: "bottom",
    currentOffsetX: 24,
    currentOffsetY: 24
  });
  assert.equal(leftResize.width, 500);
  assert.equal(leftResize.side, "right");
  assert.equal(leftResize.offsetX, 24);

  // Dragging right edge right anchors left edge
  const rightResize = computeResizedPrefs({
    edge: "right",
    startRect: { left: 100, top: 495, right: 500, bottom: 776, width: 400, height: 281 },
    dx: 80,
    dy: 0,
    viewportWidth: 1280,
    viewportHeight: 800,
    currentSide: "left",
    currentVertical: "bottom",
    currentOffsetX: 100,
    currentOffsetY: 24
  });
  assert.equal(rightResize.width, 480);
  assert.equal(rightResize.side, "left");
  assert.equal(rightResize.offsetX, 100);

  // Dragging top-left corner upward widens by 16:9 while anchoring right + bottom
  const topLeftResize = computeResizedPrefs({
    edge: "top-left",
    startRect,
    dx: -20,
    dy: -90,
    viewportWidth: 1280,
    viewportHeight: 800,
    currentSide: "right",
    currentVertical: "bottom",
    currentOffsetX: 24,
    currentOffsetY: 24
  });
  assert.equal(topLeftResize.width, 560);
  assert.equal(topLeftResize.side, "right");
  assert.equal(topLeftResize.vertical, "bottom");
  assert.equal(topLeftResize.offsetX, 24);
  assert.equal(topLeftResize.offsetY, 24);
});
