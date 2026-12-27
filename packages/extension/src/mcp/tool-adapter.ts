import * as crypto from "node:crypto";
import type { ImageAttachment, ToolDefinition } from "@runfold/agent-core";
import type { McpCallToolResult, McpToolDescriptor, StdioMcpClient } from "./stdio-client";

const MAX_TOOL_NAME_LENGTH = 64;
const MAX_RESULT_CHARS = 60000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizePart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_") || "unnamed";
}

export function exposeToolName(serverName: string, toolName: string): string {
  const raw = `mcp__${sanitizePart(serverName)}__${sanitizePart(toolName)}`;
  if (raw.length <= MAX_TOOL_NAME_LENGTH) {
    return raw;
  }
  const hash = crypto
    .createHash("sha1")
    .update(`${serverName}:${toolName}`)
    .digest("hex")
    .slice(0, 8);
  return `${raw.slice(0, MAX_TOOL_NAME_LENGTH - hash.length - 1)}_${hash}`;
}

export function normalizeInputSchema(raw: unknown): ToolDefinition["spec"]["parameters"] {
  if (!isRecord(raw)) {
    return { type: "object", properties: {} };
  }
  const schema: Record<string, unknown> = { ...raw };
  delete schema.$schema;
  const properties = isRecord(schema.properties) ? schema.properties : {};
  if (schema.type !== "object" && Object.keys(properties).length === 0) {
    return { type: "object", properties: {}, additionalProperties: true };
  }
  return {
    ...schema,
    type: "object",
    properties,
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function formatMcpResult(result: McpCallToolResult): {
  ok: boolean;
  content: string;
  images?: ImageAttachment[];
} {
  const textParts: string[] = [];
  const images: ImageAttachment[] = [];
  const content = Array.isArray(result.content) ? result.content : [];
  for (const item of content) {
    if (!isRecord(item)) {
      continue;
    }
    switch (item.type) {
      case "text": {
        if (typeof item.text === "string" && item.text.length > 0) {
          textParts.push(item.text);
        }
        break;
      }
      case "image": {
        if (typeof item.data === "string" && typeof item.mimeType === "string") {
          images.push({ dataUrl: `data:${item.mimeType};base64,${item.data}` });
        } else {
          textParts.push("[MCP 返回了无法解析的图片内容]");
        }
        break;
      }
      case "resource": {
        const resource = isRecord(item.resource) ? item.resource : {};
        if (typeof resource.text === "string") {
          textParts.push(resource.text);
        } else if (typeof resource.uri === "string") {
          textParts.push(`[resource] ${resource.uri}`);
        }
        break;
      }
      case "resource_link": {
        const label = typeof item.name === "string" ? item.name : "resource";
        const uri = typeof item.uri === "string" ? item.uri : "";
        textParts.push(`${label}: ${uri}`.trim());
        break;
      }
      default: {
        if (typeof item.text === "string") {
          textParts.push(item.text);
        }
        break;
      }
    }
  }
  if (textParts.length === 0 && result.structuredContent !== undefined) {
    try {
      textParts.push(JSON.stringify(result.structuredContent, null, 2));
    } catch {
      textParts.push(String(result.structuredContent));
    }
  }
  const rawText = textParts.join("\n\n");
  const truncated =
    rawText.length > MAX_RESULT_CHARS
      ? `${rawText.slice(0, MAX_RESULT_CHARS)}\n…(MCP 结果已截断)`
      : rawText;
  return {
    ok: result.isError !== true,
    content: truncated || JSON.stringify(result),
    ...(images.length > 0 ? { images } : {}),
  };
}

/** 将单个 MCP 工具描述适配为内核 ToolDefinition（审批策略、参数预览与结果格式化） */
export function createMcpToolDefinition(
  serverName: string,
  trusted: boolean,
  tool: McpToolDescriptor,
  getClient: () => StdioMcpClient | undefined,
): ToolDefinition {
  const exposedName = exposeToolName(serverName, tool.name);
  const readOnly = tool.annotations?.readOnlyHint === true;
  const description = `[MCP ${serverName}] ${tool.description || tool.name}`;
  const canAutoAllow = trusted && readOnly;
  return {
    spec: {
      name: exposedName,
      description,
      parameters: normalizeInputSchema(tool.inputSchema),
    },
    permission: canAutoAllow
      ? { risk: "read", kind: "mcp" }
      : { risk: "ask", kind: "mcp" },
    describeApproval: (args) => {
      const preview = JSON.stringify(args ?? {}, null, 2);
      return {
        summary: `调用 MCP 工具：${exposedName}`,
        ...(preview
          ? { preview: preview.length > 800 ? `${preview.slice(0, 800)}\n…(参数已截断)` : preview }
          : {}),
      };
    },
    execute: async (args, ctx) => {
      const client = getClient();
      if (!client) {
        throw new Error(`MCP 服务器 ${serverName} 未连接`);
      }
      try {
        const result = await client.callTool(tool.name, args, {
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        return formatMcpResult(result);
      } catch (error) {
        if (isAbortError(error)) {
          throw error;
        }
        throw new Error(
          `MCP 工具调用失败（${serverName}/${tool.name}）：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  };
}
