/**
 * 内置 websearch MCP 服务（stdio JSON-RPC 2.0，零第三方依赖）。
 * 只暴露 search 工具；网页抓取继续由宿主内置 web_fetch 提供。
 */
import { searchWeb } from "./websearch-engine";

const PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26"]);
const SERVER_INFO = { name: "native-agent-websearch", version: "1.0.0" };

const SEARCH_TOOL = {
  name: "search",
  title: "联网搜索",
  description:
    "搜索公开网络，返回带标题、URL 和摘要的结果列表（已合并多个搜索引擎并去重）。适用于最新信息、版本发布、文档查询或任何可能已变化的事实；中文查询请使用简洁具体的关键词。结果通常一次调用即可，除非明显不足，不要重复搜索同一问题，最多补充 1-2 次精确查询。",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "搜索关键词或问题",
      },
      count: {
        type: "number",
        description: "返回结果数量（1-10，默认 5）",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
};

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: number | string | null;
  method?: unknown;
  params?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id: number | string, result: unknown): void {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id: number | string | null, code: number, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolText(text: string, isError: boolean): Record<string, unknown> {
  return {
    content: [{ type: "text", text }],
    isError,
  };
}

async function handleRequest(message: JsonRpcRequest): Promise<void> {
  const hasId = typeof message.id === "number" || typeof message.id === "string";
  if (!hasId) {
    // notifications（如 notifications/initialized）不需要响应
    return;
  }
  const id = message.id as number | string;
  const method = typeof message.method === "string" ? message.method : "";
  const params = isRecord(message.params) ? message.params : {};

  switch (method) {
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      sendResult(id, {
        protocolVersion: SUPPORTED_VERSIONS.has(requested) ? requested : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    case "ping": {
      sendResult(id, {});
      return;
    }
    case "tools/list": {
      sendResult(id, { tools: [SEARCH_TOOL] });
      return;
    }
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      if (name !== "search") {
        sendResult(id, toolText(`未知工具：${name}`, true));
        return;
      }
      const args = isRecord(params.arguments) ? params.arguments : {};
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) {
        sendResult(id, toolText("参数 query 必须是非空字符串", true));
        return;
      }
      const count =
        typeof args.count === "number" && Number.isFinite(args.count) ? args.count : undefined;
      try {
        const text = await searchWeb(query, count !== undefined ? { count } : {});
        sendResult(id, toolText(text, false));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        sendResult(id, toolText(`搜索失败：${detail}`, true));
      }
      return;
    }
    default: {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newlineIndex = buffer.indexOf("\n");
  while (newlineIndex >= 0) {
    const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
    buffer = buffer.slice(newlineIndex + 1);
    if (line.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        sendError(null, -32700, "Parse error");
        newlineIndex = buffer.indexOf("\n");
        continue;
      }
      if (isRecord(parsed)) {
        void handleRequest(parsed as JsonRpcRequest).catch((error) => {
          const detail = error instanceof Error ? error.message : String(error);
          const id =
            typeof parsed.id === "number" || typeof parsed.id === "string" ? parsed.id : null;
          sendError(id, -32603, detail);
        });
      }
    }
    newlineIndex = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
process.stdin.on("error", () => {
  process.exit(0);
});
process.stdout.on("error", () => {
  process.exit(0);
});

void SERVER_INFO;
