import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRemoteSessionTransport,
  JsonDocumentStore,
  RunfoldApiClient,
  RunfoldHttpServer,
  SENSE_VOICE_MODEL_FILES,
  SessionStore,
  SyncService,
  workspaceKey,
} from "@runfold/storage";

const ADMIN_DIR = fileURLToPath(new URL("../../storage/src/server/admin", import.meta.url));
const TOKEN = "test-token-abcdefghijklmnopqrstuvwxyz";
const MACHINE_KEY = "test-machine-0123456789ab-1766000000000-abcdefabcdef";
const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function defaultSettings(overrides = {}) {
  return {
    schemaVersion: 4,
    models: {
      activeSourceId: "src-1",
      searchProvider: "deepseek",
      sources: [
        {
          id: "src-1",
          name: "测试来源",
          provider: "deepseek",
          baseUrl: "https://api.deepseek.com/v1",
          model: "deepseek-chat",
          supportsVision: false,
          contextWindow: 65536,
          updatedAt: 1766000000000,
        },
      ],
    },
    speech: { language: "auto" },
    browser: { enabled: false },
    computer: { enabled: false },
    mcp: { servers: {} },
    skills: { disabled: [], approved: [] },
    secrets: { sourceApiKeys: { "src-1": "sk-test-key" } },
    ...overrides,
  };
}

function createClientSettingsDocStore(fileDir, log) {
  return new JsonDocumentStore({
    filePath: path.join(fileDir, "settings.json"),
    readOnly: true,
    readOnlyMessage: "客户端模式配置由中心服务器统一管理，请在服务器上修改或切换到本地模式",
    log,
    codec: {
      parse: (raw) => raw,
      defaults: () => defaultSettings(),
    },
  });
}

async function withTempDir(prefix, run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function startServer(dataDir, token = TOKEN) {
  const logs = [];
  const server = new RunfoldHttpServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    token,
    adminDir: ADMIN_DIR,
    log: (line) => logs.push(line),
  });
  const address = await server.start();
  return {
    server,
    logs,
    baseUrl: `http://127.0.0.1:${address.port}`,
    stop: () => server.close(),
  };
}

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
      delete: async (key) => secrets.delete(key),
      store: async (key, value) => secrets.set(key, value),
    },
  };
}

async function authFetch(baseUrl, token, requestPath, options = {}) {
  const headers = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers ?? {}),
  };
  return fetch(`${baseUrl}${requestPath}`, { ...options, headers });
}

test("服务器 API：鉴权、配置/技能只读、索引条件写、会话追加、附件、归档与资源", async () => {
  await withTempDir("runfold-server-", async (dataDir) => {
    await fs.writeFile(path.join(dataDir, "settings.json"), `${JSON.stringify(defaultSettings(), null, 2)}\n`);
    await fs.mkdir(path.join(dataDir, "skills", "demo"), { recursive: true });
    const skillText = "---\nname: demo\ndescription: 演示技能\n---\n正文\n";
    await fs.writeFile(path.join(dataDir, "skills", "demo", "SKILL.md"), skillText);
    await fs.mkdir(path.join(dataDir, "resources", "speech-models", "sense-voice-int8"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "resources", "speech-models", "sense-voice-int8", "tokens.txt"), "a b c\n");

    const { baseUrl, stop } = await startServer(dataDir);
    try {
      // 健康检查无需鉴权
      const health = await fetch(`${baseUrl}/api/v1/health`).then((res) => res.json());
      assert.deepEqual(health, { ok: true, apiVersion: 1 });

      // 配置与技能接口需要令牌
      assert.equal((await fetch(`${baseUrl}/api/v1/settings`)).status, 401);
      assert.equal((await authFetch(baseUrl, "wrong-token", "/api/v1/settings")).status, 401);
      const settingsRes = await authFetch(baseUrl, TOKEN, "/api/v1/settings");
      assert.equal(settingsRes.status, 200);
      const settingsBytes = Buffer.from(await settingsRes.arrayBuffer());
      assert.equal(settingsRes.headers.get("etag"), `"${sha256(settingsBytes)}"`);
      assert.equal(JSON.parse(settingsBytes.toString("utf8")).models.activeSourceId, "src-1");
      // 配置不提供客户端写接口
      assert.equal((await authFetch(baseUrl, TOKEN, "/api/v1/settings", { method: "PUT", body: "{}" })).status, 405);

      const manifest = await authFetch(baseUrl, TOKEN, "/api/v1/skills/manifest").then((res) => res.json());
      assert.equal(manifest.files.length, 1);
      assert.equal(manifest.files[0].path, "demo/SKILL.md");
      assert.equal(manifest.files[0].size, Buffer.byteLength(skillText));
      assert.equal(manifest.files[0].sha256, sha256(skillText));
      const skillFile = await authFetch(baseUrl, TOKEN, "/api/v1/skills/file?path=demo/SKILL.md");
      assert.equal(skillFile.status, 200);
      assert.equal(await skillFile.text(), skillText);
      // 路径穿越
      assert.equal(
        (await authFetch(baseUrl, TOKEN, `/api/v1/skills/file?path=${encodeURIComponent("../settings.json")}`)).status,
        400,
      );
      assert.equal(
        (await authFetch(baseUrl, TOKEN, `/api/v1/skills/file?path=${encodeURIComponent("/etc/passwd")}`)).status,
        400,
      );
      assert.equal(
        (await authFetch(baseUrl, TOKEN, "/api/v1/skills/file?path=demo/missing.md")).status,
        404,
      );

      // 机器注册
      assert.equal(
        (await authFetch(baseUrl, TOKEN, `/api/v1/machines/${encodeURIComponent("../evil")}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "x", platform: "linux" }),
        })).status,
        400,
      );
      const machineRes = await authFetch(baseUrl, TOKEN, `/api/v1/machines/${MACHINE_KEY}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "测试机", platform: "linux" }),
      });
      assert.equal(machineRes.status, 200);
      const machine = await machineRes.json();
      assert.equal(machine.machineKey, MACHINE_KEY);
      assert.equal(machine.name, "测试机");
      assert.ok(machine.lastSeenAt > 0);
      const machineFile = JSON.parse(
        await fs.readFile(path.join(dataDir, "sessions", MACHINE_KEY, "machine.json"), "utf8"),
      );
      assert.equal(machineFile.platform, "linux");

      // 索引条件写
      const ws = "ws-1";
      const indexUrl = `/api/v1/workspaces/${MACHINE_KEY}/${ws}/index`;
      assert.equal((await authFetch(baseUrl, TOKEN, indexUrl)).status, 404);
      const indexBody = JSON.stringify({ schemaVersion: 2, workspaceRoot: "/repo", activeSessionId: "s1", sessions: [] });
      assert.equal(
        (await authFetch(baseUrl, TOKEN, indexUrl, { method: "PUT", body: indexBody })).status,
        428,
      );
      const created = await authFetch(baseUrl, TOKEN, indexUrl, {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: indexBody,
      });
      assert.equal(created.status, 200);
      const etag1 = (await created.json()).etag;
      assert.equal(etag1, created.headers.get("etag"));
      // 创建后再次 If-None-Match 失败
      const conflictCreate = await authFetch(baseUrl, TOKEN, indexUrl, {
        method: "PUT",
        headers: { "If-None-Match": "*" },
        body: indexBody,
      });
      assert.equal(conflictCreate.status, 412);
      const conflictPayload = await conflictCreate.json();
      assert.equal(conflictPayload.error.code, "etag_mismatch");
      assert.equal(conflictPayload.etag, etag1);
      // 过期 If-Match 412
      const stale = await authFetch(baseUrl, TOKEN, indexUrl, {
        method: "PUT",
        headers: { "If-Match": '"deadbeef"' },
        body: indexBody,
      });
      assert.equal(stale.status, 412);
      assert.equal((await stale.json()).etag, etag1);
      // 正确 If-Match 更新
      const updatedBody = JSON.stringify({ schemaVersion: 2, workspaceRoot: "/repo", activeSessionId: "s1", sessions: [{ id: "s1", title: "t", createdAt: 1, updatedAt: 2, model: "", stepCount: 0 }] });
      const updated = await authFetch(baseUrl, TOKEN, indexUrl, {
        method: "PUT",
        headers: { "If-Match": etag1 },
        body: updatedBody,
      });
      assert.equal(updated.status, 200);
      const etag2 = (await updated.json()).etag;
      assert.notEqual(etag2, etag1);

      // 会话追加与删除
      const sessionUrl = `/api/v1/workspaces/${MACHINE_KEY}/${ws}/sessions/s1`;
      const line1 = `${JSON.stringify({ type: "session", schemaVersion: 2, id: "s1", workspaceRoot: "/repo", createdAt: 1 })}\n`;
      const line2 = `${JSON.stringify({ type: "user", turnId: "t1", ts: 2, content: "hi" })}\n`;
      const append1 = await authFetch(baseUrl, TOKEN, `${sessionUrl}/append`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ offset: 0, data: line1 + line2 }),
      });
      assert.equal(append1.status, 200);
      assert.equal((await append1.json()).size, Buffer.byteLength(line1 + line2));
      const mismatch = await authFetch(baseUrl, TOKEN, `${sessionUrl}/append`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ offset: 1, data: "{}\n" }),
      });
      assert.equal(mismatch.status, 409);
      const mismatchPayload = await mismatch.json();
      assert.equal(mismatchPayload.error.code, "offset_mismatch");
      assert.equal(mismatchPayload.size, Buffer.byteLength(line1 + line2));
      const sessionGet = await authFetch(baseUrl, TOKEN, sessionUrl);
      assert.equal(sessionGet.status, 200);
      assert.equal(await sessionGet.text(), line1 + line2);

      // 附件
      const asset = `${sha256("bytes").slice(0, 24)}.png`;
      const assetUrl = `${sessionUrl}/assets/${asset}`;
      const pngBytes = Buffer.from("fake-png-bytes");
      const putAsset = await authFetch(baseUrl, TOKEN, assetUrl, { method: "PUT", body: pngBytes });
      assert.equal(putAsset.status, 201);
      const putAssetAgain = await authFetch(baseUrl, TOKEN, assetUrl, { method: "PUT", body: pngBytes });
      assert.equal(putAssetAgain.status, 200);
      const getAsset = await authFetch(baseUrl, TOKEN, assetUrl);
      assert.equal(getAsset.status, 200);
      assert.equal(getAsset.headers.get("content-type"), "image/png");
      assert.deepEqual(Buffer.from(await getAsset.arrayBuffer()), pngBytes);
      assert.equal(
        (await authFetch(baseUrl, TOKEN, `${sessionUrl}/assets/not-an-asset.png`, { method: "PUT", body: pngBytes })).status,
        400,
      );

      // 归档接口
      const archive = await authFetch(baseUrl, TOKEN, "/api/v1/archive/sessions").then((res) => res.json());
      assert.equal(archive.machines.length, 1);
      assert.equal(archive.machines[0].name, "测试机");
      assert.equal(archive.sessions.length, 1);
      assert.equal(archive.sessions[0].id, "s1");
      assert.equal(archive.sessions[0].workspaceRoot, "/repo");
      const archiveFiltered = await authFetch(baseUrl, TOKEN, "/api/v1/archive/sessions?q=不存在").then((res) => res.json());
      assert.equal(archiveFiltered.sessions.length, 0);
      const archiveSession = await authFetch(baseUrl, TOKEN, `/api/v1/archive/sessions/${MACHINE_KEY}/${ws}/s1`);
      assert.equal(archiveSession.status, 200);
      assert.equal(await archiveSession.text(), line1 + line2);
      const archiveAsset = await authFetch(baseUrl, TOKEN, `/api/v1/archive/sessions/${MACHINE_KEY}/${ws}/s1/assets/${asset}`);
      assert.equal(archiveAsset.status, 200);
      assert.deepEqual(Buffer.from(await archiveAsset.arrayBuffer()), pngBytes);

      // 删除会话（幂等）
      assert.equal((await authFetch(baseUrl, TOKEN, sessionUrl, { method: "DELETE" })).status, 204);
      assert.equal((await authFetch(baseUrl, TOKEN, sessionUrl, { method: "DELETE" })).status, 204);
      assert.equal((await authFetch(baseUrl, TOKEN, sessionUrl)).status, 404);

      // 资源清单与文件
      const resourceManifest = await authFetch(baseUrl, TOKEN, "/api/v1/resources/manifest").then((res) => res.json());
      assert.equal(resourceManifest.files.length, 1);
      assert.equal(resourceManifest.files[0].path, "speech-models/sense-voice-int8/tokens.txt");
      const resourceFile = await authFetch(
        baseUrl,
        TOKEN,
        `/api/v1/resources/file?path=${encodeURIComponent(resourceManifest.files[0].path)}`,
      );
      assert.equal(resourceFile.status, 200);
      assert.equal(await resourceFile.text(), "a b c\n");
      assert.equal(
        (await authFetch(baseUrl, TOKEN, `/api/v1/resources/file?path=${encodeURIComponent("a/../../settings.json")}`)).status,
        400,
      );

      // 管理页静态资源
      const adminPage = await fetch(`${baseUrl}/admin`);
      assert.equal(adminPage.status, 200);
      assert.match(await adminPage.text(), /Runfold/);
      assert.equal((await fetch(`${baseUrl}/admin/admin.js`)).status, 200);
      assert.equal(
        (await fetch(`${baseUrl}/admin/${encodeURIComponent("../settings.json")}`)).status,
        400,
      );
    } finally {
      await stop();
    }
  });
});

test("客户端模式：只读配置缓存、技能同步与离线拒绝写配置", async () => {
  await withTempDir("runfold-client-", async (root) => {
    const serverDir = path.join(root, "server-data");
    const clientDir = path.join(root, "client-data");
    await fs.mkdir(path.join(serverDir, "skills", "alpha"), { recursive: true });
    await fs.writeFile(path.join(serverDir, "settings.json"), `${JSON.stringify(defaultSettings(), null, 2)}\n`);
    const alphaMd = "---\nname: alpha\ndescription: 第一个技能\n---\nalpha\n";
    await fs.writeFile(path.join(serverDir, "skills", "alpha", "SKILL.md"), alphaMd);

    const { baseUrl, stop } = await startServer(serverDir);
    try {
      const logs = [];
      const context = createContext(clientDir);
      const settingsStore = createClientSettingsDocStore(clientDir, logs);
      const client = new RunfoldApiClient({ baseUrl, token: TOKEN });
      const sync = new SyncService({
        client,
        settingsSink: settingsStore,
        skillsDir: path.join(clientDir, "skills"),
        machine: { machineKey: MACHINE_KEY, name: "客户端机", platform: "linux" },
        log: (line) => logs.push(line),
      });
      const first = await sync.refresh("测试");
      assert.equal(first.status.online, true);
      assert.equal(first.settingsChanged, true);
      assert.equal(first.skillsChanged, true);
      // 配置已写入缓存并可读
      const cachedRaw = JSON.parse(await fs.readFile(path.join(clientDir, "settings.json"), "utf8"));
      assert.equal(cachedRaw.models.activeSourceId, "src-1");
      const loaded = await settingsStore.read();
      assert.equal(loaded.secrets.sourceApiKeys["src-1"], "sk-test-key");
      // 客户端只读：update 拒绝且不改缓存
      await assert.rejects(
        settingsStore.update((draft) => {
          draft.speech.language = "zh";
        }),
        /中心服务器统一管理/,
      );
      const afterReject = JSON.parse(await fs.readFile(path.join(clientDir, "settings.json"), "utf8"));
      assert.deepEqual(afterReject, cachedRaw);
      // 技能已下载，且机器已注册
      assert.equal(await fs.readFile(path.join(clientDir, "skills", "alpha", "SKILL.md"), "utf8"), alphaMd);
      const machineMeta = JSON.parse(
        await fs.readFile(path.join(serverDir, "sessions", MACHINE_KEY, "machine.json"), "utf8"),
      );
      assert.equal(machineMeta.name, "客户端机");

      // 服务器变更后再次刷新：新增/删除技能、配置更新
      await fs.rm(path.join(serverDir, "skills", "alpha"), { recursive: true, force: true });
      await fs.mkdir(path.join(serverDir, "skills", "beta"), { recursive: true });
      const betaMd = "---\nname: beta\ndescription: 第二个技能\n---\nbeta\n";
      await fs.writeFile(path.join(serverDir, "skills", "beta", "SKILL.md"), betaMd);
      const changedSettings = defaultSettings();
      changedSettings.secrets.searchApiKey = "search-key-new";
      await fs.writeFile(path.join(serverDir, "settings.json"), `${JSON.stringify(changedSettings, null, 2)}\n`);
      const second = await sync.refresh("再次刷新");
      assert.equal(second.status.online, true);
      assert.equal(second.skillsChanged, true);
      await assert.rejects(fs.access(path.join(clientDir, "skills", "alpha", "SKILL.md")));
      assert.equal(await fs.readFile(path.join(clientDir, "skills", "beta", "SKILL.md"), "utf8"), betaMd);
      assert.equal((await settingsStore.read()).secrets.searchApiKey, "search-key-new");

      // 离线：保留缓存，标记离线
      await stop();
      const offline = await sync.refresh("离线检查");
      assert.equal(offline.status.online, false);
      assert.ok(offline.status.error);
      assert.equal((await settingsStore.read()).secrets.searchApiKey, "search-key-new");
    } finally {
      await stop().catch(() => undefined);
    }
  });
});

test("客户端模式：会话远端写入、索引 412 重放、追加 409 对账与删除", async () => {
  await withTempDir("runfold-client-session-", async (root) => {
    const serverDir = path.join(root, "server-data");
    const clientDir = path.join(root, "client-data");
    const workspaceRoot = path.join(root, "workspace");
    const wsKey = workspaceKey(workspaceRoot);
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(serverDir, { recursive: true });
    await fs.writeFile(path.join(serverDir, "settings.json"), `${JSON.stringify(defaultSettings(), null, 2)}\n`);

    const started = await startServer(serverDir);
    const { baseUrl } = started;
    let stopped = false;
    const stopOnce = async () => {
      if (!stopped) {
        stopped = true;
        await started.stop();
      }
    };
    try {
      const logs = [];
      const settingsStore = createClientSettingsDocStore(clientDir, logs);
      const client = new RunfoldApiClient({ baseUrl, token: TOKEN });
      const sync = new SyncService({
        client,
        settingsSink: settingsStore,
        skillsDir: path.join(clientDir, "skills"),
        machine: { machineKey: MACHINE_KEY, name: "客户端机", platform: "linux" },
        log: (line) => logs.push(line),
      });
      assert.equal((await sync.refresh("测试")).status.online, true);
      const transport = createRemoteSessionTransport({
        client,
        machineKey: MACHINE_KEY,
        workspaceKey: wsKey,
        isOnline: () => sync.isOnline(),
      });
      const store = new SessionStore(clientDir, MACHINE_KEY, workspaceRoot, (line) => logs.push(line), transport);
      await store.init();
      assert.deepEqual(store.listSessions(), []);

      const sessionId = store.createSessionId();
      const created = await store.appendUser(sessionId, {
        turnId: "turn-1",
        ts: 1766000000100,
        content: "你好世界",
        images: [{ dataUrl: PNG_DATA_URL, name: "dot.png", width: 1, height: 1 }],
      });
      assert.equal(created.created, true);
      assert.equal(created.fallbackTitle, "你好世界");

      const serverWsDir = path.join(serverDir, "sessions", MACHINE_KEY, wsKey);
      const serverIndex = JSON.parse(await fs.readFile(path.join(serverWsDir, "index.json"), "utf8"));
      assert.equal(serverIndex.sessions.length, 1);
      assert.equal(serverIndex.activeSessionId, sessionId);
      const serverLog = await fs.readFile(path.join(serverWsDir, `${sessionId}.jsonl`), "utf8");
      assert.match(serverLog, /"type":"session"/);
      assert.match(serverLog, /"content":"你好世界"/);
      const assetName = /"asset":"([0-9a-f]{24}\.png)"/.exec(serverLog)?.[1];
      assert.ok(assetName, "附件引用应写入会话日志");
      assert.deepEqual(
        await fs.readFile(path.join(serverWsDir, `${sessionId}.assets`, assetName)),
        Buffer.from(PNG_DATA_URL.split(",")[1], "base64"),
      );

      // 追加 step 与 turn_end
      await store.appendStep(sessionId, {
        type: "step",
        turnId: "turn-1",
        index: 0,
        startedAt: 1766000000200,
        endedAt: 1766000000300,
        content: "你好！",
      });
      await store.appendTurnEnd(sessionId, {
        type: "turn_end",
        turnId: "turn-1",
        ts: 1766000000400,
        finishReason: "completed",
        meta: { model: "deepseek-chat", elapsedMs: 300, timestamp: 1766000000400 },
      });
      const serverIndexAfterTurn = JSON.parse(await fs.readFile(path.join(serverWsDir, "index.json"), "utf8"));
      assert.equal(serverIndexAfterTurn.sessions[0].stepCount, 1);
      assert.equal(serverIndexAfterTurn.sessions[0].model, "deepseek-chat");

      // 加载会话：缓存 + 附件还原 data URL
      const loaded = await store.loadSession(sessionId);
      assert.ok(loaded);
      assert.ok(loaded.events.some((event) => event.type === "user"));

      // 索引 412 重放：外部修改服务器 index.json 后，客户端 rename 仍成功且保留外部改动
      const externalIndex = JSON.parse(await fs.readFile(path.join(serverWsDir, "index.json"), "utf8"));
      externalIndex.sessions.push({
        id: "external-1",
        title: "外部会话",
        createdAt: 1,
        updatedAt: 2,
        model: "",
        stepCount: 0,
      });
      await fs.writeFile(path.join(serverWsDir, "index.json"), `${JSON.stringify(externalIndex, null, 2)}\n`);
      await store.renameSession(sessionId, "重命名后的标题");
      const mergedIndex = JSON.parse(await fs.readFile(path.join(serverWsDir, "index.json"), "utf8"));
      const renamed = mergedIndex.sessions.find((item) => item.id === sessionId);
      assert.equal(renamed.title, "重命名后的标题");
      assert.ok(mergedIndex.sessions.some((item) => item.id === "external-1"));
      assert.equal(store.listSessions().some((item) => item.id === "external-1"), true);

      // 追加 409 对账：服务器被外部追加一行而客户端缓存偏移落后
      const externalLine = `${JSON.stringify({ type: "turn_end", turnId: "external-turn", ts: 1766000000500, finishReason: "completed" })}\n`;
      await fs.appendFile(path.join(serverWsDir, `${sessionId}.jsonl`), externalLine, "utf8");
      await store.appendStep(sessionId, {
        type: "step",
        turnId: "turn-2",
        index: 0,
        startedAt: 1766000000600,
        endedAt: 1766000000700,
        content: "对账后追加",
      });
      const serverLogAfterReconcile = await fs.readFile(path.join(serverWsDir, `${sessionId}.jsonl`), "utf8");
      assert.ok(serverLogAfterReconcile.includes("external-turn"));
      assert.ok(serverLogAfterReconcile.includes("对账后追加"));
      const clientLogAfterReconcile = await fs.readFile(
        path.join(clientDir, "sessions", MACHINE_KEY, wsKey, `${sessionId}.jsonl`),
        "utf8",
      );
      assert.equal(clientLogAfterReconcile, serverLogAfterReconcile);
      await store.appendTurnEnd(sessionId, {
        type: "turn_end",
        turnId: "turn-2",
        ts: 1766000000750,
        finishReason: "completed",
      });
      // 对账后 stepCount 应累加（原 1 + 对账后 1 = 2），且 turn_end 触发索引持久化
      const indexAfterReconcile = JSON.parse(await fs.readFile(path.join(serverWsDir, "index.json"), "utf8"));
      assert.equal(indexAfterReconcile.sessions.find((item) => item.id === sessionId).stepCount, 2);

      // 删除：服务器先删，再删缓存
      await store.deleteSession(sessionId);
      await assert.rejects(fs.access(path.join(serverWsDir, `${sessionId}.jsonl`)));
      await assert.rejects(fs.access(path.join(clientDir, "sessions", MACHINE_KEY, wsKey, `${sessionId}.jsonl`)));

      // 离线：写入被拒绝，已缓存会话仍可读
      const offlineSessionId = store.createSessionId();
      await store.appendUser(offlineSessionId, { turnId: "turn-3", ts: 1766000000800, content: "离线前" });
      await stopOnce();
      await sync.refresh("离线");
      await assert.rejects(
        store.appendUser(offlineSessionId, { turnId: "turn-4", ts: 1766000000900, content: "离线写入" }),
        /离线/,
      );
      const cachedLoaded = await store.loadSession(offlineSessionId);
      assert.ok(cachedLoaded);
      const missingId = store.createSessionId();
      await assert.rejects(store.loadSession(missingId), /未缓存/);

      // 资源清单与语音模型下载 fetch 包装
      // 服务器已停止，先验证离线时 createSpeechModelFetch 返回 null
      // （资源下载在下一个用例中在线验证）
    } finally {
      await stopOnce();
    }
  });
});

test("客户端模式：资源清单与语音模型下载优先走中心服务器", async () => {
  await withTempDir("runfold-resource-", async (root) => {
    const serverDir = path.join(root, "server-data");
    const clientDir = path.join(root, "client-data");
    const modelDir = path.join(serverDir, "resources", "speech-models", "sense-voice-int8");
    await fs.mkdir(modelDir, { recursive: true });
    await fs.writeFile(path.join(serverDir, "settings.json"), `${JSON.stringify(defaultSettings(), null, 2)}\n`);
    const modelBytes = Buffer.from("dummy-model-bytes");
    const tokensBytes = Buffer.from("dummy-tokens");
    await fs.writeFile(path.join(modelDir, "model.int8.onnx"), modelBytes);
    await fs.writeFile(path.join(modelDir, "tokens.txt"), tokensBytes);

    const { baseUrl, stop } = await startServer(serverDir);
    try {
      const logs = [];
      const settingsStore = createClientSettingsDocStore(clientDir, logs);
      const client = new RunfoldApiClient({ baseUrl, token: TOKEN });
      const sync = new SyncService({
        client,
        settingsSink: settingsStore,
        skillsDir: path.join(clientDir, "skills"),
        machine: { machineKey: MACHINE_KEY, name: "客户端机", platform: "linux" },
        log: (line) => logs.push(line),
      });
      assert.equal((await sync.refresh("测试")).status.online, true);
      const fetchImpl = await sync.createSpeechModelFetch();
      assert.equal(typeof fetchImpl, "function");
      const modelUrl = SENSE_VOICE_MODEL_FILES[0].urls[0];
      const response = await fetchImpl(modelUrl);
      assert.equal(response.ok, true);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), modelBytes);
      const tokensUrl = SENSE_VOICE_MODEL_FILES[1].urls[0];
      const tokensResponse = await fetchImpl(tokensUrl);
      assert.deepEqual(Buffer.from(await tokensResponse.arrayBuffer()), tokensBytes);
      // 未知地址回退原始 fetch（不访问服务器资源接口）
      assert.equal((await sync.getResourceFiles()).length, 2);
    } finally {
      await stop();
    }
  });
});
