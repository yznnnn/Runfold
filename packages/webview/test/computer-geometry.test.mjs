import test from "node:test";
import assert from "node:assert/strict";
import {
  computeComputerLetterbox,
  mapClientPointToImage,
} from "../src/computer/geometry.ts";

test("computeComputerLetterbox 与 mapClientPointToImage：letterbox 居中与边缘钳制精确", () => {
  const frame = { width: 1400, height: 788 };
  const rect = { left: 100, top: 50, width: 1000, height: 800 };
  const box = computeComputerLetterbox(rect.width, rect.height, frame);
  assert.ok(box);
  assert.ok(Math.abs(box.scale - Math.min(1000 / 1400, 800 / 788)) < 1e-9);

  // 帧中心 client 点映射到图像像素中心
  const centerClientX = rect.left + box.offsetX + box.drawWidth / 2;
  const centerClientY = rect.top + box.offsetY + box.drawHeight / 2;
  const mappedCenter = mapClientPointToImage(centerClientX, centerClientY, rect, frame);
  assert.ok(mappedCenter);
  assert.ok(Math.abs(mappedCenter.x - 700) < 1e-6);
  assert.ok(Math.abs(mappedCenter.y - 394) < 1e-6);

  // 点击黑边 letterbox 外部时钳制到图像边缘 [0..frame.width]
  const leftEdge = mapClientPointToImage(rect.left, centerClientY, rect, frame);
  const bottomRight = mapClientPointToImage(rect.left + rect.width + 200, rect.top + rect.height + 200, rect, frame);
  assert.equal(leftEdge.x, 0);
  assert.equal(bottomRight.x, frame.width);
  assert.equal(bottomRight.y, frame.height);

  // 无帧时返回 null（不会下发盲坐标）
  assert.equal(mapClientPointToImage(200, 200, rect, null), null);
});
