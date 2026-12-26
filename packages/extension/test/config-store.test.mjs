import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConfigStore } from "../src/config-store.ts";

function createContext(dir) {
  const globalState = new Map();
  const secrets = new Map();
  return {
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
    globalStateMap: globalState,
    secretsMap: secrets,
  };
}

async function withTempStore(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "runfold-config-"));
  const logs = [];
  try {
    await run({ dir, logs, context: createContext(dir) });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("旧版单来源 settings 与 credentials 自动迁移为多来源结构", async () => {
  await withTempStore(async ({ dir, logs, context }) => {
    await fs.writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({
        schemaVersion: 1,
        provider: "minimax",
        baseUrl: "https://api.minimax.cn/v1",
        model: "DeepSeek-Flash",
        searchProvider: "deepseek",
        supportsVision: true,
        contextWindow: 1_048_576,
      }),
    );
    await fs.writeFile(
      path.join(dir, "credentials.json"),
      JSON.stringify({ schemaVersion: 1, apiKey: "sk-old", searchApiKey: "sk-search" }),
    );
    const store = new ConfigStore(context, (line) => logs.push(line));
    const sources = await store.listSources();
    assert.equal(sources.length, 1);
    assert.equal(sources[0].name, "MiniMax");
    assert.equal(sources[0].provider, "minimax");
    assert.equal(sources[0].model, "DeepSeek-Flash");
    assert.equal(sources[0].hasApiKey, true);
    assert.equal(sources[0].active, true);

    const loaded = await store.load();
    assert.equal(loaded.config.provider, "minimax");
    assert.equal(loaded.config.model, "DeepSeek-Flash");
    assert.equal(loaded.apiKey, "sk-old");
    assert.equal(loaded.searchApiKey, "sk-search");

    const settings = JSON.parse(await fs.readFile(path.join(dir, "settings.json"), "utf8"));
    assert.equal(settings.schemaVersion, 3);
    assert.equal(settings.speech.language, "auto");
    assert.equal(settings.activeSourceId, sources[0].id);
    assert.equal(settings.sources[0].id, sources[0].id);
    assert.equal(settings.sources[0].name, "MiniMax");

    const credentials = JSON.parse(await fs.readFile(path.join(dir, "credentials.json"), "utf8"));
    assert.equal(credentials.schemaVersion, 2);
    assert.equal(credentials.sourceApiKeys[sources[0].id], "sk-old");
    assert.equal(credentials.searchApiKey, "sk-search");
  });
});

test("本地语音设置读写：默认值、自定义目录与恢复默认、非法语言忽略", async () => {
  await withTempStore(async ({ context, logs }) => {
    const store = new ConfigStore(context, (line) => logs.push(line));
    assert.deepEqual(await store.getSpeechSettings(), { language: "auto" });

    const customDir = path.join(context.globalStorageUri.fsPath, "my-models");
    const updated = await store.updateSpeechSettings({ modelDir: customDir, language: "zh" });
    assert.equal(updated.modelDir, customDir);
    assert.equal(updated.language, "zh");
    assert.deepEqual(await store.getSpeechSettings(), { language: "zh", modelDir: customDir });

    // 读取 v2 旧设置时自动补齐 speech 并升级 schemaVersion
    const raw = JSON.parse(
      await fs.readFile(path.join(context.globalStorageUri.fsPath, "settings.json"), "utf8"),
    );
    raw.schemaVersion = 2;
    delete raw.speech;
    await fs.writeFile(path.join(context.globalStorageUri.fsPath, "settings.json"), JSON.stringify(raw));
    assert.deepEqual(await store.getSpeechSettings(), { language: "auto" });
    const migrated = JSON.parse(
      await fs.readFile(path.join(context.globalStorageUri.fsPath, "settings.json"), "utf8"),
    );
    assert.equal(migrated.schemaVersion, 3);

    const reset = await store.updateSpeechSettings({ modelDir: null, language: "invalid" });
    assert.equal(reset.modelDir, undefined);
    assert.equal(reset.language, "auto");
  });
});

test("来源增删改切与按来源隔离 API Key", async () => {
  await withTempStore(async ({ context, logs }) => {
    const store = new ConfigStore(context, (line) => logs.push(line));
    const initial = await store.listSources();
    assert.equal(initial.length, 1);
    assert.equal(initial[0].active, true);
    const mockId = initial[0].id;
    // 默认配置需落盘，重复读取时来源 id 保持稳定
    assert.equal((await store.listSources())[0].id, mockId);

    const created = await store.saveSource({
      provider: "minimax",
      baseUrl: "https://api.minimax.cn/v1",
      model: "DeepSeek-Flash",
      apiKey: "sk-mini",
      supportsVision: true,
      contextWindow: 1_048_576,
    });
    assert.equal(created.source.active, true);
    assert.equal(created.source.name, "MiniMax");
    assert.equal(created.apiKey, "sk-mini");
    let loaded = await store.load();
    assert.equal(loaded.config.provider, "minimax");
    assert.equal(loaded.apiKey, "sk-mini");

    // 编辑非当前来源不改变当前激活来源
    const edited = await store.saveSource({
      id: mockId,
      name: "本地 Mock",
      provider: "mock",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "sk-mock",
      supportsVision: true,
      contextWindow: 128_000,
    });
    assert.equal(edited.source.active, false);
    assert.equal(edited.source.name, "本地 Mock");
    let sources = await store.listSources();
    assert.equal(sources.length, 2);
    assert.equal(sources.find((item) => item.id === mockId).hasApiKey, true);
    assert.equal(sources.find((item) => item.active).id, created.source.id);
    loaded = await store.load();
    assert.equal(loaded.apiKey, "sk-mini");

    await store.activateSource(mockId);
    loaded = await store.load();
    assert.equal(loaded.config.provider, "mock");
    assert.equal(loaded.apiKey, "sk-mock");

    await store.deleteSource(created.source.id);
    sources = await store.listSources();
    assert.equal(sources.length, 1);
    assert.equal(sources[0].id, mockId);
    await assert.rejects(() => store.deleteSource(mockId), /至少保留一个模型来源/);

    const credentials = JSON.parse(
      await fs.readFile(path.join(context.globalStorageUri.fsPath, "credentials.json"), "utf8"),
    );
    assert.equal(credentials.sourceApiKeys[created.source.id], undefined);
    assert.equal(credentials.sourceApiKeys[mockId], "sk-mock");
  });
});

test("复制来源复用连接与 Key 且保持原激活来源，仅编辑连接参数不重置模型状态", async () => {
  await withTempStore(async ({ context, logs }) => {
    const store = new ConfigStore(context, (line) => logs.push(line));

    const created = await store.saveSource({
      provider: "minimax",
      baseUrl: "https://api.minimax.cn/v1",
      model: "DeepSeek-Flash",
      supportsVision: true,
      contextWindow: 1_048_576,
      apiKey: "sk-mini",
      params: { reasoningEffort: "high", temperature: 0.7 },
    });
    const minimaxId = created.source.id;
    assert.equal(created.source.active, true);
    assert.deepEqual(created.source.params, { reasoningEffort: "high", temperature: 0.7 });

    // 仅修改名称，不传模型/能力，应保留已选模型与能力
    const edited = await store.saveSource({
      id: minimaxId,
      name: "MiniMax 主来源",
      provider: "minimax",
      baseUrl: "https://api.minimax.cn/v1",
    });
    assert.equal(edited.source.name, "MiniMax 主来源");
    assert.equal(edited.source.model, "DeepSeek-Flash");
    assert.equal(edited.source.supportsVision, true);
    assert.equal(edited.source.contextWindow, 1_048_576);

    const duplicated = await store.duplicateSource(minimaxId);
    assert.equal(duplicated.name, "MiniMax 主来源 副本");
    assert.equal(duplicated.provider, "minimax");
    assert.equal(duplicated.model, "DeepSeek-Flash");
    assert.deepEqual(duplicated.params, { reasoningEffort: "high", temperature: 0.7 });
    assert.equal(duplicated.hasApiKey, true);
    assert.equal(duplicated.active, false);

    const duplicatedAgain = await store.duplicateSource(minimaxId);
    assert.equal(duplicatedAgain.name, "MiniMax 主来源 副本 2");

    const sources = await store.listSources();
    // 默认 Mock 来源 + MiniMax 来源 + 两张复制卡片
    assert.equal(sources.length, 4);
    assert.equal(sources.find((item) => item.id === minimaxId).active, true);
    // 复制出的来源拿到同一份 Key 的独立副本
    const credentials = JSON.parse(
      await fs.readFile(path.join(context.globalStorageUri.fsPath, "credentials.json"), "utf8"),
    );
    assert.equal(credentials.sourceApiKeys[duplicated.id], "sk-mini");
    await assert.rejects(() => store.duplicateSource("missing"), /要复制的模型来源不存在/);
  });
});

test("全局联网搜索设置独立保存且不影响来源列表", async () => {
  await withTempStore(async ({ context, logs }) => {
    const store = new ConfigStore(context, (line) => logs.push(line));
    const before = await store.listSources();
    await store.saveGlobalSettings({ searchProvider: "off" });
    assert.equal((await store.load()).config.searchProvider, "off");
    await store.saveGlobalSettings({ searchProvider: "deepseek", searchApiKey: "sk-search" });
    const loaded = await store.load();
    assert.equal(loaded.config.searchProvider, "deepseek");
    assert.equal(loaded.searchApiKey, "sk-search");
    const after = await store.listSources();
    assert.equal(after.length, before.length);
    assert.equal(after[0].id, before[0].id);
  });
});
