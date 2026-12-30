import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StorageManager } from "../src/storage/manager.ts";

function createContext(dir) {
  const globalState = new Map();
  const secrets = new Map();
  return {
    globalStorageUri: { fsPath: dir },
    globalState: {
      get: (key) => globalState.get(key),
      update: async (key, value) => {
        if (value === undefined) globalState.delete(key);
        else globalState.set(key, value);
      },
    },
    secrets: {
      get: async (key) => secrets.get(key),
      store: async (key, value) => {
        secrets.set(key, value);
      },
      delete: async (key) => {
        secrets.delete(key);
      },
    },
  };
}

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-storage-manager-"));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function createOptions(dir, overrides = {}) {
  return {
    context: createContext(dir),
    instanceRoot: path.join(dir, "global"),
    adminDir: path.join(dir, "admin"),
    log: () => undefined,
    speech: {
      getStatus: async () => ({ modelInstalled: false, ready: false }),
      startDownload: async () => undefined,
    },
    ...overrides,
  };
}

test("StorageManager 在本地模式统一创建配置、会话存储与 SIWC 凭据存取端口", async () => {
  await withTempDir(async (dir) => {
    const storage = new StorageManager(createOptions(dir));
    try {
      assert.equal(storage.instanceService.isLocalMode(), true);
      assert.equal(storage.settingsStore.dataDir, storage.dataDir);
      assert.ok(storage.dataDir.startsWith(path.join(dir, "global")));
      assert.equal(storage.userSkillsDir, path.join(storage.dataDir, "skills"));

      const { config } = await storage.configStore.load();
      assert.ok(config && typeof config.provider === "string");

      await storage.browserSettings.saveEnabled(true);
      assert.equal(await storage.browserSettings.loadEnabled(), true);
      assert.equal(await storage.computerSettings.loadEnabled(), false);

      await storage.siwcCredentialStore.write({
        schemaVersion: 1,
        extAgentHostId: "host-1",
        credential: {
          clientId: "client-1",
          subject: "user-1",
          idToken: "id-token-1",
          accessToken: "token-1",
          refreshToken: "refresh-1",
          expiresAt: Date.now() + 60_000,
        },
      });
      const loaded = await storage.siwcCredentialStore.read();
      assert.equal(loaded?.credential?.accessToken, "token-1");

      await storage.sessionStore.init();
    } finally {
      await storage.dispose();
    }
  });
});

test("StorageManager 客户端模式下配置缓存只读且复用实例目录", async () => {
  await withTempDir(async (dir) => {
    const instanceRoot = path.join(dir, "global");
    await fs.mkdir(instanceRoot, { recursive: true });
    await fs.writeFile(
      path.join(instanceRoot, "instance.json"),
      JSON.stringify({
        schemaVersion: 1,
        machineKey: "machine-1",
        machineName: "client-1",
        mode: "client",
        local: { dataDir: null },
        client: { serverUrl: "http://127.0.0.1:18765", dataDir: null },
        server: { dataDir: null, host: "127.0.0.1", port: 18765 },
      }),
    );
    const storage = new StorageManager(createOptions(dir, { instanceRoot }));
    try {
      assert.equal(storage.settingsStore.isReadOnly(), true);
      assert.equal(storage.settingsStore.dataDir, storage.dataDir);
      await assert.rejects(
        storage.browserSettings.saveEnabled(true),
        /客户端模式配置由中心服务器统一管理/,
      );
    } finally {
      await storage.dispose();
    }
  });
});
