import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_VISUAL_BBOX,
  DEFAULT_VISUAL_HEIGHT,
  MAX_VISUAL_HEIGHT,
  MIN_VISUAL_HEIGHT,
  parseHeaderMeta,
} from "../src/visual/header-meta.ts";

test("parseHeaderMeta 未声明头部注释时返回默认范围与高度", () => {
  const meta = parseHeaderMeta("board.create('point', [1, 2]);");
  assert.deepEqual(meta, { bbox: DEFAULT_VISUAL_BBOX, height: DEFAULT_VISUAL_HEIGHT });
});

test("parseHeaderMeta 解析 @bbox 与 @height 并容忍额外空格", () => {
  const code = [
    "// @bbox [-5, 4, 5, -4]",
    "// @height 480",
    "board.create('point', [0, 0]);",
  ].join("\n");
  assert.deepEqual(parseHeaderMeta(code), {
    bbox: [-5, 4, 5, -4],
    height: 480,
  });
});

test("parseHeaderMeta 自动纠正上下/左右写反的边界", () => {
  assert.deepEqual(parseHeaderMeta("// @bbox [-4, -5, 4, 5]").bbox, [-4, 5, 4, -5]);
  assert.deepEqual(parseHeaderMeta("// @bbox [6, 3, -2, -3]").bbox, [-2, 3, 6, -3]);
});

test("parseHeaderMeta 对无效边界回退默认值并裁剪高度上下限", () => {
  assert.deepEqual(parseHeaderMeta("// @bbox [1, 2, 3]").bbox, DEFAULT_VISUAL_BBOX);
  assert.deepEqual(parseHeaderMeta("// @bbox [a, b, c, d]").bbox, DEFAULT_VISUAL_BBOX);
  assert.deepEqual(parseHeaderMeta("// @bbox [0, 0, 0, 0]").bbox, DEFAULT_VISUAL_BBOX);
  assert.equal(parseHeaderMeta("// @height 20").height, MIN_VISUAL_HEIGHT);
  assert.equal(parseHeaderMeta("// @height 9999").height, MAX_VISUAL_HEIGHT);
  assert.equal(parseHeaderMeta("// @height abc").height, DEFAULT_VISUAL_HEIGHT);
});
