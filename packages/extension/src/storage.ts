import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** 同目录临时文件 + rename 原子替换，避免写出半个 JSON */
export async function atomicWriteFile(
  target: string,
  data: string | Buffer,
  mode?: number,
): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${crypto.randomBytes(6).toString("hex")}`;
  try {
    if (typeof data === "string") {
      await fs.writeFile(temp, data, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
    } else {
      await fs.writeFile(temp, data, mode !== undefined ? { mode } : undefined);
    }
    await fs.rename(temp, target);
    if (mode !== undefined && process.platform !== "win32") {
      await fs.chmod(target, mode).catch(() => undefined);
    }
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function atomicWriteJson(target: string, value: unknown, mode?: number): Promise<void> {
  await atomicWriteFile(target, `${JSON.stringify(value, null, 2)}\n`, mode);
}

export type ReadJsonResult<T> =
  | { status: "missing" }
  | { status: "ok"; value: T }
  | { status: "error"; message: string };

export async function readJsonFile<T>(file: string): Promise<ReadJsonResult<T>> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "error", message: error instanceof Error ? error.message : String(error) };
  }
  try {
    return { status: "ok", value: JSON.parse(text) as T };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

export async function readJsonWithRetry<T>(
  file: string,
  log: (line: string) => void,
): Promise<ReadJsonResult<T>> {
  const first = await readJsonFile<T>(file);
  if (first.status !== "error") {
    return first;
  }
  // 写盘异常中断时可能出现短暂坏文件，重试一次再判定损坏
  await new Promise((resolve) => setTimeout(resolve, 30));
  const second = await readJsonFile<T>(file);
  if (second.status === "ok") {
    return second;
  }
  log(`[storage] 读取 JSON 失败 ${path.basename(file)}：${first.message}`);
  return first;
}

export function isSafeFileId(value: string): boolean {
  return SAFE_ID_PATTERN.test(value);
}

/** 按工作区路径生成稳定的会话目录名：<目录名>-<哈希前 8 位> */
export function workspaceKey(workspaceRoot: string | undefined): string {
  if (!workspaceRoot || !workspaceRoot.trim()) {
    return "no-workspace";
  }
  const resolved = path.resolve(workspaceRoot);
  const normalized = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  const base =
    path
      .basename(resolved)
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .toLowerCase()
      .slice(0, 32) || "workspace";
  return `${base}-${hash}`;
}
