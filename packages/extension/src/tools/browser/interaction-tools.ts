import type { ToolDefinition } from "@native-agent/agent-core/types";
import { validateBrowserUrl } from "../../browser/security.ts";
import {
  actionDoneMessage,
  dialogNotice,
  formatSnapshot,
  requiredString,
  truncate,
  validateRefFormat,
} from "./format.ts";
import type { BrowserToolRuntime } from "./runtime.ts";
import {
  backSpec,
  clickSpec,
  navigateSpec,
  pressKeySpec,
  screenshotSpec,
  selectOptionSpec,
  snapshotSpec,
  typeSpec,
  waitForSpec,
} from "./specs.ts";

/** 页面交互类工具：打开页面、快照、点击/输入/选择/按键、等待、截图与返回 */
export function createInteractionTools(runtime: BrowserToolRuntime): ToolDefinition[] {
  return [
    {
      spec: navigateSpec,
      async execute(args, ctx) {
        const rawUrl = requiredString(args, "url");
        const parsed = validateBrowserUrl(rawUrl);
        const approved = await runtime.ensureApproval(
          ctx,
          "browser_navigate",
          args,
          `浏览器操作：打开 ${truncate(parsed.href, 120)}`,
        );
        if (!approved) {
          return runtime.deniedResult();
        }
        const session = await runtime.openSessionWithPanel();
        const snapshot = await session.navigate(parsed.href);
        return { ok: true, content: `${formatSnapshot(snapshot)}${dialogNotice(session)}` };
      },
    },
    {
      spec: snapshotSpec,
      async execute() {
        const session = await runtime.prepareExistingSession();
        const snapshot = await session.snapshot();
        return { ok: true, content: formatSnapshot(snapshot) };
      },
    },
    {
      spec: clickSpec,
      async execute(args, ctx) {
        const ref = validateRefFormat(requiredString(args, "ref"));
        const approved = await runtime.ensureApproval(
          ctx,
          "browser_click",
          args,
          `浏览器操作：点击页面元素 ${ref}`,
        );
        if (!approved) {
          return runtime.deniedResult();
        }
        const session = await runtime.prepareExistingSession();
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
        const approved = await runtime.ensureApproval(
          ctx,
          "browser_type",
          args,
          `浏览器操作：在 ${ref} 输入「${truncate(text, 60)}」${submit ? "并提交" : ""}`,
        );
        if (!approved) {
          return runtime.deniedResult();
        }
        const session = await runtime.prepareExistingSession();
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
        const approved = await runtime.ensureApproval(
          ctx,
          "browser_select_option",
          args,
          `浏览器操作：在 ${ref} 选择 ${truncate(rawValues.join("、"), 80)}`,
        );
        if (!approved) {
          return runtime.deniedResult();
        }
        const session = await runtime.prepareExistingSession();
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
        const approved = await runtime.ensureApproval(
          ctx,
          "browser_press_key",
          args,
          `浏览器操作：按键 ${key}`,
        );
        if (!approved) {
          return runtime.deniedResult();
        }
        const session = await runtime.prepareExistingSession();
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
        const session = await runtime.prepareExistingSession();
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
        const session = await runtime.prepareExistingSession();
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
        const approved = await runtime.ensureApproval(
          ctx,
          "browser_back",
          args,
          "浏览器操作：返回上一页",
        );
        if (!approved) {
          return runtime.deniedResult();
        }
        const session = await runtime.prepareExistingSession();
        const result = await session.back();
        return {
          ok: true,
          content: `${actionDoneMessage("已返回上一页", result.url)}${dialogNotice(session)}`,
        };
      },
    },
  ];
}
