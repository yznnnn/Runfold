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

export const SAFE_MACHINE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SAFE_ASSET_PATTERN = /^[0-9a-f]{24}\.(png|jpg|jpeg|webp|gif)$/;

export function isSafeMachineKey(value: string): boolean {
  return SAFE_MACHINE_KEY_PATTERN.test(value);
}

export function isSafeAssetName(value: string): boolean {
  return SAFE_ASSET_PATTERN.test(value);
}

/** 校验相对路径：禁止绝对路径、反斜杠、空字节、空段与 `.`/`..` 段 */
export function isSafeRelativePath(relative: string): boolean {
  if (!relative || relative.includes("\\") || relative.includes("\0") || relative.startsWith("/")) {
    return false;
  }
  const segments = relative.split("/");
  return segments.every(
    (segment) => segment.length > 0 && segment !== "." && segment !== ".." && !segment.includes(":"),
  );
}

/** 解析相对路径到根目录内的绝对路径；越界或非法时返回 null */
export function resolveInside(root: string, relative: string): string | null {
  if (!isSafeRelativePath(relative)) {
    return null;
  }
  const base = path.resolve(root);
  const resolved = path.resolve(base, relative);
  if (resolved === base) {
    return null;
  }
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  const normalized = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const normalizedPrefix = process.platform === "win32" ? prefix.toLowerCase() : prefix;
  return normalized.startsWith(normalizedPrefix) ? resolved : null;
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
