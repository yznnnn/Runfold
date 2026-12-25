import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveTitle,
  normalizeGeneratedTitle,
  normalizeSummary,
  parseLogFile,
  summarizeLog,
  toToolCallLogRecord,
} from "../src/session/store/log-parser.ts";
import { buildModelHistory, toReplayEvents } from "../src/session/store/replay.ts";

function headerLine(overrides = {}) {
  return JSON.stringify({
    type: "session",
    schemaVersion: 2,
    id: "s1",
    workspaceRoot: "",
    createdAt: 100,
    ...overrides,
  });
}

test("parseLogFile 解析 v2 日志并合并独立 tool_call 记录", () => {
  const logs = [];
  const text = [
    headerLine(),
    "",
    JSON.stringify({ type: "user", turnId: "t1", ts: 110, content: "你好" }),
    JSON.stringify({
      type: "step",
      turnId: "t1",
      index: 0,
      startedAt: 120,
      endedAt: 150,
      content: "回复",
    }),
    JSON.stringify({
      type: "tool_call",
      turnId: "t1",
      stepIndex: 0,
      id: "c1",
      name: "read_file",
      arguments: { path: "a.ts" },
      status: "done",
      result: { ok: true, content: "x" },
    }),
    JSON.stringify({
      type: "turn_end",
      turnId: "t1",
      ts: 160,
      finishReason: "completed",
      meta: { model: "m1", elapsedMs: 50 },
    }),
  ].join("\n");

  const parsed = parseLogFile(text, (line) => logs.push(line), "s1.jsonl");
  assert.equal(logs.length, 0);
  assert.equal(parsed.header.schemaVersion, 2);
  assert.equal(parsed.events.length, 3);

  const step = parsed.events[1];
  assert.equal(step.toolCalls.length, 1);
  assert.equal(step.toolCalls[0].id, "c1");
  assert.equal(step.toolCalls[0].result, JSON.stringify({ ok: true, content: "x" }, null, 2));

  const turnEnd = parsed.events[2];
  assert.equal(turnEnd.finishReason, "completed");
  assert.equal(turnEnd.meta.model, "m1");
});

test("parseLogFile 兼容 schemaVersion 1 的内联 toolCalls 与字符串结果", () => {
  const text = [
    headerLine({ schemaVersion: 1 }),
    JSON.stringify({
      type: "step",
      turnId: "t1",
      index: 0,
      startedAt: 120,
      endedAt: 150,
      toolCalls: [{ id: "c1", name: "write_file", arguments: {}, status: "error", result: "raw" }],
    }),
  ].join("\n");
  const logs = [];
  const parsed = parseLogFile(text, (line) => logs.push(line), "s1.jsonl");
  assert.equal(parsed.header.schemaVersion, 1);
  assert.equal(parsed.events[0].toolCalls[0].result, "raw");
  assert.equal(parsed.events[0].toolCalls[0].status, "error");
  assert.equal(logs.length, 0);
});

test("parseLogFile 处理缺少会话头、坏行、高版本与无效 tool_call", () => {
  const logs = [];
  assert.equal(
    parseLogFile(JSON.stringify({ type: "user", turnId: "t1", ts: 1, content: "x" }), (l) => logs.push(l), "a"),
    null,
  );
  assert.match(logs.join("\n"), /缺少会话头/);

  const badLogs = [];
  const text = [
    headerLine(),
    JSON.stringify({ type: "user", turnId: "t1", ts: 110, content: "保留" }),
    "{broken-middle",
    JSON.stringify({ type: "tool_call", turnId: "t1", stepIndex: 0, id: "c1", name: "t" }),
    JSON.stringify({ type: "unknown", turnId: "t1" }),
    "{broken-tail",
  ].join("\n");
  const parsed = parseLogFile(text, (l) => badLogs.push(l), "b.jsonl");
  assert.equal(parsed.events.length, 1);
  assert.match(badLogs.join("\n"), /第 3 行解析失败/);
  assert.match(badLogs.join("\n"), /最后一行不完整/);
  assert.match(badLogs.join("\n"), /未找到所属 Step/);

  const highLogs = [];
  parseLogFile(headerLine({ schemaVersion: 99 }), (l) => highLogs.push(l), "c.jsonl");
  assert.match(highLogs.join("\n"), /高于当前支持版本/);
});

test("parseLogFile 归一化用户图片引用并过滤非法资产名", () => {
  const text = [
    headerLine(),
    JSON.stringify({
      type: "user",
      turnId: "t1",
      ts: 110,
      content: "带图",
      images: [
        { asset: "../evil.png" },
        { asset: "a.png", width: 100, height: 50, name: "x".repeat(200) },
      ],
    }),
  ].join("\n");
  const parsed = parseLogFile(text, () => {}, "img.jsonl");
  const images = parsed.events[0].images;
  assert.equal(images.length, 1);
  assert.equal(images[0].asset, "a.png");
  assert.equal(images[0].width, 100);
  assert.equal(images[0].name.length, 120);
});

test("summarizeLog 与 normalizeSummary 计算摘要并做防御", () => {
  const parsed = parseLogFile(
    [
      headerLine(),
      JSON.stringify({ type: "user", turnId: "t1", ts: 120, content: "  第一个   问题  " }),
      JSON.stringify({ type: "step", turnId: "t1", index: 0, startedAt: 120, endedAt: 140 }),
      JSON.stringify({
        type: "turn_end",
        turnId: "t1",
        ts: 150,
        finishReason: "completed",
        meta: { model: "m1", elapsedMs: 20 },
      }),
      JSON.stringify({ type: "user", turnId: "t2", ts: 180, content: "第二个" }),
    ].join("\n"),
    () => {},
    "s.jsonl",
  );
  const summary = summarizeLog("s1", parsed);
  assert.equal(summary.title, "第一个 问题");
  assert.equal(summary.stepCount, 1);
  assert.equal(summary.model, "m1");
  assert.equal(summary.updatedAt, 180);

  assert.equal(normalizeSummary({ id: "../evil" }), null);
  assert.deepEqual(normalizeSummary({ id: "abc", title: "  标题  ", createdAt: 1 }), {
    id: "abc",
    title: "标题",
    createdAt: 1,
    updatedAt: 0,
    model: "",
    stepCount: 0,
  });
  assert.equal(normalizeSummary({ id: "abc", title: "   " }).title, "新会话");
});

test("deriveTitle 与 normalizeGeneratedTitle 规范化标题文本", () => {
  assert.equal(deriveTitle("  多   行  空白 "), "多 行 空白");
  assert.equal(deriveTitle("a".repeat(60)).length, 40);
  assert.equal(deriveTitle("   "), "新会话");

  assert.equal(normalizeGeneratedTitle("标题：修复登录问题\n补充说明"), "修复登录问题");
  assert.equal(normalizeGeneratedTitle("**重构方案**"), "重构方案");
  assert.equal(normalizeGeneratedTitle("「重构方案」"), "「重构方案」");
  assert.equal(normalizeGeneratedTitle("   "), null);
});

test("toToolCallLogRecord 结构化 JSON 结果并附带图片引用", () => {
  const record = toToolCallLogRecord("t1", 0, {
    id: "c1",
    name: "read_file",
    arguments: { path: "a.ts" },
    status: "done",
    result: JSON.stringify({ ok: true }),
    startedAt: 10,
    endedAt: 20,
  }, [{ asset: "a.png" }]);
  assert.equal(record.type, "tool_call");
  assert.deepEqual(record.result, { ok: true });
  assert.deepEqual(record.images, [{ asset: "a.png" }]);
  assert.equal(record.startedAt, 10);

  const plain = toToolCallLogRecord("t1", 0, {
    id: "c2",
    name: "x",
    arguments: {},
    status: "done",
    result: "not-json",
  });
  assert.equal(plain.result, "not-json");
  assert.equal("images" in plain, false);

  const empty = toToolCallLogRecord("t1", 0, {
    id: "c3",
    name: "x",
    arguments: {},
    status: "done",
    result: "",
  });
  assert.deepEqual(empty.result, {});
});

test("buildModelHistory 还原用户、助手、工具与工具图片消息", () => {
  const history = buildModelHistory([
    { type: "user", turnId: "t1", ts: 1, content: "问题" },
    {
      type: "step",
      turnId: "t1",
      index: 0,
      startedAt: 2,
      endedAt: 3,
      content: "回答",
      toolCalls: [
        {
          id: "c1",
          name: "read_file",
          arguments: { path: "a.png" },
          status: "done",
          result: "ok",
          images: [{ dataUrl: "data:image/png;base64,AAA", name: "a.png" }],
        },
      ],
    },
    {
      type: "step",
      turnId: "t2",
      index: 0,
      startedAt: 4,
      endedAt: 5,
      interrupted: true,
      content: "中断",
    },
  ]);
  assert.equal(history.length, 4);
  assert.equal(history[0].role, "user");
  assert.equal(history[1].role, "assistant");
  assert.equal(history[1].toolCalls[0].id, "c1");
  assert.equal(history[2].role, "tool");
  assert.equal(history[2].toolCallId, "c1");
  assert.equal(history[3].role, "user");
  assert.equal(history[3].synthetic, "tool_image");
  assert.equal(history[3].images[0].dataUrl, "data:image/png;base64,AAA");
});

test("toReplayEvents 通过 readAsset 还原图片并保留缺失资产的处理", async () => {
  const requested = [];
  const readAsset = async (asset) => {
    requested.push(asset);
    return asset === "a.png" ? "data:image/png;base64,AAA" : null;
  };
  const events = [
    {
      type: "user",
      turnId: "t1",
      ts: 1,
      content: "看图",
      images: [
        { asset: "a.png", name: "图", width: 10, height: 20 },
        { asset: "missing.png" },
      ],
    },
    {
      type: "step",
      turnId: "t1",
      index: 0,
      startedAt: 2,
      endedAt: 3,
      toolCalls: [
        {
          id: "c1",
          name: "t",
          arguments: {},
          status: "done",
          result: "ok",
          images: [{ asset: "a.png" }, { dataUrl: "data:image/png;base64,INLINE" }],
        },
      ],
    },
    { type: "turn_end", turnId: "t1", ts: 4, finishReason: "completed" },
  ];

  const replay = await toReplayEvents(events, readAsset);
  assert.deepEqual(requested, ["a.png", "missing.png", "a.png"]);
  assert.equal(replay[0].images.length, 1);
  assert.deepEqual(replay[0].images[0], {
    dataUrl: "data:image/png;base64,AAA",
    name: "图",
    width: 10,
    height: 20,
  });
  assert.equal(replay[1].toolCalls[0].images.length, 2);
  assert.equal(replay[1].toolCalls[0].images[0].dataUrl, "data:image/png;base64,AAA");
  assert.equal(replay[1].toolCalls[0].images[1].dataUrl, "data:image/png;base64,INLINE");
  assert.equal(replay[2].type, "turn_end");
  // 原始事件不被就地修改
  assert.equal(events[0].images.length, 2);
});
