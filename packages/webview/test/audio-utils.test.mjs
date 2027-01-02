import test from "node:test";
import assert from "node:assert/strict";
import { toMono16k, floatToInt16Base64 } from "../src/session/audio-utils.ts";

function fakeBuffer(channelsData, sampleRate) {
  return {
    numberOfChannels: channelsData.length,
    length: channelsData[0].length,
    sampleRate,
    getChannelData: (i) => channelsData[i],
  };
}

test("toMono16k：双声道混单声道并在 48k→16k 重采样时线性插值", () => {
  // 48kHz 下 3 个采样 [0, 0.3, 0.6]，混单声道后重采样到 16k 应取第 0、3 个位置（ratio=3）
  const left = new Float32Array([0, 0.2, 0.4, 0.6, 0.8, 1.0]);
  const right = new Float32Array([0, 0.4, 0.8, 1.2, 1.6, 2.0]);
  const out = toMono16k(fakeBuffer([left, right], 48000));
  assert.equal(out.length, 2);
  assert.ok(Math.abs(out[0] - 0) < 1e-6);
  // 第 3 个位置：左右平均 = (0.6 + 1.2) / 2 = 0.9
  assert.ok(Math.abs(out[1] - 0.9) < 1e-6);
});

test("toMono16k：已是 16k 时直接复用原引用，空输入返回空数组", () => {
  const mono = new Float32Array([0.1, -0.2]);
  const out = toMono16k(fakeBuffer([mono], 16000));
  assert.equal(out, mono);
  const empty = toMono16k(fakeBuffer([new Float32Array(0)], 48000));
  assert.equal(empty.length, 0);
});

test("floatToInt16Base64：负值映射到 -32768、正值映射到 32767 并正确钳制溢出", () => {
  const b64 = floatToInt16Base64(new Float32Array([-1, 1, -2, 2, 0]));
  const binary = atob(b64);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  assert.equal(view.getInt16(0, true), -32768);
  assert.equal(view.getInt16(2, true), 32767);
  assert.equal(view.getInt16(4, true), -32768);
  assert.equal(view.getInt16(6, true), 32767);
  assert.equal(view.getInt16(8, true), 0);
});
