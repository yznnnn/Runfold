import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConfigStore } from "../src/config-store.ts";
import { SettingsStore } from "../src/settings-store.ts";
import {
  defaultSpeechModelDir,
  isSpeechModelInstalled,
  speechModelPaths,
} from "../src/speech/model-files.ts";
import { downloadSpeechModelFiles } from "../src/speech/model-download.ts";
import { SpeechService } from "../src/speech/speech-service.ts";

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-speech-"));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("模型目录约定与安装检测：model.int8.onnx 与 tokens.txt 同时存在且体积达标才视为已安装", async () => {
  await withTempDir(async (dir) => {
    const modelDir = defaultSpeechModelDir(dir);
    assert.equal(modelDir, path.join(dir, "resources", "speech-models", "sense-voice-int8"));
    assert.equal(await isSpeechModelInstalled(modelDir), false);

    const paths = speechModelPaths(modelDir);
    await fs.mkdir(modelDir, { recursive: true });
    await fs.writeFile(paths.modelPath, Buffer.alloc(1024 * 1024 + 1));
    assert.equal(await isSpeechModelInstalled(modelDir), false);

    await fs.writeFile(paths.tokensPath, Buffer.alloc(128));
    assert.equal(await isSpeechModelInstalled(modelDir), true);
  });
});

test("模型下载：主地址失败回退镜像、写入校验哈希并清理临时文件", async () => {
  await withTempDir(async (dir) => {
    const modelContent = Buffer.from("fake-sense-voice-model-data");
    const tokensContent = Buffer.from("token-a\ntoken-b\n");
    const files = [
      {
        name: "model.int8.onnx",
        size: modelContent.byteLength,
        sha256: crypto.createHash("sha256").update(modelContent).digest("hex"),
        urls: ["https://primary.invalid/model", "https://mirror.invalid/model"],
      },
      {
        name: "tokens.txt",
        size: tokensContent.byteLength,
        urls: ["https://primary.invalid/tokens"],
      },
    ];
    const requested = [];
    const fetchImpl = async (url) => {
      requested.push(url);
      if (url.startsWith("https://primary.invalid/model")) {
        return new Response("upstream error", { status: 502 });
      }
      if (url.includes("/model")) {
        return new Response(modelContent);
      }
      return new Response(tokensContent);
    };
    const progress = [];
    await downloadSpeechModelFiles({
      targetDir: dir,
      files,
      fetchImpl,
      onProgress: (value) => progress.push(value),
    });
    assert.deepEqual(
      requested.sort(),
      [
        "https://mirror.invalid/model",
        "https://primary.invalid/model",
        "https://primary.invalid/tokens",
      ].sort(),
    );
    assert.deepEqual(await fs.readFile(path.join(dir, "model.int8.onnx")), modelContent);
    assert.deepEqual(await fs.readFile(path.join(dir, "tokens.txt")), tokensContent);
    assert.equal(progress[progress.length - 1].receivedBytes, files[0].size + files[1].size);
    assert.equal(progress[progress.length - 1].totalBytes, files[0].size + files[1].size);
    const entries = await fs.readdir(dir);
    assert.equal(entries.some((name) => name.endsWith(".part")), false);
  });
});

test("SpeechService 状态与设置：默认目录、自定义目录切换、恢复默认与语言校验", async () => {
  await withTempDir(async (dataDir) => {
    const distDir = path.join(dataDir, "dist");
    await fs.mkdir(path.join(distDir, "node_modules", "sherpa-onnx"), { recursive: true });
    await fs.writeFile(path.join(distDir, "node_modules", "sherpa-onnx", "package.json"), "{}");
    await fs.writeFile(path.join(distDir, "speech-worker.js"), "// worker");

    const writeModel = async (dir) => {
      const paths = speechModelPaths(dir);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(paths.modelPath, Buffer.alloc(1024 * 1024 + 1));
      await fs.writeFile(paths.tokensPath, Buffer.alloc(128));
    };

    const globalState = new Map();
    const secrets = new Map();
    const settingsStore = new SettingsStore(
      {
        globalStorageUri: { fsPath: path.join(dataDir, "storage") },
        globalState: {
          get: (key) => globalState.get(key),
          update: async (key, value) => {
            if (value === undefined) {
              globalState.delete(key);
            } else {
              globalState.set(key, value);
            }
          },
        },
        secrets: {
          get: async (key) => secrets.get(key),
          delete: async (key) => {
            secrets.delete(key);
          },
        },
      },
      () => {},
    );
    const configStore = new ConfigStore(settingsStore);
    const customDir = path.join(dataDir, "custom-model");
    const statuses = [];
    const service = new SpeechService({
      dataDir: path.join(dataDir, "storage"),
      distDir,
      configStore,
      log: () => {},
      chooseDirectory: async () => customDir,
      onStatusChange: (status) => statuses.push(status),
    });

    const initial = await service.getStatus();
    assert.equal(initial.engineAvailable, true);
    assert.equal(initial.modelInstalled, false);
    assert.equal(initial.ready, false);
    assert.equal(initial.customDir, false);
    assert.equal(initial.modelDir, defaultSpeechModelDir(path.join(dataDir, "storage")));
    assert.equal(initial.language, "auto");

    await writeModel(initial.modelDir);
    const installed = await service.getStatus();
    assert.equal(installed.modelInstalled, true);
    assert.equal(installed.ready, true);

    await writeModel(customDir);
    const chosen = await service.chooseModelDir();
    assert.equal(chosen.customDir, true);
    assert.equal(chosen.modelDir, customDir);
    assert.equal(chosen.ready, true);

    const zh = await service.setLanguage("zh");
    assert.equal(zh.language, "zh");
    assert.equal((await configStore.getSpeechSettings()).language, "zh");
    await assert.rejects(() => service.setLanguage("fr"), /不支持/);

    const reset = await service.resetModelDir();
    assert.equal(reset.customDir, false);
    assert.equal(reset.modelDir, defaultSpeechModelDir(path.join(dataDir, "storage")));
    assert.ok(statuses.length >= 3);
    service.dispose();
  });
});

test("模型下载：哈希不匹配时报错且不留下目标文件或临时文件", async () => {
  await withTempDir(async (dir) => {
    const content = Buffer.from("corrupted");
    const files = [
      {
        name: "model.int8.onnx",
        size: content.byteLength,
        sha256: "0".repeat(64),
        urls: ["https://example.invalid/model"],
      },
    ];
    await assert.rejects(
      () =>
        downloadSpeechModelFiles({
          targetDir: dir,
          files,
          fetchImpl: async () => new Response(content),
        }),
      /校验失败/,
    );
    assert.deepEqual(await fs.readdir(dir), []);
  });
});

test("旧版 speech-models 目录与指向旧默认目录的 modelDir 在加载时迁移到 resources/", async () => {
  await withTempDir(async (dir) => {
    const oldModelDir = path.join(dir, "speech-models", "sense-voice-int8");
    await fs.mkdir(oldModelDir, { recursive: true });
    await fs.writeFile(path.join(oldModelDir, "model.int8.onnx"), Buffer.alloc(16));
    const activeSourceId = "22222222-2222-4222-8222-222222222222";
    await fs.writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({
        schemaVersion: 3,
        activeSourceId,
        searchProvider: "deepseek",
        sources: [
          {
            id: activeSourceId,
            name: "Mock",
            provider: "mock",
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4o-mini",
            supportsVision: true,
            contextWindow: 128000,
            updatedAt: 1,
          },
        ],
        speech: { language: "auto", modelDir: oldModelDir },
      }),
    );
    const globalState = new Map();
    const secrets = new Map();
    const settingsStore = new SettingsStore(
      {
        globalStorageUri: { fsPath: dir },
        globalState: {
          get: (key) => globalState.get(key),
          update: async (key, value) => {
            if (value === undefined) {
              globalState.delete(key);
            } else {
              globalState.set(key, value);
            }
          },
        },
        secrets: {
          get: async (key) => secrets.get(key),
          delete: async (key) => {
            secrets.delete(key);
          },
        },
      },
      () => {},
    );
    const configStore = new ConfigStore(settingsStore);
    assert.deepEqual(await configStore.getSpeechSettings(), { language: "auto" });
    assert.equal(await isSpeechModelInstalled(defaultSpeechModelDir(dir)), false);
    assert.equal(
      await fs.access(path.join(dir, "resources", "speech-models", "sense-voice-int8", "model.int8.onnx")).then(
        () => true,
        () => false,
      ),
      true,
    );
    assert.equal(await fs.access(path.join(dir, "speech-models")).then(() => true, () => false), false);
  });
});
