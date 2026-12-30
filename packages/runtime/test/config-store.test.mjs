import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BrowserSettingsStore } from "../src/browser/settings.ts";
import { ConfigStore } from "../src/config-store.ts";
import { SettingsStore } from "../src/settings/settings-store.ts";
import { McpConfigStore } from "../src/settings/mcp-config.ts";
import { SkillStateStore } from "../src/skills/state.ts";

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

function createStores(context, logs) {
  const settingsStore = new SettingsStore(context, (line) => logs.push(line));
  return { settingsStore, configStore: new ConfigStore(settingsStore) };
}

async function readSettings(dir) {
  return JSON.parse(await fs.readFile(path.join(dir, "settings.json"), "utf8"));
}

test("旧版单来源 settings 与 credentials 自动迁移为统一 settings.json", async () => {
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
    const { configStore: store } = createStores(context, logs);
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

    const settings = await readSettings(dir);
    assert.equal(settings.schemaVersion, 4);
    assert.equal(settings.speech.language, "auto");
    assert.equal(settings.models.activeSourceId, sources[0].id);
    assert.equal(settings.models.sources[0].id, sources[0].id);
    assert.equal(settings.models.sources[0].name, "MiniMax");
    assert.equal(settings.secrets.sourceApiKeys[sources[0].id], "sk-old");
    assert.equal(settings.secrets.searchApiKey, "sk-search");
    assert.equal(settings.browser.enabled, false);
    assert.equal(settings.mcp.servers.websearch.builtin, true);
    assert.deepEqual(settings.skills, { disabled: [], approved: [] });

    const leftovers = await fs.readdir(dir);
    assert.equal(leftovers.includes("credentials.json"), false);
  });
});

test("本地语音设置读写：默认值、自定义目录与恢复默认、非法语言忽略", async () => {
  await withTempStore(async ({ dir, context, logs }) => {
    const { configStore: store } = createStores(context, logs);
    assert.deepEqual(await store.getSpeechSettings(), { language: "auto" });

    const customDir = path.join(context.globalStorageUri.fsPath, "my-models");
    const updated = await store.updateSpeechSettings({ modelDir: customDir, language: "zh" });
    assert.equal(updated.modelDir, customDir);
    assert.equal(updated.language, "zh");
    assert.deepEqual(await store.getSpeechSettings(), { language: "zh", modelDir: customDir });

    // 读取 v3 旧设置时自动补齐 speech 并升级为统一 v4 结构
    const raw = await readSettings(dir);
    await fs.writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({
        schemaVersion: 3,
        activeSourceId: raw.models.activeSourceId,
        searchProvider: raw.models.searchProvider,
        sources: raw.models.sources,
      }),
    );
    const { configStore: reloaded } = createStores(context, logs);
    assert.deepEqual(await reloaded.getSpeechSettings(), { language: "auto" });
    const migrated = await readSettings(dir);
    assert.equal(migrated.schemaVersion, 4);
    assert.equal(migrated.speech.language, "auto");

    const reset = await reloaded.updateSpeechSettings({ modelDir: null, language: "invalid" });
    assert.equal(reset.modelDir, undefined);
    assert.equal(reset.language, "auto");
  });
});

test("来源增删改切与按来源隔离 API Key", async () => {
  await withTempStore(async ({ dir, context, logs }) => {
    const { configStore: store } = createStores(context, logs);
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

    const settings = await readSettings(dir);
    assert.equal(settings.secrets.sourceApiKeys[created.source.id], undefined);
    assert.equal(settings.secrets.sourceApiKeys[mockId], "sk-mock");
  });
});

test("复制来源复用连接与 Key 且保持原激活来源，仅编辑连接参数不重置模型状态", async () => {
  await withTempStore(async ({ dir, context, logs }) => {
    const { configStore: store } = createStores(context, logs);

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
    const settings = await readSettings(dir);
    assert.equal(settings.secrets.sourceApiKeys[duplicated.id], "sk-mini");
    await assert.rejects(() => store.duplicateSource("missing"), /要复制的模型来源不存在/);
  });
});

test("全局联网搜索设置独立保存且不影响来源列表", async () => {
  await withTempStore(async ({ context, logs }) => {
    const { configStore: store } = createStores(context, logs);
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

test("旧分散文件一次性迁移到单文件各域，后续各域写入互不覆盖", async () => {
  await withTempStore(async ({ dir, logs, context }) => {
    const sourceId = "11111111-1111-4111-8111-111111111111";
    await fs.writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({
        schemaVersion: 3,
        activeSourceId: sourceId,
        searchProvider: "deepseek",
        sources: [
          {
            id: sourceId,
            name: "MiniMax",
            provider: "minimax",
            baseUrl: "https://api.minimax.cn/v1",
            model: "DeepSeek-Flash",
            supportsVision: true,
            contextWindow: 1_048_576,
            updatedAt: 1,
          },
        ],
        speech: { language: "zh" },
      }),
    );
    await fs.writeFile(
      path.join(dir, "credentials.json"),
      JSON.stringify({ schemaVersion: 2, sourceApiKeys: { [sourceId]: "sk-source" }, searchApiKey: "sk-search" }),
    );
    await fs.writeFile(
      path.join(dir, "siwc.json"),
      JSON.stringify({
        schemaVersion: 1,
        extAgentHostId: "urn:uuid:host-1",
        registration: { clientId: "oaiapp_test", email: "user@example.com" },
      }),
    );
    await fs.writeFile(
      path.join(dir, "mcp.json"),
      JSON.stringify({
        schemaVersion: 1,
        servers: {
          demo: { command: "node", args: ["server.js"], env: { TOKEN: "t" } },
          websearch: { enabled: false, description: "自定义描述" },
        },
      }),
    );
    await fs.writeFile(path.join(dir, "browser.json"), JSON.stringify({ schemaVersion: 1, enabled: true }));
    await fs.writeFile(
      path.join(dir, "skills.json"),
      JSON.stringify({ schemaVersion: 1, disabled: ["user:foo"], approved: ["project:bar"] }),
    );

    const { settingsStore, configStore } = createStores(context, logs);

    const doc = await settingsStore.read();
    assert.equal(doc.schemaVersion, 4);
    assert.equal(doc.models.activeSourceId, sourceId);
    assert.equal(doc.models.sources[0].name, "MiniMax");
    assert.equal(doc.speech.language, "zh");
    assert.equal(doc.secrets.sourceApiKeys[sourceId], "sk-source");
    assert.equal(doc.secrets.searchApiKey, "sk-search");
    assert.equal(doc.secrets.siwc.extAgentHostId, "urn:uuid:host-1");
    assert.equal(doc.mcp.servers.demo.command, "node");
    assert.deepEqual(doc.mcp.servers.demo.env, { TOKEN: "t" });
    assert.equal(doc.mcp.servers.websearch.enabled, false);
    assert.equal(doc.mcp.servers.websearch.description, "自定义描述");
    assert.equal(doc.browser.enabled, true);
    assert.deepEqual(doc.skills, { disabled: ["user:foo"], approved: ["project:bar"] });

    const leftovers = await fs.readdir(dir);
    for (const legacy of ["credentials.json", "siwc.json", "mcp.json", "browser.json", "skills.json"]) {
      assert.equal(leftovers.includes(legacy), false, `${legacy} 应被清理`);
    }

    // 各域通过同一个 SettingsStore 更新，互不覆盖其他域
    const mcpStore = new McpConfigStore(settingsStore, (line) => logs.push(line));
    await mcpStore.load();
    await mcpStore.setEnabled("demo", false);
    const browserStore = new BrowserSettingsStore(settingsStore);
    await browserStore.saveEnabled(false);
    const skillStore = new SkillStateStore({ settingsStore });
    await skillStore.load();
    await skillStore.setEnabled(
      { source: "user", name: "foo" },
      true,
    );
    await configStore.saveGlobalSettings({ searchProvider: "off" });

    const persisted = await readSettings(dir);
    assert.equal(persisted.models.searchProvider, "off");
    assert.equal(persisted.speech.language, "zh");
    assert.equal(persisted.secrets.sourceApiKeys[sourceId], "sk-source");
    assert.equal(persisted.secrets.searchApiKey, "sk-search");
    assert.equal(persisted.secrets.siwc.extAgentHostId, "urn:uuid:host-1");
    assert.equal(persisted.mcp.servers.demo.enabled, false);
    assert.equal(persisted.browser.enabled, false);
    assert.deepEqual(persisted.skills, { disabled: [], approved: ["project:bar"] });

    // 并发更新不同域也按写队列串行合并，不互相覆盖
    await Promise.all([
      configStore.saveGlobalSettings({ searchProvider: "deepseek" }),
      browserStore.saveEnabled(true),
      mcpStore.setEnabled("demo", true),
      skillStore.setEnabled({ source: "project", name: "bar" }, false),
    ]);
    const afterConcurrent = await readSettings(dir);
    assert.equal(afterConcurrent.models.searchProvider, "deepseek");
    assert.equal(afterConcurrent.browser.enabled, true);
    assert.equal(afterConcurrent.mcp.servers.demo.enabled, true);
    assert.equal(afterConcurrent.secrets.sourceApiKeys[sourceId], "sk-source");
    assert.equal(afterConcurrent.secrets.searchApiKey, "sk-search");
    assert.equal(afterConcurrent.secrets.siwc.extAgentHostId, "urn:uuid:host-1");
    assert.deepEqual(afterConcurrent.skills, { disabled: ["project:bar"], approved: [] });
  });
});

test("旧配置中的 disableCopilotChat 在迁移时被清理并返回给启动逻辑", async () => {
  await withTempStore(async ({ dir, logs, context }) => {
    await fs.writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({ schemaVersion: 1, provider: "mock", disableCopilotChat: true }),
    );
    const { configStore } = createStores(context, logs);
    assert.equal(await configStore.consumeLegacyCopilotChatPreference(), true);
    const settings = await readSettings(dir);
    assert.equal(settings.schemaVersion, 4);
    assert.equal("disableCopilotChat" in settings, false);
  });
});
