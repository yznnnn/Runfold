import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildMachineKey,
  computeMachineFingerprint,
  loadOrCreateInstanceConfig,
  resolveActiveDataDir,
} from "../src/instance-config.ts";
import { SessionStore } from "../src/session/store/session-store.ts";
import { workspaceKey } from "../src/storage.ts";

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-instance-"));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function createConfig(overrides = {}) {
  return {
    schemaVersion: 1,
    machineKey: "test-machine-0123456789ab-1766000000000-abcdefabcdef",
    machineName: "test-machine",
    mode: "local",
    local: { dataDir: null },
    client: { serverUrl: "", dataDir: null },
    server: { dataDir: null, host: "127.0.0.1", port: 18765 },
    ...overrides,
  };
}

test("首次启动生成 instance.json、machineKey 与默认本地数据目录", async () => {
  await withTempDir(async (dir) => {
    const logs = [];
    const loaded = loadOrCreateInstanceConfig(dir, (line) => logs.push(line));
    assert.equal(loaded.filePath, path.join(dir, "instance.json"));
    assert.equal(loaded.config.schemaVersion, 1);
    assert.equal(loaded.config.mode, "local");
    assert.deepEqual(loaded.config.local, { dataDir: null });
    assert.deepEqual(loaded.config.client, { serverUrl: "", dataDir: null });
    assert.equal(loaded.config.server.port, 18765);
    assert.match(loaded.config.machineKey, /^[a-z0-9][a-z0-9-]{0,63}$/);

    // 最后三段依次为 fingerprint12 / timestamp13 / random12
    const parts = loaded.config.machineKey.split("-");
    assert.match(parts.at(-3), /^[0-9a-f]{12}$/);
    assert.match(parts.at(-2), /^\d{13}$/);
    assert.match(parts.at(-1), /^[0-9a-f]{12}$/);

    assert.equal(loaded.dataDir, path.join(dir, "local"));
    assert.equal(
      await fs.stat(loaded.dataDir).then((stat) => stat.isDirectory()),
      true,
    );
    const raw = JSON.parse(await fs.readFile(path.join(dir, "instance.json"), "utf8"));
    assert.equal(raw.machineKey, loaded.config.machineKey);
    assert.equal(raw.machineName, loaded.config.machineName);

    const again = loadOrCreateInstanceConfig(dir, () => {});
    assert.equal(again.config.machineKey, loaded.config.machineKey);
    assert.equal(again.dataDir, loaded.dataDir);
  });
});

test("按模式解析活跃数据目录：本地默认 local/、客户端默认 client/、服务器复用本地目录", () => {
  const root = path.join(os.tmpdir(), "runfold-resolve-root");
  assert.equal(resolveActiveDataDir(createConfig(), root), path.join(root, "local"));

  const customLocal = path.join(root, "custom-local");
  const localCustomConfig = createConfig({ local: { dataDir: customLocal } });
  assert.equal(resolveActiveDataDir(localCustomConfig, root), path.resolve(customLocal));

  const clientDefault = createConfig({ mode: "client" });
  assert.equal(resolveActiveDataDir(clientDefault, root), path.join(root, "client"));
  const customClient = path.join(root, "custom-client");
  assert.equal(
    resolveActiveDataDir(createConfig({ mode: "client", client: { serverUrl: "http://a", dataDir: customClient } }), root),
    path.resolve(customClient),
  );

  assert.equal(
    resolveActiveDataDir(createConfig({ mode: "server", local: { dataDir: customLocal } }), root),
    path.resolve(customLocal),
  );
  const customServer = path.join(root, "custom-server");
  assert.equal(
    resolveActiveDataDir(createConfig({ mode: "server", server: { dataDir: customServer, host: "127.0.0.1", port: 18765 } }), root),
    path.resolve(customServer),
  );
});

test("machineKey 组装规则与指纹格式", () => {
  const key = buildMachineKey("My Laptop!", "0123456789ab", 1766000000123, "abcdefabcdef");
  assert.equal(key, "my-laptop-0123456789ab-1766000000123-abcdefabcdef");
  const neutral = buildMachineKey("中文机器名", "0123456789ab", 1766000000123, "abcdefabcdef");
  assert.equal(neutral, "machine-0123456789ab-1766000000123-abcdefabcdef");
  const longName = buildMachineKey("abcdefghijklmnopqrstuvwxyz", "0123456789ab", 1766000000123, "abcdefabcdef");
  assert.equal(longName.split("-")[0], "abcdefghijklmnop");
  assert.match(computeMachineFingerprint(), /^[0-9a-f]{12}$/);
});

test("不兼容的旧布局目录仅记录警告，不读取、移动或删除文件", async () => {
  await withTempDir(async (dir) => {
    const storageRoot = path.join(dir, "storage");
    const localDir = path.join(dir, "legacy-local");
    await fs.mkdir(path.join(localDir, "sessions", "old-workspace"), { recursive: true });
    await fs.writeFile(path.join(localDir, "sessions", "old-workspace", "index.json"), "{}");
    await fs.writeFile(path.join(localDir, "credentials.json"), "{}");
    await fs.writeFile(
      path.join(localDir, "settings.json"),
      JSON.stringify({ schemaVersion: 2, activeSourceId: "x" }),
    );
    await fs.mkdir(storageRoot, { recursive: true });
    await fs.writeFile(
      path.join(storageRoot, "instance.json"),
      JSON.stringify(createConfig({ local: { dataDir: localDir } })),
    );
    const logs = [];
    const loaded = loadOrCreateInstanceConfig(storageRoot, (line) => logs.push(line));
    assert.equal(loaded.dataDir, path.resolve(localDir));
    assert.ok(loaded.warnings.length >= 3);
    assert.ok(logs.some((line) => line.includes("数据目录结构不兼容")));
    // 原文件原样保留
    assert.equal(await fs.readFile(path.join(localDir, "credentials.json"), "utf8"), "{}");
    assert.equal(
      await fs.stat(path.join(localDir, "sessions", "old-workspace")).then((stat) => stat.isDirectory()),
      true,
    );
  });
});

test("SessionStore 将会话写入 sessions/<machineKey>/<workspaceKey>/", async () => {
  await withTempDir(async (dir) => {
    const workspaceRoot = path.join(dir, "workspace");
    await fs.mkdir(workspaceRoot, { recursive: true });
    const machineKey = "test-machine-0123456789ab-1766000000000-abcdefabcdef";
    const store = new SessionStore(dir, machineKey, workspaceRoot, () => {});
    await store.init();
    const sessionId = store.createSessionId();
    await store.appendUser(sessionId, { turnId: "t1", ts: 1766000000000, content: "hello" });
    const expectedDir = path.join(dir, "sessions", machineKey, workspaceKey(workspaceRoot));
    assert.equal(
      await fs.stat(path.join(expectedDir, `${sessionId}.jsonl`)).then((stat) => stat.isFile()),
      true,
    );
    assert.equal(
      await fs.stat(path.join(expectedDir, "index.json")).then((stat) => stat.isFile()),
      true,
    );
    assert.equal(store.getActiveSessionId(), sessionId);
  });
});
