import type { ToolContext, ToolDefinition } from "@native-agent/agent-core/types";
import type { BrowserManager } from "../../browser/manager";
import { validateBrowserUrl } from "../../browser/security.ts";
import type { BrowserSession, BrowserTabInfo } from "../../browser/session";
import type { TakenSnapshot } from "../../browser/snapshot";
import {
  backSpec,
  clickSpec,
  consoleSpec,
  findSpec,
  handleDialogSpec,
  navigateSpec,
  networkSpec,
  pressKeySpec,
  screenshotSpec,
  selectOptionSpec,
  snapshotSpec,
  tabsSpec,
  typeSpec,
  waitForSpec,
} from "./specs.ts";

export interface BrowserToolsOptions {
  manager: BrowserManager;
  sessionId: string;
  ensurePanel: () => Promise<void>;
  log?: (line: string) => void;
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
