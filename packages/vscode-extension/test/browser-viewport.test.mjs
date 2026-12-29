import { test } from "node:test";
import assert from "node:assert/strict";
import { fitViewportSize, normalizeDeviceScaleFactor } from "../src/browser/viewport.ts";

function near(value, expected, tolerance = 0.01) {
  assert.ok(
    Math.abs(value - expected) <= tolerance,
    `expected ${value} to be within ${tolerance} of ${expected}`,
  );
}

test("容器在上下限内时视口与容器 1:1 一致", () => {
  assert.deepEqual(fitViewportSize(920, 880), { width: 920, height: 880 });
  assert.deepEqual(fitViewportSize(1280, 720), { width: 1280, height: 720 });
});

test("容器超出上限时按宽高比等比缩小，避免 letterbox 黑边", () => {
  const fitted = fitViewportSize(920, 1046);
  assert.deepEqual(fitted, { width: 880, height: 1000 });
  near(fitted.width / fitted.height, 920 / 1046);

  const wide = fitViewportSize(2000, 1200);
  assert.deepEqual(wide, { width: 1400, height: 840 });
  near(wide.width / wide.height, 2000 / 1200);
});

test("容器小于下限时按宽高比等比放大", () => {
  const fitted = fitViewportSize(300, 500);
  assert.deepEqual(fitted, { width: 360, height: 600 });
  near(fitted.width / fitted.height, 300 / 500);
});

test("上限优先于下限，非有限尺寸回退默认视口", () => {
  const extreme = fitViewportSize(2000, 100);
  assert.ok(extreme.width <= 1400 && extreme.height <= 1000);
  assert.deepEqual(fitViewportSize(Number.NaN, Number.NaN), { width: 1280, height: 720 });
});

test("DPR 归一化：保留 1–2 之间的值并限制上下界", () => {
  assert.equal(normalizeDeviceScaleFactor(undefined), 1);
  assert.equal(normalizeDeviceScaleFactor(Number.NaN), 1);
  assert.equal(normalizeDeviceScaleFactor(0.5), 1);
  assert.equal(normalizeDeviceScaleFactor(1.5), 1.5);
  assert.equal(normalizeDeviceScaleFactor(3), 2);
});
