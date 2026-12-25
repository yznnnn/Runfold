import type { ToolContext, ToolDefinition, ToolSpec } from "@native-agent/agent-core/types";
import type { BrowserManager } from "../../browser/manager";
import { validateBrowserUrl } from "../../browser/security.ts";
import type { BrowserSession, BrowserTabInfo } from "../../browser/session";
import type { TakenSnapshot } from "../../browser/snapshot";

export interface BrowserToolsOptions {
  manager: BrowserManager;
  sessionId: string;
  ensurePanel: () => Promise<void>;
  log?: (line: string) => void;
}

function stringProp(description: string) {
  return { type: "string", description };
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`参数 ${key} 必须是非空字符串`);
  }
  return value.trim();
}

function validateRefFormat(ref: string): string {
  if (!/^e\d+$/.test(ref)) {
    throw new Error(`ref 格式无效：${ref}。请使用 browser_snapshot 返回的 eN 形式。`);
  }
  return ref;
}

function formatSnapshot(snapshot: TakenSnapshot): string {
  return [
    `页面：${snapshot.url || "(空白页)"}`,
    `标题：${snapshot.title || "(无标题)"}`,
    `可交互元素：${snapshot.refs.length} 个`,
    "页面结构：",
    snapshot.text,
  ].join("\n");
}

function actionDoneMessage(action: string, url: string): string {
  return `${action}。当前页面：${url || "(空白页)"}。页面结构可能已变化，继续操作元素前请重新调用 browser_snapshot 获取最新 ref。`;
}

function dialogNotice(session: BrowserSession): string {
  const info = session.getPendingDialogInfo();
  if (!info) {
    return "";
  }
  return `\n注意：页面弹出了 ${info.type} 对话框：「${truncate(
    info.message,
    160,
  )}」。请先调用 browser_handle_dialog 处理（action=accept 或 dismiss），处理前不要继续其他页面操作。`;
}

function formatTabs(tabs: BrowserTabInfo[]): string {
  const activeIndex = tabs.find((tab) => tab.active)?.index ?? 0;
  const lines = tabs.map((tab) => {
    const label = `${tab.title || "(无标题)"} - ${tab.url || "about:blank"}`;
    return `${tab.index}. ${label}${tab.active ? " [当前]" : ""}`;
  });
  return `标签页（共 ${tabs.length} 个，当前第 ${activeIndex} 个）：\n${lines.join("\n")}`;
}

const navigateSpec: ToolSpec = {
  name: "browser_navigate",
  description:
    "在无头浏览器中打开 http/https 网页，返回页面标题、URL 与带 [ref=eN] 的页面结构快照。用户在编辑器“浏览器”标签页中可以看到操作过程。需要 JavaScript 渲染、点击交互、填写表单或截图验证时使用。",
  parameters: {
    type: "object",
    properties: {
      url: stringProp("要打开的 http/https 网页地址"),
    },
    required: ["url"],
    additionalProperties: false,
  },
};

const snapshotSpec: ToolSpec = {
  name: "browser_snapshot",
  description:
    "读取当前浏览器页面的 URL、标题与带 [ref=eN] 的无障碍风格结构快照。每次快照都会重建 ref；导航或页面变化后旧 ref 会失效，需要重新调用。",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

const clickSpec: ToolSpec = {
  name: "browser_click",
  description:
    "点击当前页面中 ref 对应的元素。ref 必须来自最近一次 browser_snapshot 或 browser_navigate 的结果。",
  parameters: {
    type: "object",
    properties: {
      ref: stringProp("目标元素的 ref，如 e5"),
    },
    required: ["ref"],
    additionalProperties: false,
  },
};

const typeSpec: ToolSpec = {
  name: "browser_type",
  description:
    "在 ref 对应的输入框 / 文本域中填入文本（会覆盖原有内容）；submit=true 时输入后按回车提交。",
  parameters: {
    type: "object",
    properties: {
      ref: stringProp("输入元素的 ref，如 e3"),
      text: stringProp("要输入的文本"),
      submit: { type: "boolean", description: "输入后是否按回车提交，默认 false" },
    },
    required: ["ref", "text"],
    additionalProperties: false,
  },
};

const selectOptionSpec: ToolSpec = {
  name: "browser_select_option",
  description: "在 ref 对应的下拉选择框中选择一个或多个选项（按选项值或可见文本匹配）。",
  parameters: {
    type: "object",
    properties: {
      ref: stringProp("下拉框元素的 ref"),
      values: {
        type: "array",
        items: { type: "string" },
        description: "要选择的选项值或可见文本列表",
      },
    },
    required: ["ref", "values"],
    additionalProperties: false,
  },
};

const pressKeySpec: ToolSpec = {
  name: "browser_press_key",
  description: "向当前页面发送键盘按键，例如 Enter、Escape、Tab、ArrowDown、Control+A。",
  parameters: {
    type: "object",
    properties: {
      key: stringProp("按键名称，如 Enter 或 Escape"),
    },
    required: ["key"],
    additionalProperties: false,
  },
};

const waitForSpec: ToolSpec = {
  name: "browser_wait_for",
  description: "等待页面出现指定文本或指定 ref 的元素可见；text 与 ref 至少提供一个。",
  parameters: {
    type: "object",
    properties: {
      text: stringProp("等待出现的文本（可选）"),
      ref: stringProp("等待可见的元素 ref（可选）"),
      timeoutMs: { type: "number", description: "超时毫秒数，默认 5000，最大 30000" },
    },
    additionalProperties: false,
  },
};

const screenshotSpec: ToolSpec = {
  name: "browser_take_screenshot",
  description:
    "截取当前页面截图并作为图片返回，用于视觉确认布局或操作结果；fullPage=true 时截取整页。",
  parameters: {
    type: "object",
    properties: {
      fullPage: { type: "boolean", description: "是否截取整页，默认 false" },
    },
    additionalProperties: false,
  },
};

const backSpec: ToolSpec = {
  name: "browser_back",
  description: "返回浏览器上一页。",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

const findSpec: ToolSpec = {
  name: "browser_find",
  description:
    "在当前页面结构中按关键词或正则查找匹配的节点与文本行，返回带 [ref=eN] 的匹配结果，适合大页面缩小范围后再操作。调用后会重建 ref。",
  parameters: {
    type: "object",
    properties: {
      text: stringProp("查找关键词或正则表达式"),
      regex: { type: "boolean", description: "是否把 text 当作 JavaScript 正则，默认 false" },
      maxResults: { type: "number", description: "最多返回匹配数（1-50，默认 20）" },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

const tabsSpec: ToolSpec = {
  name: "browser_tabs",
  description:
    "管理浏览器标签页：list 列出全部标签页；new 新建空白标签页并切换；select 切换到指定序号（从 1 开始）；close 关闭指定标签页（不传 index 时关闭当前标签页）。切换标签页后需要重新调用 browser_snapshot。",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "new", "select", "close"],
        description: "要执行的标签页操作",
      },
      index: {
        type: "number",
        description: "标签页序号（从 1 开始）；select 必填，close 可选",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

const consoleSpec: ToolSpec = {
  name: "browser_console_messages",
  description:
    "读取当前页面最近的控制台消息与未捕获页面错误，用于排查前端报错。",
  parameters: {
    type: "object",
    properties: {
      level: {
        type: "string",
        enum: ["all", "error", "warning"],
        description: "过滤级别：all 全部、error 仅错误、warning 警告及以上，默认 all",
      },
      limit: { type: "number", description: "最多返回条数（1-100，默认 30）" },
    },
    additionalProperties: false,
  },
};

const networkSpec: ToolSpec = {
  name: "browser_network_requests",
  description:
    "读取当前页面最近的网络请求列表（方法、URL、资源类型、状态码与失败原因），用于排查接口请求问题。",
  parameters: {
    type: "object",
    properties: {
      filter: stringProp("按 URL 子串过滤（可选，不区分大小写）"),
      onlyFailed: { type: "boolean", description: "只返回失败或 4xx/5xx 的请求，默认 false" },
      limit: { type: "number", description: "最多返回条数（1-100，默认 30）" },
    },
    additionalProperties: false,
  },
};

const handleDialogSpec: ToolSpec = {
  name: "browser_handle_dialog",
  description:
    "处理当前页面弹出的 alert / confirm / prompt 对话框：action=accept 接受（prompt 可附带 promptText），action=dismiss 关闭。出现未处理对话框时其他页面操作会被阻塞，并提示先调用本工具。",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["accept", "dismiss"],
        description: "接受或关闭对话框",
      },
      promptText: stringProp("prompt 对话框接受时输入的文本（可选）"),
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export function createBrowserTools(options: BrowserToolsOptions): ToolDefinition[] {
  const { manager, sessionId, ensurePanel } = options;

  const requireExistingSession = (): BrowserSession => {
    const session = manager.getExistingSession(sessionId);
    if (!session) {
      throw new Error("尚未打开浏览器页面，请先调用 browser_navigate 打开网页。");
    }
    return session;
  };

  const ensureApproval = async (
    ctx: ToolContext,
    toolName: string,
    args: Record<string, unknown>,
    summary: string,
  ): Promise<boolean> => {
    if (manager.isTrusted(sessionId)) {
      return true;
    }
    const approved = await ctx.host.approve({
      id: ctx.callId ?? `browser-${sessionId}-${Date.now()}`,
      toolName,
      arguments: args,
      summary,
    });
    if (approved) {
      manager.trust(sessionId);
    }
    return approved;
  };

  const deniedResult = () => ({
    ok: false,
    content: JSON.stringify({ error: "用户拒绝了浏览器操作。" }),
  });

  return [
    {
      spec: navigateSpec,
      async execute(args, ctx) {
        const rawUrl = requiredString(args, "url");
        const parsed = validateBrowserUrl(rawUrl);
        const approved = await ensureApproval(
          ctx,
          "browser_navigate",
          args,
          `浏览器操作：打开 ${truncate(parsed.href, 120)}`,
        );
        if (!approved) {
          return deniedResult();
        }
        const session = await manager.getOrCreateSession(sessionId);
        await ensurePanel();
        const snapshot = await session.navigate(parsed.href);
        return { ok: true, content: `${formatSnapshot(snapshot)}${dialogNotice(session)}` };
      },
    },
    {
      spec: snapshotSpec,
      async execute() {
        const session = requireExistingSession();
        await ensurePanel();
        const snapshot = await session.snapshot();
        return { ok: true, content: formatSnapshot(snapshot) };
      },
    },
    {
      spec: clickSpec,
      async execute(args, ctx) {
        const ref = validateRefFormat(requiredString(args, "ref"));
        const approved = await ensureApproval(
          ctx,
          "browser_click",
          args,
          `浏览器操作：点击页面元素 ${ref}`,
        );
        if (!approved) {
          return deniedResult();
        }
        const session = requireExistingSession();
        await ensurePanel();
        const result = await session.click(ref);
        return {
          ok: true,
          content: `${actionDoneMessage(`已点击元素 ${ref}`, result.url)}${dialogNotice(session)}`,
        };
      },
    },
    {
      spec: typeSpec,
      async execute(args, ctx) {
        const ref = validateRefFormat(requiredString(args, "ref"));
        if (typeof args.text !== "string") {
          throw new Error("参数 text 必须是字符串");
        }
        const text = args.text;
        const submit = args.submit === true;
        const approved = await ensureApproval(
          ctx,
          "browser_type",
          args,
          `浏览器操作：在 ${ref} 输入「${truncate(text, 60)}」${submit ? "并提交" : ""}`,
        );
        if (!approved) {
          return deniedResult();
        }
        const session = requireExistingSession();
        await ensurePanel();
        const result = await session.type(ref, text, submit);
        return {
          ok: true,
          content: `${actionDoneMessage(`已在元素 ${ref} 输入文本`, result.url)}${dialogNotice(session)}`,
        };
      },
    },
    {
      spec: selectOptionSpec,
      async execute(args, ctx) {
        const ref = validateRefFormat(requiredString(args, "ref"));
        const rawValues = Array.isArray(args.values)
          ? args.values.filter((item): item is string => typeof item === "string" && item.length > 0)
          : typeof args.values === "string" && args.values
            ? [args.values]
            : [];
        if (rawValues.length === 0) {
          throw new Error("参数 values 必须是非空的选项列表");
        }
        const approved = await ensureApproval(
          ctx,
          "browser_select_option",
          args,
          `浏览器操作：在 ${ref} 选择 ${truncate(rawValues.join("、"), 80)}`,
        );
        if (!approved) {
          return deniedResult();
        }
        const session = requireExistingSession();
        await ensurePanel();
        const result = await session.selectOption(ref, rawValues);
        return {
          ok: true,
          content: `${actionDoneMessage(`已在元素 ${ref} 选择选项`, result.url)}${dialogNotice(session)}`,
        };
      },
    },
    {
      spec: pressKeySpec,
      async execute(args, ctx) {
        const key = requiredString(args, "key");
        if (key.length > 40) {
          throw new Error("参数 key 过长");
        }
        const approved = await ensureApproval(
          ctx,
          "browser_press_key",
          args,
          `浏览器操作：按键 ${key}`,
        );
        if (!approved) {
          return deniedResult();
        }
        const session = requireExistingSession();
        await ensurePanel();
        const result = await session.pressKey(key);
        return {
          ok: true,
          content: `${actionDoneMessage(`已按下按键 ${key}`, result.url)}${dialogNotice(session)}`,
        };
      },
    },
    {
      spec: waitForSpec,
      async execute(args) {
        const text = typeof args.text === "string" && args.text.trim() ? args.text.trim() : undefined;
        const ref =
          typeof args.ref === "string" && args.ref.trim()
            ? validateRefFormat(args.ref.trim())
            : undefined;
        if (!text && !ref) {
          throw new Error("text 与 ref 至少提供一个");
        }
        const timeoutMs =
          typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
            ? args.timeoutMs
            : undefined;
        const session = requireExistingSession();
        await ensurePanel();
        const result = await session.waitFor({
          ...(text ? { text } : {}),
          ...(ref ? { ref } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return {
          ok: true,
          content: `等待完成，目标已可见。当前页面：${result.url || "(空白页)"} / ${result.title || "(无标题)"}。${dialogNotice(session)}`,
        };
      },
    },
    {
      spec: screenshotSpec,
      async execute(args) {
        const fullPage = args.fullPage === true;
        const session = requireExistingSession();
        await ensurePanel();
        const shot = await session.takeScreenshot(fullPage);
        return {
          ok: true,
          content: `已截取当前页面截图（${shot.width}×${shot.height}${fullPage ? "，整页" : ""}），图片已随工具结果附带。`,
          images: [
            {
              dataUrl: shot.dataUrl,
              name: fullPage ? "browser-screenshot-full.jpg" : "browser-screenshot.jpg",
              ...(fullPage ? {} : { width: shot.width, height: shot.height }),
            },
          ],
        };
      },
    },
    {
      spec: backSpec,
      async execute(args, ctx) {
        const approved = await ensureApproval(
          ctx,
          "browser_back",
          args,
          "浏览器操作：返回上一页",
        );
        if (!approved) {
          return deniedResult();
        }
        const session = requireExistingSession();
        await ensurePanel();
        const result = await session.back();
        return {
          ok: true,
          content: `${actionDoneMessage("已返回上一页", result.url)}${dialogNotice(session)}`,
        };
      },
    },
    {
      spec: findSpec,
      async execute(args) {
        const text = requiredString(args, "text");
        const regex = args.regex === true;
        const maxResults =
          typeof args.maxResults === "number" && Number.isFinite(args.maxResults)
            ? args.maxResults
            : undefined;
        const session = requireExistingSession();
        await ensurePanel();
        const snapshot = await session.find(text, {
          ...(regex ? { regex: true } : {}),
          ...(maxResults !== undefined ? { maxResults } : {}),
        });
        if (snapshot.matched === 0) {
          return {
            ok: true,
            content: `未找到匹配「${truncate(text, 60)}」的页面内容。当前页面：${snapshot.url || "(空白页)"}。`,
          };
        }
        return {
          ok: true,
          content: [
            `页面：${snapshot.url || "(空白页)"}`,
            `标题：${snapshot.title || "(无标题)"}`,
            `匹配「${truncate(text, 60)}」共 ${snapshot.matched} 条（ref 已按匹配结果重建）：`,
            snapshot.text,
          ].join("\n"),
        };
      },
    },
    {
      spec: tabsSpec,
      async execute(args, ctx) {
        const rawAction = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
        if (!["list", "new", "select", "close"].includes(rawAction)) {
          throw new Error("参数 action 必须是 list、new、select 或 close");
        }
        const action = rawAction as "list" | "new" | "select" | "close";
        const index =
          typeof args.index === "number" && Number.isFinite(args.index)
            ? Math.floor(args.index)
            : undefined;
        if (action === "select" && index === undefined) {
          throw new Error("select 操作需要提供 index");
        }
        if (action === "new" || action === "close") {
          const summary =
            action === "new"
              ? "浏览器操作：新建标签页"
              : `浏览器操作：关闭标签页 ${index ?? "当前"}`;
          const approved = await ensureApproval(ctx, "browser_tabs", args, summary);
          if (!approved) {
            return deniedResult();
          }
        }
        const session = requireExistingSession();
        await ensurePanel();
        let tabs: BrowserTabInfo[];
        if (action === "list") {
          tabs = await session.getTabs();
          return { ok: true, content: `${formatTabs(tabs)}${dialogNotice(session)}` };
        }
        if (action === "new") {
          tabs = await session.newTab();
        } else if (action === "select") {
          tabs = await session.selectTab(index!);
        } else {
          tabs = await session.closeTab(index);
        }
        const hint =
          action === "new"
            ? "已新建并切换到空白标签页，可使用 browser_navigate 打开网页。"
            : action === "select"
              ? "已切换当前标签页，继续操作元素前请重新调用 browser_snapshot 获取最新 ref。"
              : "已关闭标签页；当前页面内容可能变化，请重新调用 browser_snapshot。";
        return {
          ok: true,
          content: `${formatTabs(tabs)}\n${hint}${dialogNotice(session)}`,
        };
      },
    },
    {
      spec: consoleSpec,
      async execute(args) {
        const level =
          args.level === "error" || args.level === "warning" ? args.level : "all";
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
        const session = requireExistingSession();
        await ensurePanel();
        const result = session.getConsoleMessages({
          level,
          ...(limit !== undefined ? { limit } : {}),
        });
        if (result.entries.length === 0) {
          return {
            ok: true,
            content: `当前页面没有${
              level === "error" ? "错误" : level === "warning" ? "警告及以上" : ""
            }控制台消息。`,
          };
        }
        const lines = result.entries
          .map((entry) => `[${entry.type}] ${truncate(entry.text, 300)}`)
          .join("\n");
        return {
          ok: true,
          content: `控制台消息（显示最近 ${result.entries.length} 条，共 ${result.total} 条）：\n${lines}`,
        };
      },
    },
    {
      spec: networkSpec,
      async execute(args) {
        const filter = typeof args.filter === "string" ? args.filter.trim() : undefined;
        const onlyFailed = args.onlyFailed === true;
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
        const session = requireExistingSession();
        await ensurePanel();
        const result = session.getNetworkRequests({
          ...(filter ? { filter } : {}),
          onlyFailed,
          ...(limit !== undefined ? { limit } : {}),
        });
        if (result.entries.length === 0) {
          return { ok: true, content: "当前页面没有符合条件的网络请求。" };
        }
        const lines = result.entries
          .map((entry, i) => {
            const status =
              entry.status !== undefined
                ? `${entry.status}${entry.statusText ? ` ${entry.statusText}` : ""}`
                : entry.failure ?? "pending";
            return `${i + 1}. ${entry.method} ${truncate(entry.url, 180)} → ${status} (${entry.resourceType})`;
          })
          .join("\n");
        return {
          ok: true,
          content: `网络请求（显示最近 ${result.entries.length} 条，共 ${result.total} 条）：\n${lines}`,
        };
      },
    },
    {
      spec: handleDialogSpec,
      async execute(args, ctx) {
        const action = args.action === "accept" ? "accept" : args.action === "dismiss" ? "dismiss" : "";
        if (!action) {
          throw new Error("参数 action 必须是 accept 或 dismiss");
        }
        const promptText = typeof args.promptText === "string" ? args.promptText : undefined;
        const session = requireExistingSession();
        const info = session.getPendingDialogInfo();
        if (!info) {
          throw new Error("当前页面没有待处理的对话框。");
        }
        const approved = await ensureApproval(
          ctx,
          "browser_handle_dialog",
          args,
          `浏览器操作：${action === "accept" ? "接受" : "关闭"}对话框（${info.type}）`,
        );
        if (!approved) {
          return deniedResult();
        }
        await ensurePanel();
        const result = await session.handleDialog(action, promptText);
        return {
          ok: true,
          content: `已${action === "accept" ? "接受" : "关闭"}对话框（${result.info.type}）：「${truncate(
            result.info.message,
            160,
          )}」。当前页面：${result.url || "(空白页)"}。${dialogNotice(session)}`,
        };
      },
    },
  ];
}
