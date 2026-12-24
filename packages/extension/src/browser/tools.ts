import type { ToolContext, ToolDefinition, ToolSpec } from "../../../agent-core/src/types";
import type { BrowserManager } from "./manager";
import { validateBrowserUrl } from "./security";
import type { BrowserSession } from "./session";
import type { TakenSnapshot } from "./snapshot";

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
        return { ok: true, content: formatSnapshot(snapshot) };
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
        return { ok: true, content: actionDoneMessage(`已点击元素 ${ref}`, result.url) };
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
          content: actionDoneMessage(`已在元素 ${ref} 输入文本`, result.url),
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
          content: actionDoneMessage(`已在元素 ${ref} 选择选项`, result.url),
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
        return { ok: true, content: actionDoneMessage(`已按下按键 ${key}`, result.url) };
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
          content: `等待完成，目标已可见。当前页面：${result.url || "(空白页)"} / ${result.title || "(无标题)"}。`,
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
        return { ok: true, content: actionDoneMessage("已返回上一页", result.url) };
      },
    },
  ];
}
