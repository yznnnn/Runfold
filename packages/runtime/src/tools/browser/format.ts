import type { BrowserSession, BrowserTabInfo } from "../../browser/session";
import type { TakenSnapshot } from "../../browser/snapshot";

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`参数 ${key} 必须是非空字符串`);
  }
  return value.trim();
}

export function validateRefFormat(ref: string): string {
  if (!/^e\d+$/.test(ref)) {
    throw new Error(`ref 格式无效：${ref}。请使用 browser_snapshot 返回的 eN 形式。`);
  }
  return ref;
}

export function formatSnapshot(snapshot: TakenSnapshot): string {
  return [
    `页面：${snapshot.url || "(空白页)"}`,
    `标题：${snapshot.title || "(无标题)"}`,
    `可交互元素：${snapshot.refs.length} 个`,
    "页面结构：",
    snapshot.text,
  ].join("\n");
}

export function actionDoneMessage(action: string, url: string): string {
  return `${action}。当前页面：${url || "(空白页)"}。页面结构可能已变化，继续操作元素前请重新调用 browser_snapshot 获取最新 ref。`;
}

export function dialogNotice(session: BrowserSession): string {
  const info = session.getPendingDialogInfo();
  if (!info) {
    return "";
  }
  return `\n注意：页面弹出了 ${info.type} 对话框：「${truncate(
    info.message,
    160,
  )}」。请先调用 browser_handle_dialog 处理（action=accept 或 dismiss），处理前不要继续其他页面操作。`;
}

export function formatTabs(tabs: BrowserTabInfo[]): string {
  const activeIndex = tabs.find((tab) => tab.active)?.index ?? 0;
  const lines = tabs.map((tab) => {
    const label = `${tab.title || "(无标题)"} - ${tab.url || "about:blank"}`;
    return `${tab.index}. ${label}${tab.active ? " [当前]" : ""}`;
  });
  return `标签页（共 ${tabs.length} 个，当前第 ${activeIndex} 个）：\n${lines.join("\n")}`;
}
