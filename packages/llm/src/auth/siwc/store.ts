import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SIWC_ISSUER } from "./oauth.ts";
import {
  SiwcAuthError,
  type SiwcCredentialRecord,
  type SiwcRegistration,
  type SiwcStoreData,
} from "./types.ts";

const FILE_MODE = 0o600;

function normalizeRegistration(raw: unknown): SiwcRegistration | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.clientId !== "string" || !record.clientId) {
    return undefined;
  }
  return {
    clientId: record.clientId,
    ...(typeof record.email === "string" && record.email ? { email: record.email } : {}),
    ...(typeof record.subject === "string" && record.subject ? { subject: record.subject } : {}),
    ...(typeof record.idToken === "string" && record.idToken ? { idToken: record.idToken } : {}),
  };
}

function normalizeCredential(raw: unknown): SiwcCredentialRecord | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const required = ["clientId", "subject", "idToken", "accessToken", "refreshToken"] as const;
  if (required.some((key) => typeof record[key] !== "string" || !record[key])) {
    return undefined;
  }
  return {
    ...(typeof record.email === "string" && record.email ? { email: record.email } : {}),
    issuer: typeof record.issuer === "string" && record.issuer ? record.issuer : SIWC_ISSUER,
    subject: record.subject as string,
    clientId: record.clientId as string,
    idToken: record.idToken as string,
    accessToken: record.accessToken as string,
    refreshToken: record.refreshToken as string,
    tokenType: typeof record.tokenType === "string" ? record.tokenType : "Bearer",
    expiresIn: typeof record.expiresIn === "number" ? record.expiresIn : 3600,
    expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : 0,
    ...(typeof record.earliestRefreshAt === "number"
      ? { earliestRefreshAt: record.earliestRefreshAt }
      : {}),
    scopes: Array.isArray(record.scopes)
      ? record.scopes.filter((item): item is string => typeof item === "string")
      : [],
    planEnabled: record.planEnabled === true,
    savedAt: typeof record.savedAt === "string" ? record.savedAt : new Date(0).toISOString(),
  };
}

/** SIWC 凭据的持久化存储接口：宿主可注入统一 settings.json 适配器，测试/独立使用可用文件实现 */
export interface SiwcCredentialStorage {
  read(): Promise<SiwcStoreData | undefined>;
  write(data: SiwcStoreData): Promise<void>;
}

/** 把任意持久化结构归一化为 SiwcStoreData；损坏或空数据返回 undefined（按未登录处理） */
export function normalizeSiwcStoreData(raw: unknown): SiwcStoreData | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const parsed = raw as Record<string, unknown>;
  const extAgentHostId = typeof parsed.extAgentHostId === "string" ? parsed.extAgentHostId : "";
  const registration = normalizeRegistration(parsed.registration);
  const credential = normalizeCredential(parsed.credential);
  if (!extAgentHostId && !registration && !credential) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    extAgentHostId,
    ...(registration ? { registration } : {}),
    ...(credential ? { credential } : {}),
  };
}

/**
 * SIWC 凭据文件存储：单文件保存 host id、账号注册信息与 token 集合。
 * 原子写入并尽量限制为仅当前用户可读写（0600）。
 */
export class SiwcCredentialStore implements SiwcCredentialStorage {
  constructor(readonly filePath: string) {}

  async read(): Promise<SiwcStoreData | undefined> {
    let text: string;
    try {
      text = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw new SiwcAuthError(
        `读取 ChatGPT 凭据失败：${error instanceof Error ? error.message : String(error)}`,
        "storage",
      );
    }
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      return normalizeSiwcStoreData(parsed);
    } catch {
      // 损坏文件按未登录处理，登录时会重新覆盖
      return undefined;
    }
  }

  async write(data: SiwcStoreData): Promise<void> {
    const temp = `${this.filePath}.tmp-${crypto.randomBytes(6).toString("hex")}`;
    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, {
        encoding: "utf8",
        mode: FILE_MODE,
      });
      await fs.rename(temp, this.filePath);
      if (process.platform !== "win32") {
        await fs.chmod(this.filePath, FILE_MODE).catch(() => undefined);
      }
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw new SiwcAuthError(
        `写入 ChatGPT 凭据失败：${error instanceof Error ? error.message : String(error)}`,
        "storage",
      );
    }
  }
}
