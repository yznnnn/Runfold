import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runWorkspaceCommand } from "../src/host/command.ts";
import { createCoreCapability } from "@runfold/agent-runtime";

test("run_command 将用户取消信号传递给宿主执行层", async () => {
  const core = createCoreCapability();
  const run = core.tools.find((tool) => tool.spec.name === "run_command");
  const calls = [];
  const host = {
    workspaceRoot: "/workspace",
    async readFile() {
      return { content: "", totalLines: 0, truncated: false };
    },
    async writeFile(filePath) {
      return { path: filePath, bytes: 0, created: true };
    },
    async editFile(filePath) {
      return { path: filePath, replaced: 1 };
    },
    async runCommand(command, options) {
      calls.push({ command, options });
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    },
    async searchFiles() {
      return { files: [], matches: [], truncated: false };
    },
    async approve() {
      return true;
    },
    async askUser() {
      return { status: "declined" };
    },
  };
  const controller = new AbortController();
  const result = await run.execute(
    { command: "echo ok" },
    { env: host, interaction: host, permissionGate: host, callId: "c1", signal: controller.signal },
  );
  assert.equal(result.ok, true);
  assert.equal(calls[0].command, "echo ok");
  assert.equal(calls[0].options.signal, controller.signal);
});

test("run_command 随中止信号终止正在运行的命令", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-cmd-"));
  const script = path.join(tmpDir, "sleep.mjs");
  await fs.writeFile(script, "setTimeout(() => {}, 30000);\n", "utf8");
  const command = `"${process.execPath}" "${script}"`;
  try {
    const pre = new AbortController();
    pre.abort();
    const preResult = await runWorkspaceCommand(process.cwd(), command, {
      signal: pre.signal,
    });
    assert.deepEqual(preResult, {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      cancelled: true,
    });

    const controller = new AbortController();
    const started = Date.now();
    const pending = runWorkspaceCommand(process.cwd(), command, {
      timeoutMs: 60000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 200);
    const result = await pending;
    const elapsed = Date.now() - started;
    assert.equal(result.cancelled, true);
    assert.equal(result.timedOut, false);
    assert.ok(elapsed < 8000, `中止后返回过慢：${elapsed}ms`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
