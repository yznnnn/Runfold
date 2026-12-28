import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const INSTANCE_SCHEMA_VERSION = 1 as const;
const INSTANCE_FILE_NAME = "instance.json";
const INSTANCE_FILE_MODE = 0o600;
const DEFAULT_SERVER_HOST = "127.0.0.1";
const DEFAULT_SERVER_PORT = 18765;
const MACHINE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SLUG_LENGTH = 16;

export type InstanceMode = "local" | "client" | "server";

export interface InstanceConfig {
  schemaVersion: 1;
  machineKey: string;
  machineName: string;
  mode: InstanceMode;
  local: { dataDir: string | null };
  client: { serverUrl: string; dataDir: string | null };
  server: { dataDir: string | null; host: string; port: number };
}

export interface LoadedInstanceConfig {
  filePath: string;
  config: InstanceConfig;
  dataDir: string;
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeText(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function normalizeDir(raw: unknown): string | null {
  const text = normalizeText(raw);
  if (!text || !path.isAbsolute(text)) {
    return null;
  }
  return path.resolve(text);
}

function normalizeMode(raw: unknown): InstanceMode {
  return raw === "client" || raw === "server" || raw === "local" ? raw : "local";
}

function normalizePort(raw: unknown): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1024 && raw <= 65535
    ? raw
    : DEFAULT_SERVER_PORT;
}

function defaultMachineName(): string {
  const hostname = os.hostname().trim();
  return hostname || "machine";
}

function slugifyMachineName(machineName: string): string {
  const slug = machineName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");
  return slug || "machine";
}

function readOsMachineId(): string {
  try {
    if (process.platform === "win32") {
      const output = execFileSync(
        "reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { encoding: "utf8", windowsHide: true, timeout: 3000 },
      );
      const match = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/i.exec(output);
      return match?.[1]?.trim() ?? "";
    }
    if (process.platform === "darwin") {
      const output = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 3000,
      });
      const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(output);
      return match?.[1]?.trim() ?? "";
    }
    for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      try {
        const text = fs.readFileSync(file, "utf8").trim();
        if (text) {
          return text;
        }
      } catch {
        // 尝试下一个候选文件
      }
    }
  } catch {
    // 读取失败时回退为空串，由主机名与用户名参与指纹计算
  }
  return "";
}

/** 机器指纹：OS 标识、平台、主机名与用户名拼接后带域分隔哈希的前 12 位 */
export function computeMachineFingerprint(): string {
  const osMachineId = readOsMachineId();
  let username = "";
  try {
    username = os.userInfo().username;
  } catch {
    // 无用户信息时按空串参与计算
  }
  const hostname = os.hostname();
  const material = `runfold:machine-fp:v1:${process.platform}\0${osMachineId}\0${hostname}\0${username}`;
  return crypto.createHash("sha256").update(material).digest("hex").slice(0, 12);
}

/** 组装 machineKey：<slug>-<fingerprint12>-<timestamp13>-<random12> */
export function buildMachineKey(
  machineName: string,
  fingerprint: string,
  now: number = Date.now(),
  randomHex: string = crypto.randomBytes(6).toString("hex"),
): string {
  const normalizedFingerprint = /^[0-9a-f]{12}$/.test(fingerprint)
    ? fingerprint
    : crypto.createHash("sha256").update(fingerprint).digest("hex").slice(0, 12);
  return `${slugifyMachineName(machineName)}-${normalizedFingerprint}-${now}-${randomHex.toLowerCase()}`;
}

function createDefaultConfig(log: (line: string) => void): InstanceConfig {
  const machineName = defaultMachineName();
  let machineKey: string;
  try {
    machineKey = buildMachineKey(machineName, computeMachineFingerprint());
  } catch (error) {
    log(
      `[storage] 生成机器指纹失败，使用兜底随机标识：${error instanceof Error ? error.message : String(error)}`,
    );
    machineKey = buildMachineKey(machineName, crypto.randomBytes(6).toString("hex"));
  }
  return {
    schemaVersion: INSTANCE_SCHEMA_VERSION,
    machineKey,
    machineName,
    mode: "local",
    local: { dataDir: null },
    client: { serverUrl: "", dataDir: null },
    server: { dataDir: null, host: DEFAULT_SERVER_HOST, port: DEFAULT_SERVER_PORT },
  };
}

function normalizeInstanceConfig(
  raw: unknown,
  log: (line: string) => void,
): InstanceConfig {
  const record = isRecord(raw) ? raw : {};
  const machineName = normalizeText(record.machineName) ?? defaultMachineName();
  const machineKey =
    typeof record.machineKey === "string" && MACHINE_KEY_PATTERN.test(record.machineKey)
      ? record.machineKey
      : buildMachineKey(machineName, computeMachineFingerprint());
  const localRecord = isRecord(record.local) ? record.local : {};
  const clientRecord = isRecord(record.client) ? record.client : {};
  const serverRecord = isRecord(record.server) ? record.server : {};
  if (raw !== undefined && record.mode !== undefined && record.mode !== "local" && record.mode !== "client" && record.mode !== "server") {
    log(`[storage] instance.json 中 mode 非法，已回退为 local`);
  }
  return {
    schemaVersion: INSTANCE_SCHEMA_VERSION,
    machineKey,
    machineName,
    mode: normalizeMode(record.mode),
    local: { dataDir: normalizeDir(localRecord.dataDir) },
    client: {
      serverUrl: normalizeText(clientRecord.serverUrl) ?? "",
      dataDir: normalizeDir(clientRecord.dataDir),
    },
    server: {
      dataDir: normalizeDir(serverRecord.dataDir),
      host: normalizeText(serverRecord.host) ?? DEFAULT_SERVER_HOST,
      port: normalizePort(serverRecord.port),
    },
  };
}

/** 根据当前模式解析活跃数据目录 */
export function resolveActiveDataDir(config: InstanceConfig, globalStorageDir: string): string {
  const root = path.resolve(globalStorageDir);
  const localDir = config.local.dataDir ?? path.join(root, "local");
  if (config.mode === "client") {
    return config.client.dataDir ?? path.join(root, "client");
  }
  if (config.mode === "server") {
    return config.server.dataDir ?? localDir;
  }
  return localDir;
}

function detectIncompatibleLayout(dataDir: string): string[] {
  const issues: string[] = [];
  for (const name of ["credentials.json", "siwc.json", "mcp.json", "browser.json", "skills.json"]) {
    if (fs.existsSync(path.join(dataDir, name))) {
      issues.push(`发现旧版文件 ${name}`);
    }
  }
  if (fs.existsSync(path.join(dataDir, "speech-models"))) {
    issues.push("发现旧版 speech-models 目录");
  }
  const settingsPath = path.join(dataDir, "settings.json");
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      if (!isRecord(parsed) || parsed.schemaVersion !== 4) {
        issues.push("settings.json 不是 schemaVersion 4");
      }
    } catch {
      issues.push("settings.json 无法解析");
    }
  }
  try {
    for (const entry of fs.readdirSync(path.join(dataDir, "sessions"), { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (looksLikeLegacyWorkspaceDir(path.join(dataDir, "sessions", entry.name))) {
        issues.push(`sessions/ 下存在旧布局工作区目录 ${entry.name}`);
      }
    }
  } catch {
    // sessions 目录尚未创建
  }
  return issues;
}

/** 旧布局把工作区目录直接放在 sessions/ 下，其中含 index.json / *.jsonl / *.assets；新布局第一层是机器目录 */
function looksLikeLegacyWorkspaceDir(dir: string): boolean {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
      if (entry.isFile()) {
        return entry.name === "index.json" || entry.name.endsWith(".jsonl");
      }
      return entry.isDirectory() && entry.name.endsWith(".assets");
    });
  } catch {
    return false;
  }
}

function atomicWriteJsonSync(filePath: string, value: unknown, mode: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode,
    });
    fs.renameSync(temp, filePath);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(filePath, mode);
      } catch {
        // 权限设置失败只影响文件保护，不影响启动
      }
    }
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // 忽略临时文件清理失败
    }
    throw error;
  }
}

export const CLIENT_TOKEN_SECRET_KEY = "runfold.clientToken";
export const SERVER_TOKEN_SECRET_KEY = "runfold.serverToken";

export interface InstanceConfigPatch {
  machineName?: string;
  mode?: InstanceMode;
  local?: { dataDir?: string | null };
  client?: { serverUrl?: string; dataDir?: string | null };
  server?: { dataDir?: string | null; host?: string; port?: number };
}

/** 把实例配置补丁合并进现有配置（字段格式由调用方先校验，不在此做磁盘读写） */
export function applyInstancePatch(
  config: InstanceConfig,
  patch: InstanceConfigPatch,
): InstanceConfig {
  const machineName =
    patch.machineName !== undefined ? normalizeText(patch.machineName) ?? config.machineName : config.machineName;
  return {
    schemaVersion: INSTANCE_SCHEMA_VERSION,
    machineKey: config.machineKey,
    machineName,
    mode: patch.mode !== undefined ? normalizeMode(patch.mode) : config.mode,
    local: {
      dataDir:
        patch.local?.dataDir !== undefined ? normalizeDir(patch.local.dataDir) : config.local.dataDir,
    },
    client: {
      serverUrl:
        patch.client?.serverUrl !== undefined
          ? normalizeText(patch.client.serverUrl) ?? ""
          : config.client.serverUrl,
      dataDir:
        patch.client?.dataDir !== undefined ? normalizeDir(patch.client.dataDir) : config.client.dataDir,
    },
    server: {
      dataDir:
        patch.server?.dataDir !== undefined ? normalizeDir(patch.server.dataDir) : config.server.dataDir,
      host:
        patch.server?.host !== undefined
          ? normalizeText(patch.server.host) ?? config.server.host
          : config.server.host,
      port: patch.server?.port !== undefined ? patch.server.port : config.server.port,
    },
  };
}

/** 校验实例配置的字段合法性；返回错误信息列表，空数组表示通过 */
export function validateInstanceConfig(config: InstanceConfig): string[] {
  const errors: string[] = [];
  if (!MACHINE_KEY_PATTERN.test(config.machineKey)) {
    errors.push("machineKey 格式非法");
  }
  if (config.mode === "client") {
    if (!config.client.serverUrl) {
      errors.push("客户端模式需要填写服务器地址");
    } else if (!/^https?:\/\/[^/\s]+/i.test(config.client.serverUrl)) {
      errors.push("服务器地址必须是合法的 http:// 或 https:// 地址");
    }
  }
  if (!Number.isInteger(config.server.port) || config.server.port < 1024 || config.server.port > 65535) {
    errors.push("服务器端口必须在 1024–65535 之间");
  }
  if (!config.server.host) {
    errors.push("服务器监听地址不能为空");
  }
  return errors;
}

/** 原子写入 instance.json（尽量 0600） */
export function saveInstanceConfig(filePath: string, config: InstanceConfig): void {
  atomicWriteJsonSync(filePath, config, INSTANCE_FILE_MODE);
}

/**
 * 读取 <globalStorageUri>/instance.json；不存在时生成 machineKey 与默认本地模式配置并落盘。
 * 同时解析当前模式活跃数据目录并确保其存在。
 */
export function loadOrCreateInstanceConfig(
  globalStorageDir: string,
  log: (line: string) => void,
): LoadedInstanceConfig {
  const root = path.resolve(globalStorageDir);
  fs.mkdirSync(root, { recursive: true });
  const filePath = path.join(root, INSTANCE_FILE_NAME);
  let raw: unknown;
  let created = false;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log(
        `[storage] 读取 instance.json 失败，重新生成默认配置：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    created = true;
  }
  const config = created ? createDefaultConfig(log) : normalizeInstanceConfig(raw, log);
  if (created || JSON.stringify(raw) !== JSON.stringify(config)) {
    atomicWriteJsonSync(filePath, config, INSTANCE_FILE_MODE);
    if (created) {
      log(`[storage] 已生成本机实例配置 ${filePath}，机器标识 ${config.machineKey}`);
    }
  }
  const dataDir = resolveActiveDataDir(config, root);
  fs.mkdirSync(dataDir, { recursive: true });
  const warnings = detectIncompatibleLayout(dataDir);
  for (const issue of warnings) {
    log(`[storage] 数据目录结构不兼容：${issue}（请清空或更换数据目录）`);
  }
  return { filePath, config, dataDir, warnings };
}
