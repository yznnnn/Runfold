import type { ToolDefinition } from "@native-agent/agent-core/types";
import type { BrowserTabInfo } from "../../browser/session";
import { dialogNotice, formatTabs, requiredString, truncate } from "./format.ts";
import type { BrowserToolRuntime } from "./runtime.ts";
import { consoleSpec, findSpec, handleDialogSpec, networkSpec, tabsSpec } from "./specs.ts";

/** 页面检查与会话类工具：查找、标签页、控制台/网络日志与对话框处理 */
export function createInspectionTools(runtime: BrowserToolRuntime): ToolDefinition[] {
  return [
    {
      spec: findSpec,
      async execute(args) {
        const text = requiredString(args, "text");
        const regex = args.regex === true;
        const maxResults =
          typeof args.maxResults === "number" && Number.isFinite(args.maxResults)
            ? args.maxResults
            : undefined;
        const session = await runtime.prepareExistingSession();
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
          const approved = await runtime.ensureApproval(ctx, "browser_tabs", args, summary);
          if (!approved) {
            return runtime.deniedResult();
          }
        }
        const session = await runtime.prepareExistingSession();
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
        const session = await runtime.prepareExistingSession();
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
        const session = await runtime.prepareExistingSession();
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
        const session = runtime.requireExistingSession();
        const info = session.getPendingDialogInfo();
        if (!info) {
          throw new Error("当前页面没有待处理的对话框。");
        }
        const approved = await runtime.ensureApproval(
          ctx,
          "browser_handle_dialog",
          args,
          `浏览器操作：${action === "accept" ? "接受" : "关闭"}对话框（${info.type}）`,
        );
        if (!approved) {
          return runtime.deniedResult();
        }
        await runtime.openPanel();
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
