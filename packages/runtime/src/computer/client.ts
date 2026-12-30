import { StdioMcpClient, type McpCallToolResult } from "../mcp/stdio-client.ts";

/** Computer Use 领域层内部窄接口（不进 protocol 包，便于注入假客户端单测） */
export interface ComputerClient {
  readonly connected?: boolean;
  connect?(): Promise<unknown>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<McpCallToolResult>;
  close(): Promise<void>;
}

export interface ComputerClientFactoryInput {
  driverExePath: string;
  cwd: string;
  log: (line: string) => void;
}

export type ComputerClientFactory = (input: ComputerClientFactoryInput) => ComputerClient;

export const defaultComputerClientFactory: ComputerClientFactory = ({
  driverExePath,
  cwd,
  log,
}) =>
  new StdioMcpClient({
    name: "computer",
    command: driverExePath,
    args: ["mcp", "--legacy-mcp"],
    cwd,
    env: { CUA_DRIVER_PERMISSION_MODE: "standard" },
    timeoutMs: 60_000,
    log,
  });
