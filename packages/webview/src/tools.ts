import type { UiToolCall } from "./state/types.ts";

export const TOOL_STATUS_TEXT: Record<UiToolCall["status"], string> = {
  running: "执行中...",
  done: "完成",
  error: "失败",
};

export function toolDurationMs(tool: UiToolCall): number | undefined {
  if (tool.startedAt === undefined || tool.endedAt === undefined) {
    return undefined;
  }
  return Math.max(0, tool.endedAt - tool.startedAt);
}

export function toolErrorSummary(tool: UiToolCall): string | undefined {
  if (tool.status !== "error" || !tool.result) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(tool.result) as Record<string, unknown>;
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim().split(/\r?\n/)[0]!.slice(0, 80);
    }
    if (typeof parsed.exitCode === "number") {
      const stderr = typeof parsed.stderr === "string" ? parsed.stderr.trim() : "";
      const firstLine = stderr ? stderr.split(/\r?\n/)[0]!.slice(0, 60) : "";
      return firstLine ? `exit ${parsed.exitCode} · ${firstLine}` : `exit ${parsed.exitCode}`;
    }
  } catch {
    // 非 JSON 结果按纯文本处理
  }
  return tool.result.trim().split(/\r?\n/)[0]?.slice(0, 80);
}

export function extractSources(tool: UiToolCall): Array<{ title: string; url: string }> {
  if (tool.name !== "web_search" || tool.status !== "done" || !tool.result) {
    return [];
  }
  try {
    const parsed = JSON.parse(tool.result) as { results?: unknown };
    if (!Array.isArray(parsed.results)) {
      return [];
    }
    return parsed.results.flatMap((item) => {
      const record = item as { title?: unknown; url?: unknown };
      if (typeof record.url !== "string" || !/^https?:\/\//i.test(record.url)) {
        return [];
      }
      const title =
        typeof record.title === "string" && record.title ? record.title : record.url;
      return [{ title, url: record.url }];
    });
  } catch {
    return [];
  }
}
