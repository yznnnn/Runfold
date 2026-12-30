import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleCapabilities, CapabilityToolkit } from "../src/tools/registry.ts";
import { createCoreCapability } from "../src/tools/core/index.ts";
import { buildRunCommandHint, formatSearchResult } from "../src/tools/core/tools.ts";
import { createWebCapability, createWebTools } from "../src/tools/web/index.ts";
import { createBrowserCapability } from "../src/tools/browser/index.ts";
import { createSkillsCapability } from "../src/tools/skills/index.ts";
import { createMcpCapability } from "../src/tools/mcp/index.ts";
import { buildToolInventory } from "../src/tools/inventory.ts";

function createHost() {
  const calls = { writeFile: [], runCommand: [] };
  return {
    calls,
    host: {
      workspaceRoot: "/workspace",
      async readFile() {
        return { content: "", totalLines: 0, truncated: false };
      },
      async writeFile(path, content) {
        calls.writeFile.push({ path, content });
        return { path, bytes: content.length, created: true };
      },
      async editFile(path) {
        return { path, replaced: 1 };
      },
      async runCommand(command) {
        calls.runCommand.push(command);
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
    },
  };
}

function createContext(overrides = {}) {
  const base = {
    config: {
      provider: "mock",
      baseUrl: "https://api.example.test/v1",
      model: "test-model",
      searchProvider: "deepseek",
    },
    searchApiKey: "sk-search",
    browserEnabled: false,
    browserManager: {},
    ensureBrowserPanel: async () => {},
    skillManager: { getCapability: () => null },
    mcpManager: { hasTool: () => false, getCapability: () => null },
    log: () => {},
  };
  return {
    ...base,
    ...overrides,
    config: { ...base.config, ...(overrides.config ?? {}) },
  };
}

test("core 能力提供内置工具与提示词片段", () => {
  const capability = createCoreCapability();
  assert.equal(capability.id, "core");
  assert.deepEqual(
    capability.tools.map((tool) => tool.spec.name),
    ["read_file", "write_file", "edit_file", "run_command", "search_files", "ask_user"],
  );
  assert.ok(capability.prompt.toolLines.some((line) => line.startsWith("- read_file：")));
  assert.ok(capability.prompt.toolLines.some((line) => line.startsWith("- ask_user：")));
  assert.ok(capability.prompt.rules.some((rule) => rule.includes("先理解任务")));
});

test("工具审批描述由工具定义自带（write_file 截断预览与 run_command 摘要）", () => {
  const core = createCoreCapability();
  const write = core.tools.find((tool) => tool.spec.name === "write_file");
  const run = core.tools.find((tool) => tool.spec.name === "run_command");

  const longContent = "x".repeat(1300);
  const writeDesc = write.describeApproval({ path: "a.txt", content: longContent });
  assert.equal(writeDesc.summary, "写入文件：a.txt（1300 字符）");
  assert.ok(writeDesc.preview.endsWith("…(内容已截断)"));

  const runDesc = run.describeApproval({ command: "echo ok" });
  assert.deepEqual(runDesc, { summary: "执行命令：echo ok" });
});

test("write_file 工具通过宿主写入文件", async () => {
  const core = createCoreCapability();
  const write = core.tools.find((tool) => tool.spec.name === "write_file");
  const { host, calls } = createHost();
  const result = await write.execute(
    { path: "a.txt", content: "hello" },
    { env: host, interaction: host, permissionGate: host, callId: "c1" },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(calls.writeFile, [{ path: "a.txt", content: "hello" }]);
});

test("web 能力按搜索配置与 MCP 搜索条件装配或跳过", () => {
  const full = createWebCapability(createContext());
  assert.equal(full.id, "web");
  assert.deepEqual(
    full.tools.map((tool) => tool.spec.name),
    ["web_search", "web_fetch"],
  );
  assert.ok(full.prompt.toolLines.some((line) => line.startsWith("- web_search：")));
  assert.ok(full.prompt.toolLines.some((line) => line.startsWith("- web_fetch：")));
  assert.ok(full.prompt.rules.some((rule) => rule.includes("来源 URL")));

  const mcpSearch = createWebCapability(
    createContext({ mcpManager: { hasTool: () => true, getCapability: () => null } }),
  );
  assert.deepEqual(
    mcpSearch.tools.map((tool) => tool.spec.name),
    ["web_fetch"],
  );
  assert.ok(!mcpSearch.prompt.toolLines.some((line) => line.includes("web_search")));

  const disabled = createWebCapability(createContext({ config: { searchProvider: "off" } }));
  assert.equal(disabled, null);
});

test("搜索凭据与模型凭据隔离：未配置搜索 Key 时不复用模型 Key", () => {
  const noSearchKey = createWebCapability(
    createContext({ searchApiKey: undefined, apiKey: "sk-model" }),
  );
  assert.equal(noSearchKey, null);

  const mcpOnlyNoKey = createWebCapability(
    createContext({
      searchApiKey: "  ",
      apiKey: "sk-model",
      mcpManager: { hasTool: () => true, getCapability: () => null },
    }),
  );
  assert.equal(mcpOnlyNoKey, null);
});

test("web 工具使用注入的搜索服务并校验 URL 白名单", async () => {
  const providerCalls = { search: [], fetch: [], log: [] };
  const provider = {
    id: "stub",
    async search(query, options) {
      providerCalls.search.push({ query, options });
      return [
        {
          title: "示例",
          url: "https://example.com/known",
          snippet: "摘要",
          summary: "摘要",
        },
      ];
    },
    async fetch(url) {
      providerCalls.fetch.push(url);
      return { url, title: "T", content: "正文", truncated: false };
    },
  };
  const tools = createWebTools({
    provider,
    log: (line) => providerCalls.log.push(line),
  });
  const webSearch = tools.find((tool) => tool.spec.name === "web_search");
  const webFetch = tools.find((tool) => tool.spec.name === "web_fetch");
  const { host } = createHost();
  const knownUrls = ["https://example.com/known"];

  const searchResult = await webSearch.execute(
    { query: "示例", count: 3 },
    { env: host, interaction: host, permissionGate: host, knownUrls, callId: "c1" },
  );
  assert.equal(searchResult.ok, true);
  assert.equal(providerCalls.search.length, 1);
  assert.equal(JSON.parse(searchResult.content).results[0].url, "https://example.com/known");
  assert.ok(providerCalls.log[0].includes("[web_search] provider=stub"));

  const fetchResult = await webFetch.execute(
    { url: "https://example.com/known#section" },
    { env: host, interaction: host, permissionGate: host, knownUrls, callId: "c2" },
  );
  assert.equal(fetchResult.ok, true);
  assert.deepEqual(providerCalls.fetch, ["https://example.com/known"]);
  assert.ok(providerCalls.log[1].includes("[web_fetch] provider=stub"));

  await assert.rejects(
    () =>
      webFetch.execute(
        { url: "https://evil.example/unknown" },
        { env: host, interaction: host, permissionGate: host, knownUrls, callId: "c3" },
      ),
    /只能抓取用户消息或搜索结果中出现过的 URL/,
  );

  assert.deepEqual(webFetch.describeApproval({ url: "https://example.com/known" }), {
    summary: "读取网页：https://example.com/known",
  });
});

test("未配置搜索服务时 web 工具给出明确错误", async () => {
  const tools = createWebTools({});
  const webSearch = tools.find((tool) => tool.spec.name === "web_search");
  const { host } = createHost();
  await assert.rejects(
    () =>
      webSearch.execute(
        { query: "hi" },
        { env: host, interaction: host, permissionGate: host, knownUrls: [], callId: "c" },
      ),
    /未配置搜索 API Key/,
  );
});

test("browser / skills / mcp 能力组按启用条件返回能力或跳过", () => {
  assert.equal(createBrowserCapability(createContext()), null);
  const browser = createBrowserCapability(createContext({ browserEnabled: true }));
  assert.equal(browser.id, "browser");
  assert.deepEqual(browser.tools, []);
  assert.ok(browser.prompt.toolLines.some((line) => line.startsWith("- browser_*：")));
  assert.ok(browser.prompt.rules.some((rule) => rule.includes("浏览器使用规则")));

  assert.equal(createSkillsCapability(createContext()), null);
  const skillCapability = {
    id: "skills",
    tools: [],
    prompt: { toolLines: ["- load_skill：加载"] },
  };
  assert.equal(
    createSkillsCapability(
      createContext({ skillManager: { getCapability: () => skillCapability } }),
    ),
    skillCapability,
  );

  assert.equal(createMcpCapability(createContext()), null);
  const mcpCapability = { id: "mcp", tools: [], prompt: { toolLines: ["- MCP 工具"] } };
  assert.equal(
    createMcpCapability(
      createContext({
        mcpManager: { hasTool: () => false, getCapability: () => mcpCapability },
      }),
    ),
    mcpCapability,
  );
});

test("assembleCapabilities 按 core、web、browser、office、skills、mcp 顺序过滤并装配", () => {
  const skillCapability = { id: "skills", tools: [{ spec: { name: "load_skill" } }] };
  const mcpCapability = { id: "mcp", tools: [{ spec: { name: "mcp__x__y" } }] };
  const capabilities = assembleCapabilities(
    createContext({
      browserEnabled: true,
      skillManager: { getCapability: () => skillCapability },
      mcpManager: { hasTool: () => false, getCapability: () => mcpCapability },
    }),
  );
  assert.deepEqual(
    capabilities.map((capability) => capability.id),
    ["core", "web", "browser", "office", "skills", "mcp"],
  );

  const minimal = assembleCapabilities(createContext({ config: { searchProvider: "off" } }));
  assert.deepEqual(
    minimal.map((capability) => capability.id),
    ["core", "office"],
  );
});

test("buildToolInventory 汇总全部工具并标注未启用原因", () => {
  const loadSkillCapability = {
    id: "skills",
    tools: [
      {
        spec: {
          name: "load_skill",
          description: "加载技能",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
  };
  const mcpCapability = {
    id: "mcp",
    tools: [
      {
        spec: {
          name: "mcp__websearch__search",
          description: "搜索",
          parameters: { type: "object", properties: {} },
        },
        permission: { risk: "ask", kind: "mcp" },
      },
    ],
  };
  const enabled = buildToolInventory({
    config: { ...createContext().config, searchProvider: "deepseek" },
    searchApiKey: "sk-search",
    browserEnabled: true,
    browserAvailable: true,
    mcpManager: { hasTool: () => false, getCapability: () => mcpCapability },
    skillManager: { getCapability: () => loadSkillCapability },
  });
  const count = (group, isEnabled) =>
    enabled.filter((tool) => tool.group === group && tool.enabled === isEnabled).length;
  assert.equal(count("core", true), 6);
  assert.equal(count("web", true), 2);
  assert.equal(count("browser", true), 14);
  assert.equal(count("skills", true), 1);
  assert.equal(count("mcp", true), 1);
  assert.equal(enabled.find((tool) => tool.name === "write_file").risk, "ask");
  assert.equal(enabled.find((tool) => tool.name === "mcp__websearch__search").risk, "ask");
  assert.equal(enabled.find((tool) => tool.name === "read_file").risk, "read");
  assert.equal(enabled.find((tool) => tool.name === "browser_snapshot").risk, "read");
  assert.equal(enabled.find((tool) => tool.name === "browser_click").risk, "ask");
  assert.equal(enabled.find((tool) => tool.name === "office_proposals").risk, "ask");

  const disabled = buildToolInventory({
    config: { ...createContext().config, searchProvider: "off" },
    searchApiKey: "sk-search",
    browserEnabled: false,
    browserAvailable: false,
    mcpManager: { hasTool: () => true, getCapability: () => null },
    skillManager: { getCapability: () => null },
  });
  const webFetch = disabled.find((tool) => tool.name === "web_fetch");
  const webSearch = disabled.find((tool) => tool.name === "web_search");
  assert.equal(webFetch.enabled, false);
  assert.equal(webFetch.statusText, "联网搜索已关闭");
  assert.equal(webSearch.enabled, false);
  assert.ok(webSearch.statusText.includes("MCP websearch"));
  const browserTool = disabled.find((tool) => tool.group === "browser");
  assert.equal(browserTool.enabled, false);
  assert.ok(browserTool.statusText.includes("开启浏览器控制"));
  assert.equal(disabled.filter((tool) => tool.group === "browser").length, 14);
  const loadSkill = disabled.find((tool) => tool.name === "load_skill");
  assert.equal(loadSkill.enabled, false);
  assert.ok(loadSkill.statusText.includes("没有已启用的可用技能"));
  assert.equal(disabled.some((tool) => tool.group === "mcp"), false);

  // 未配置独立搜索 Key 时，搜索与抓取均禁用并说明原因
  const noSearchKey = buildToolInventory({
    config: { ...createContext().config, searchProvider: "deepseek" },
    browserEnabled: false,
    browserAvailable: false,
    mcpManager: { hasTool: () => false, getCapability: () => null },
    skillManager: { getCapability: () => null },
  });
  for (const name of ["web_search", "web_fetch"]) {
    const tool = noSearchKey.find((item) => item.name === name);
    assert.equal(tool.enabled, false);
    assert.equal(tool.statusText, "未配置联网搜索 API Key");
  }

  // 有搜索 Key 且 MCP 提供搜索时，仅 web_fetch 启用，web_search 说明由 MCP 提供
  const mcpReplaced = buildToolInventory({
    config: { ...createContext().config, searchProvider: "deepseek" },
    searchApiKey: "sk-search",
    browserEnabled: false,
    browserAvailable: false,
    mcpManager: { hasTool: () => true, getCapability: () => null },
    skillManager: { getCapability: () => null },
  });
  assert.equal(mcpReplaced.find((item) => item.name === "web_fetch").enabled, true);
  const replacedSearch = mcpReplaced.find((item) => item.name === "web_search");
  assert.equal(replacedSearch.enabled, false);
  assert.ok(replacedSearch.statusText.includes("MCP websearch"));
});

test("工具清单与运行时能力装配共用同一份解析结果", () => {
  const scenarios = [
    { name: "搜索关闭", overrides: { config: { searchProvider: "off" } } },
    { name: "未配置搜索 Key", overrides: { searchApiKey: undefined } },
    {
      name: "搜索 Key 且 MCP 替代搜索",
      overrides: { mcpManager: { hasTool: () => true, getCapability: () => null } },
    },
    { name: "搜索 Key 且无 MCP 搜索", overrides: {} },
  ];
  for (const scenario of scenarios) {
    const context = createContext(scenario.overrides);
    const assembled = assembleCapabilities(context);
    const inventory = buildToolInventory(context);
    const enabledNames = new Set(
      inventory.filter((tool) => tool.enabled).map((tool) => tool.name),
    );
    for (const capability of assembled) {
      for (const tool of capability.tools) {
        assert.ok(
          enabledNames.has(tool.spec.name),
          `${scenario.name}：已装配工具 ${tool.spec.name} 应在清单中启用`,
        );
      }
    }
    const assembledWeb = assembled.find((capability) => capability.id === "web");
    const inventoryWebEnabled = inventory
      .filter((tool) => tool.group === "web" && tool.enabled)
      .map((tool) => tool.name)
      .sort();
    const assembledWebNames = (assembledWeb?.tools ?? []).map((tool) => tool.spec.name).sort();
    assert.deepEqual(
      inventoryWebEnabled,
      assembledWebNames,
      `${scenario.name}：web 工具清单应与运行时装配一致`,
    );
  }
});

test("CapabilityToolkit 聚合能力工具并支持动态更新", () => {
  const core = createCoreCapability();
  const web = createWebCapability(createContext());
  const toolkit = new CapabilityToolkit([core, web]);
  assert.equal(toolkit.get("write_file").spec.name, "write_file");
  assert.equal(toolkit.get("web_fetch").spec.name, "web_fetch");
  assert.equal(toolkit.list().length, core.tools.length + web.tools.length);

  toolkit.setCapabilities([web]);
  assert.equal(toolkit.get("write_file"), undefined);
  assert.deepEqual(
    toolkit.list().map((tool) => tool.spec.name),
    ["web_search", "web_fetch"],
  );
});

test("search_files 非法正则给出 glob 引导，超长结果按字符预算截断", async () => {
  const core = createCoreCapability();
  const search = core.tools.find((tool) => tool.spec.name === "search_files");
  const { host } = createHost();
  await assert.rejects(
    () =>
      search.execute(
        { pattern: "*.ts" },
        { env: host, interaction: host, permissionGate: host, callId: "s1" },
      ),
    /glob 参数.*glob: "\*\.ts"/s,
  );

  const longPaths = Array.from({ length: 600 }, (_, i) => `packages/very/long/path/segment-${i}/file-with-long-name.ts`);
  const text = formatSearchResult({ files: longPaths, matches: [], truncated: false }, false);
  assert.ok(text.length <= 20_300, `搜索结果文本过长：${text.length}`);
  assert.ok(text.includes("结果文本过长已截断"));
});

test("write_file 覆盖已有文件时附带优先 edit_file 提示，新建时不附带", async () => {
  const core = createCoreCapability();
  const write = core.tools.find((tool) => tool.spec.name === "write_file");
  const host = {
    ...createHost().host,
    async writeFile(path, content) {
      return { path, bytes: content.length, created: path.includes("new") };
    },
  };
  const ctx = { env: host, interaction: host, permissionGate: host, callId: "w1" };
  const overwrite = await write.execute({ path: "old.ts", content: "abc" }, ctx);
  const create = await write.execute({ path: "new.ts", content: "abc" }, ctx);
  assert.equal(JSON.parse(overwrite.content).created, false);
  assert.ok(JSON.parse(overwrite.content).note.includes("edit_file"));
  assert.equal(JSON.parse(create.content).note, undefined);
});

test("run_command 对 findstr 管道与 cmd 分号失败给出保守提示且不篡改退出码", async () => {
  assert.equal(
    buildRunCommandHint({ exitCode: 1, stdout: "", command: 'pnpm test | findstr /c:"fail"', platform: "win32" })?.includes("findstr 在无匹配内容时会返回退出码 1"),
    true,
  );
  assert.equal(
    buildRunCommandHint({ exitCode: 129, stdout: "", command: "git status --short; git diff", platform: "win32" })?.includes("cmd 不支持用 ;"),
    true,
  );
  // 引号内的分号不触发提示
  assert.equal(
    buildRunCommandHint({ exitCode: 1, stdout: "", command: 'node -e "console.log(1;2)"', platform: "win32" }),
    undefined,
  );

  const core = createCoreCapability();
  const run = core.tools.find((tool) => tool.spec.name === "run_command");
  const host = {
    ...createHost().host,
    async runCommand() {
      return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
    },
  };
  const result = await run.execute(
    { command: 'pnpm test 2>&1 | findstr /c:"fail"' },
    { env: host, interaction: host, permissionGate: host, callId: "r1" },
  );
  assert.equal(result.ok, false);
  const body = JSON.parse(result.content);
  assert.equal(body.exitCode, 1);
  assert.ok(body.hint.includes("findstr"));
});

test("read_file / edit_file 工具透传行范围、预览等定位元数据", async () => {
  const core = createCoreCapability();
  const read = core.tools.find((tool) => tool.spec.name === "read_file");
  const edit = core.tools.find((tool) => tool.spec.name === "edit_file");
  const host = {
    ...createHost().host,
    async readFile() {
      return { content: "b", totalLines: 3, truncated: false, startLine: 2, endLine: 2, hasMore: true, nextStartLine: 3, lineEnding: "crlf" };
    },
    async editFile(path) {
      return { path, replaced: 1, startLine: 4, endLine: 5, lineEnding: "crlf", preview: "4| new" };
    },
  };
  const ctx = { env: host, interaction: host, permissionGate: host, callId: "c" };
  const readBody = JSON.parse((await read.execute({ path: "a.ts", startLine: 2, endLine: 2 }, ctx)).content);
  assert.equal(readBody.startLine, 2);
  assert.equal(readBody.nextStartLine, 3);
  assert.equal(readBody.truncated, false);
  const editBody = JSON.parse((await edit.execute({ path: "a.ts", oldText: "b", newText: "c" }, ctx)).content);
  assert.equal(editBody.startLine, 4);
  assert.equal(editBody.endLine, 5);
  assert.ok(editBody.preview.includes("new"));
});
