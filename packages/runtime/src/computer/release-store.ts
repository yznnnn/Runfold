import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  CUA_DRIVER_DOWNLOAD_URL,
  CUA_DRIVER_RELEASE_DIRNAME,
  CUA_DRIVER_REQUIRED_FILES,
  CUA_DRIVER_SIGNER_SUBJECT_KEYWORD,
  CUA_DRIVER_VERSION,
  CUA_DRIVER_ZIP_SHA256,
} from "./release.ts";

export type ExecFileRunner = (
  file: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

export interface DriverInstallProgress {
  phase: "check" | "bundled" | "download" | "extract" | "verify" | "ready";
  downloadedBytes?: number;
  totalBytes?: number;
  message: string;
}

export interface EnsureDriverInstalledOptions {
  globalStorageDir: string;
  bundledZipDir?: string;
  fetchImpl?: typeof fetch;
  resolveDownloadFetch?: () => Promise<typeof fetch | null>;
  onProgress?: (progress: DriverInstallProgress) => void;
  /** 测试注入：替换默认 Authenticode 校验；返回 true 表示通过 */
  verifySignature?: (exePath: string) => Promise<boolean>;
  execFileImpl?: ExecFileRunner;
  expectedSha256?: string;
  /** 在线下载整体超时（毫秒），默认 120000 */
  downloadTimeoutMs?: number;
}

export interface DriverInstallInfo {
  installed: boolean;
  installDir: string;
  driverExePath: string;
  version: string;
}

const inflightInstalls = new Map<string, Promise<string>>();
const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;

function defaultExecFileRunner(file: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: 30_000, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

async function defaultVerifySignature(exePath: string, run: ExecFileRunner): Promise<boolean> {
  const escaped = exePath.replace(/'/g, "''");
  const script =
    `$s = Get-AuthenticodeSignature -LiteralPath '${escaped}'; ` +
    `if ($s.Status -eq 'Valid' -and $s.SignerCertificate -and $s.SignerCertificate.Subject -like '*${CUA_DRIVER_SIGNER_SUBJECT_KEYWORD}*') { Write-Output 'OK' } else { Write-Output ('BAD:' + $s.Status) }`;
  try {
    const { stdout } = await run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
    return stdout.trim() === "OK";
  } catch {
    return false;
  }
}

function sha256Hex(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

async function hashFile(filePath: string): Promise<string> {
  const data = await fs.readFile(filePath);
  return sha256Hex(data);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

export function getDriverInstallDir(globalStorageDir: string): string {
  return path.join(
    globalStorageDir,
    "computer",
    "cua-driver",
    "releases",
    CUA_DRIVER_RELEASE_DIRNAME,
  );
}

export async function getDriverInstallInfo(
  globalStorageDir: string,
  expectedSha256: string = CUA_DRIVER_ZIP_SHA256,
): Promise<DriverInstallInfo> {
  const installDir = getDriverInstallDir(globalStorageDir);
  const driverExePath = path.join(installDir, "cua-driver.exe");
  const uiaExePath = path.join(installDir, "cua-driver-uia.exe");
  try {
    const marker = JSON.parse(
      await fs.readFile(path.join(installDir, ".complete.json"), "utf8"),
    ) as { version?: unknown; zipSha256?: unknown };
    const ok =
      marker.version === CUA_DRIVER_VERSION &&
      marker.zipSha256 === expectedSha256 &&
      (await pathExists(driverExePath)) &&
      (await pathExists(uiaExePath));
    return { installed: ok, installDir, driverExePath, version: CUA_DRIVER_VERSION };
  } catch {
    return { installed: false, installDir, driverExePath, version: CUA_DRIVER_VERSION };
  }
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/** 纯 Node ZIP 中央目录读取（支持 stored 0 / deflate 8，拒绝加密与 Zip64 超大项） */
function readZipEntries(buffer: Buffer): Array<ZipEntry & { data: Buffer }> {
  const minEocdOffset = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error("ZIP 文件无效：找不到中央目录结束标记");
  }
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const out: Array<ZipEntry & { data: Buffer }> = [];
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("ZIP 文件损坏：中央目录项签名不匹配");
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    offset += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) {
      continue;
    }
    if (uncompressedSize > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP 条目过大，已拒绝解压：${name}`);
    }
    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏：${name}`);
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new Error(`ZIP 条目数据越界：${name}`);
    }
    const compressed = buffer.subarray(dataStart, dataEnd);
    const data =
      method === 0
        ? Buffer.from(compressed)
        : method === 8
          ? inflateRawSync(compressed, { maxOutputLength: MAX_UNCOMPRESSED_BYTES })
          : (() => {
              throw new Error(`ZIP 使用了不支持的压缩算法 ${method}：${name}`);
            })();
    if (data.length !== uncompressedSize) {
      throw new Error(`ZIP 条目解压后长度不符：${name}`);
    }
    out.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset, data });
  }
  return out;
}

function extractRequiredFiles(zipBuffer: Buffer): Map<string, Buffer> {
  const entries = readZipEntries(zipBuffer);
  const found = new Map<string, Buffer>();
  for (const entry of entries) {
    const normalized = entry.name.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized) || normalized.split("/").includes("..")) {
      throw new Error(`ZIP 包含非法路径，已拒绝解压：${entry.name}`);
    }
    const parts = normalized.split("/");
    let targetName: string | undefined;
    if (parts.length === 1) {
      targetName = parts[0];
    } else if (parts.length === 2) {
      targetName = parts[1];
    }
    if (targetName && (CUA_DRIVER_REQUIRED_FILES as readonly string[]).includes(targetName)) {
      found.set(targetName, entry.data);
    }
  }
  for (const required of CUA_DRIVER_REQUIRED_FILES) {
    const data = found.get(required);
    if (!data || data.length === 0) {
      throw new Error(`驱动压缩包缺少必需文件或文件为空：${required}`);
    }
  }
  return found;
}

async function downloadZip(
  targetPartPath: string,
  targetFinalPath: string,
  expectedSha256: string,
  options: EnsureDriverInstalledOptions,
): Promise<string> {
  if (await pathExists(targetFinalPath)) {
    if ((await hashFile(targetFinalPath)) === expectedSha256) {
      return targetFinalPath;
    }
    await fs.rm(targetFinalPath, { force: true });
  }
  let fetchImpl = options.fetchImpl;
  if (options.resolveDownloadFetch) {
    try {
      fetchImpl = (await options.resolveDownloadFetch()) ?? fetchImpl;
    } catch {
      // 回退默认 fetchImpl / 全局 fetch
    }
  }
  const doFetch = fetchImpl ?? globalThis.fetch;
  const response = await doFetch(CUA_DRIVER_DOWNLOAD_URL, {
    headers: { "User-Agent": "runfold-computer-setup" },
    signal: AbortSignal.timeout(options.downloadTimeoutMs ?? 120_000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`下载 Cua Driver 失败：HTTP ${response.status}`);
  }
  const totalHeader = Number(response.headers.get("content-length") ?? "0");
  const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : undefined;
  await fs.mkdir(path.dirname(targetPartPath), { recursive: true });
  const chunks: Buffer[] = [];
  let downloadedBytes = 0;
  try {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const chunk = Buffer.from(value);
      chunks.push(chunk);
      downloadedBytes += chunk.length;
      options.onProgress?.({
        phase: "download",
        downloadedBytes,
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        message: `正在下载电脑控制驱动（${(downloadedBytes / 1024 / 1024).toFixed(1)} MB）`,
      });
    }
    const data = Buffer.concat(chunks);
    if (sha256Hex(data) !== expectedSha256) {
      throw new Error("下载的 Cua Driver 压缩包 SHA256 校验失败，已拒绝安装");
    }
    await fs.writeFile(targetPartPath, data);
    await fs.rm(targetFinalPath, { force: true });
    await fs.rename(targetPartPath, targetFinalPath);
    return targetFinalPath;
  } catch (error) {
    await fs.rm(targetPartPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function runEnsureDriverInstalled(
  options: EnsureDriverInstalledOptions,
  expectedSha256: string,
): Promise<string> {
  const report = (progress: DriverInstallProgress): void => options.onProgress?.(progress);
  report({ phase: "check", message: "正在检查电脑控制驱动安装状态" });
  const existing = await getDriverInstallInfo(options.globalStorageDir, expectedSha256);
  if (existing.installed) {
    return existing.driverExePath;
  }

  const cacheRoot = path.join(options.globalStorageDir, "computer", "cua-driver");
  const downloadsDir = path.join(cacheRoot, "downloads");
  const bundledZipPath = options.bundledZipDir
    ? path.join(options.bundledZipDir, "cua-driver.zip")
    : undefined;

  let zipPath: string | undefined;
  if (bundledZipPath && (await pathExists(bundledZipPath))) {
    report({ phase: "bundled", message: "正在校验扩展内嵌的电脑控制驱动离线包" });
    if ((await hashFile(bundledZipPath)) === expectedSha256) {
      zipPath = bundledZipPath;
    }
  }
  if (!zipPath) {
    const partPath = path.join(downloadsDir, `cua-driver-${CUA_DRIVER_VERSION}.zip.part`);
    const finalPath = path.join(downloadsDir, `cua-driver-${CUA_DRIVER_VERSION}.zip`);
    zipPath = await downloadZip(partPath, finalPath, expectedSha256, options);
  }

  report({ phase: "extract", message: "正在解压电脑控制驱动..." });
  const zipBuffer = await fs.readFile(zipPath);
  if (sha256Hex(zipBuffer) !== expectedSha256) {
    throw new Error("Cua Driver 压缩包 SHA256 校验失败，已拒绝安装");
  }
  const files = extractRequiredFiles(zipBuffer);
  const installDir = existing.installDir;
  const tmpDir = `${installDir}.tmp-${crypto.randomBytes(6).toString("hex")}`;
  await fs.rm(tmpDir, { recursive: true, force: true });
  await fs.mkdir(tmpDir, { recursive: true });
  try {
    for (const required of CUA_DRIVER_REQUIRED_FILES) {
      await fs.writeFile(path.join(tmpDir, required), files.get(required)!);
    }
    report({ phase: "verify", message: "正在校验驱动程序数字签名" });
    const verify =
      options.verifySignature ??
      ((exePath: string) =>
        defaultVerifySignature(exePath, options.execFileImpl ?? defaultExecFileRunner));
    for (const exeName of ["cua-driver.exe", "cua-driver-uia.exe"]) {
      if (!(await verify(path.join(tmpDir, exeName)))) {
        throw new Error(`驱动程序 Authenticode 签名校验未通过（非 Valid 或非 Cua AI, Inc. 签名）：${exeName}`);
      }
    }
    await fs.writeFile(
      path.join(tmpDir, ".complete.json"),
      `${JSON.stringify({ version: CUA_DRIVER_VERSION, zipSha256: expectedSha256, completedAt: Date.now() }, null, 2)}\n`,
      "utf8",
    );
    await fs.rm(installDir, { recursive: true, force: true });
    await fs.rename(tmpDir, installDir);
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  report({ phase: "ready", message: "电脑控制驱动已就绪" });
  return path.join(installDir, "cua-driver.exe");
}

/** 确保 Cua Driver 已解压到 globalStorage（内嵌 zip 优先、在线下载回退、并发去重） */
export function ensureDriverInstalled(options: EnsureDriverInstalledOptions): Promise<string> {
  const expectedSha256 = options.expectedSha256 ?? CUA_DRIVER_ZIP_SHA256;
  const installDir = getDriverInstallDir(options.globalStorageDir);
  const key = `${path.resolve(installDir).toLowerCase()}|${expectedSha256}`;
  const running = inflightInstalls.get(key);
  if (running) {
    return running;
  }
  const task = runEnsureDriverInstalled(options, expectedSha256).finally(() => {
    inflightInstalls.delete(key);
  });
  inflightInstalls.set(key, task);
  return task;
}
