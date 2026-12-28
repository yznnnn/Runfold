import type { SettingsStore } from "../settings-store.ts";

export const BUILTIN_SEARCH_SERVER = "websearch";
export const BUILTIN_SEARCH_DESCRIPTION = "内置多引擎联网搜索（免 API Key，作为联网搜索兜底）";

export interface McpServerConfig {
  builtin?: boolean;
  enabled?: boolean;
  description?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
}

export interface McpConfigFile {
  schemaVersion: number;
  servers: Record<string, McpServerConfig>;
}

const SCHEMA_VERSION = 1;
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeArgs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const args = raw.filter((item): item is string => typeof item === "string");
  return args;
}

function normalizeEnv(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  return env;
}

function normalizeCustomServer(name: string, raw: unknown): McpServerConfig | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (!command) {
    return undefined;
  }
  const args = normalizeArgs(raw.args);
  const env = normalizeEnv(raw.env);
  const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : undefined;
  const timeoutMs =
    typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
      ? Math.min(Math.max(Math.round(raw.timeoutMs), 1000), 600000)
      : undefined;
  return {
    builtin: false,
    enabled: raw.enabled !== false,
    ...(typeof raw.description === "string" && raw.description.trim()
      ? { description: raw.description.trim() }
      : {}),
    command,
    ...(args ? { args } : {}),
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(cwd ? { cwd } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function normalizeBuiltinServer(raw: unknown): McpServerConfig {
  const existing = isRecord(raw) ? raw : {};
  const env = normalizeEnv(existing.env);
  const timeoutMs =
    typeof existing.timeoutMs === "number" && Number.isFinite(existing.timeoutMs) && existing.timeoutMs > 0
      ? Math.min(Math.max(Math.round(existing.timeoutMs), 1000), 600000)
      : undefined;
  return {
    builtin: true,
    enabled: existing.enabled !== false,
    description:
      typeof existing.description === "string" && existing.description.trim()
        ? existing.description.trim()
        : BUILTIN_SEARCH_DESCRIPTION,
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/** 归一化 MCP 配置域（兼容旧 mcp.json 的 { schemaVersion, servers } 结构） */
export function normalizeMcpConfig(raw: unknown, log: (line: string) => void): McpConfigFile {
  const servers: Record<string, McpServerConfig> = {};
  const record = isRecord(raw) ? raw : undefined;
  const rawServers = record && isRecord(record.servers) ? record.servers : {};
  for (const [name, serverRaw] of Object.entries(rawServers)) {
    if (!SERVER_NAME_PATTERN.test(name)) {
      log(`[mcp] 忽略非法服务器名：${name}`);
      continue;
    }
    if (name === BUILTIN_SEARCH_SERVER) {
      continue;
    }
    const normalized = normalizeCustomServer(name, serverRaw);
    if (normalized) {
      servers[name] = normalized;
    } else {
      log(`[mcp] 忽略无效服务器配置：${name}（缺少 command）`);
    }
  }
  servers[BUILTIN_SEARCH_SERVER] = normalizeBuiltinServer(rawServers[BUILTIN_SEARCH_SERVER]);
  return { schemaVersion: SCHEMA_VERSION, servers };
}

export class McpConfigStore {
  private config: McpConfigFile;

  constructor(
    private readonly settingsStore: SettingsStore,
    private readonly log: (line: string) => void,
  ) {
    this.config = normalizeMcpConfig(undefined, log);
  }

  async load(): Promise<McpConfigFile> {
    const doc = await this.settingsStore.read();
    this.config = normalizeMcpConfig(doc.mcp, this.log);
    return this.config;
  }

  getConfig(): McpConfigFile {
    return this.config;
  }

  getCustomServers(): Record<string, McpServerConfig> {
    const custom: Record<string, McpServerConfig> = {};
    for (const [name, config] of Object.entries(this.config.servers)) {
      if (!config.builtin) {
        custom[name] = config;
      }
    }
    return custom;
  }

  getCustomConfigJson(): string {
    return `${JSON.stringify(this.getCustomServers(), null, 2)}\n`;
  }

  async saveCustomServersFromJson(text: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `MCP 配置不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isRecord(parsed)) {
      throw new Error("MCP 配置必须是 JSON 对象（服务器名 -> 配置）");
    }
    const servers: Record<string, McpServerConfig> = {};
    const errors: string[] = [];
    for (const [name, raw] of Object.entries(parsed)) {
      if (!SERVER_NAME_PATTERN.test(name)) {
        errors.push(`${name}（名称只能包含字母、数字、下划线和连字符）`);
        continue;
      }
      if (name === BUILTIN_SEARCH_SERVER) {
        errors.push(`${name}（内置服务器名称保留）`);
        continue;
      }
      const normalized = normalizeCustomServer(name, raw);
      if (!normalized) {
        errors.push(`${name}（缺少 command 或配置格式错误）`);
        continue;
      }
      servers[name] = normalized;
    }
    if (errors.length > 0) {
      throw new Error(`配置存在错误：${errors.join("；")}`);
    }
    const next: McpConfigFile = {
      schemaVersion: SCHEMA_VERSION,
      servers: {
        ...servers,
        [BUILTIN_SEARCH_SERVER]: normalizeBuiltinServer(
          this.config.servers[BUILTIN_SEARCH_SERVER],
        ),
      },
    };
    await this.settingsStore.update((draft) => {
      draft.mcp = { servers: structuredClone(next.servers) };
    });
    this.config = next;
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const server = this.config.servers[name];
    if (!server) {
      throw new Error(`未找到 MCP 服务器：${name}`);
    }
    const servers = structuredClone(this.config.servers);
    servers[name].enabled = enabled;
    await this.settingsStore.update((draft) => {
      draft.mcp = { servers };
    });
    this.config = { ...this.config, servers };
  }
}
