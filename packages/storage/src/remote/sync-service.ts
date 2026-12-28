import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { SettingsSnapshotSink } from "../core/types.ts";
import { SENSE_VOICE_MODEL_FILES } from "../resources/speech-model-download.ts";
import { SPEECH_MODEL_ID } from "../resources/speech-model-files.ts";
import { atomicWriteFile, isSafeRelativePath, resolveInside } from "../core/storage.ts";
import { ApiError, RunfoldApiClient, type ResourceFileInfo, type SkillFileInfo } from "./http-client.ts";

export interface SyncStatus {
  online: boolean;
  lastSyncAt?: number;
  error?: string;
}

export interface SyncRefreshResult {
  status: SyncStatus;
  settingsChanged: boolean;
  skillsChanged: boolean;
}

export interface SyncServiceOptions {
  client: RunfoldApiClient;
  settingsSink: SettingsSnapshotSink;
  skillsDir: string;
  machine: { machineKey: string; name: string; platform: string };
  log: (line: string) => void;
  /** 上游下载使用的 fetch（可能带代理）；缺省用全局 fetch */
  upstreamFetch?: typeof fetch;
}

const SPEECH_RESOURCE_PREFIX = `speech-models/${SPEECH_MODEL_ID}`;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function describeSyncError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) {
      return error.code === "timeout"
        ? "连接中心服务器超时"
        : error.message || "无法连接中心服务器";
    }
    if (error.status === 401) {
      return "访问令牌无效或缺失（401），请检查客户端访问令牌";
    }
    if (error.status === 404) {
      return `中心服务器资源不存在（404）：${error.message}`;
    }
    return `中心服务器请求失败（${error.status} ${error.code}）：${error.message}`;
  }
  return errorMessage(error);
}

interface LocalSkillFile {
  abs: string;
  size: number;
}

async function listLocalSkillFiles(root: string): Promise<Map<string, LocalSkillFile>> {
  const files = new Map<string, LocalSkillFile>();
  const walk = async (relativeDir: string): Promise<void> => {
    const dir = relativeDir ? path.join(root, relativeDir) : root;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.includes(".tmp-") || entry.name.endsWith(".part")) {
        continue;
      }
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const abs = path.join(root, relative);
      if (entry.isDirectory()) {
        await walk(relative);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      try {
        const stat = await fsp.stat(abs);
        files.set(relative, { abs, size: stat.size });
      } catch {
        // 文件在扫描过程中消失，忽略
      }
    }
  };
  await walk("");
  return files;
}

async function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function pruneEmptyDirs(root: string, dir = root): Promise<void> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await pruneEmptyDirs(root, path.join(dir, entry.name));
    }
  }
  if (dir === root) {
    return;
  }
  const remaining = await fsp.readdir(dir).catch(() => null);
  if (remaining && remaining.length === 0) {
    await fsp.rmdir(dir).catch(() => undefined);
  }
}

/**
 * 客户端连接与同步编排：settings / skills / resources 刷新、machines 注册与离线状态。
 * 只读取服务器数据写入本地缓存，不包含任何配置写回服务器的路径。
 */
export class SyncService {
  private status: SyncStatus = { online: false, error: "尚未完成首次同步" };
  private resourceFiles?: ResourceFileInfo[];
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: SyncServiceOptions) {}

  getStatus(): SyncStatus {
    return { ...this.status };
  }

  /** 客户端模式缺少服务器地址 / 令牌时标记离线原因 */
  markNotConfigured(message: string): void {
    this.status = { online: false, error: message };
  }

  isOnline(): boolean {
    return this.status.online;
  }

  getResourceFiles(): ResourceFileInfo[] {
    return this.resourceFiles ?? [];
  }

  /** 串行刷新：探测健康 → 拉取配置 → 同步技能 → 注册机器 → 获取资源清单 */
  refresh(reason: string): Promise<SyncRefreshResult> {
    const task = this.chain.then(
      () => this.performRefresh(reason),
      () => this.performRefresh(reason),
    );
    this.chain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private markOffline(error: unknown): SyncRefreshResult {
    const message = describeSyncError(error);
    this.status = {
      online: false,
      ...(this.status.lastSyncAt ? { lastSyncAt: this.status.lastSyncAt } : {}),
      error: message,
    };
    this.options.log(`[sync] 同步失败：${message}`);
    return { status: this.getStatus(), settingsChanged: false, skillsChanged: false };
  }

  private async performRefresh(reason: string): Promise<SyncRefreshResult> {
    const { client, log } = this.options;
    let settingsChanged = false;
    let skillsChanged = false;
    try {
      await client.health();
      const settings = await client.getSettings();
      await this.options.settingsSink.applyRemoteSnapshot(settings.bytes);
      settingsChanged = true;
      skillsChanged = await this.syncSkills();
    } catch (error) {
      return this.markOffline(error);
    }
    try {
      await client.putMachine(this.options.machine.machineKey, {
        name: this.options.machine.name,
        platform: this.options.machine.platform,
      });
    } catch (error) {
      log(`[sync] 注册机器信息失败（忽略）：${describeSyncError(error)}`);
    }
    try {
      const manifest = await client.getResourcesManifest();
      this.resourceFiles = manifest.files;
    } catch (error) {
      log(`[sync] 获取资源清单失败（忽略）：${describeSyncError(error)}`);
    }
    this.status = { online: true, lastSyncAt: Date.now() };
    log(
      `[sync] 刷新完成（${reason}）：配置已更新，技能${skillsChanged ? "已更新" : "无变化"}`,
    );
    return { status: this.getStatus(), settingsChanged, skillsChanged };
  }

  private async syncSkills(): Promise<boolean> {
    const { client, skillsDir, log } = this.options;
    const manifest = await client.getSkillsManifest();
    const localFiles = await listLocalSkillFiles(skillsDir);
    const expected = new Set<string>();
    let changed = false;

    for (const file of manifest.files) {
      if (!isSafeRelativePath(file.path)) {
        log(`[sync] 跳过非法技能路径：${file.path}`);
        continue;
      }
      expected.add(file.path);
      const local = localFiles.get(file.path);
      let needsDownload = !local || local.size !== file.size;
      if (!needsDownload && local) {
        try {
          needsDownload = (await sha256File(local.abs)) !== file.sha256;
        } catch {
          needsDownload = true;
        }
      }
      if (!needsDownload) {
        continue;
      }
      const downloaded = await client.getSkillFile(file.path);
      const actualSha = crypto.createHash("sha256").update(downloaded.bytes).digest("hex");
      if (actualSha !== file.sha256) {
        throw new Error(`技能文件校验失败：${file.path}`);
      }
      const target = resolveInside(skillsDir, file.path);
      if (!target) {
        throw new Error(`技能文件路径非法：${file.path}`);
      }
      await atomicWriteFile(target, downloaded.bytes, 0o600);
      changed = true;
    }

    for (const [relative, local] of localFiles) {
      if (!expected.has(relative)) {
        await fsp.rm(local.abs, { force: true });
        changed = true;
      }
    }
    if (changed) {
      await pruneEmptyDirs(skillsDir);
    }
    return changed;
  }

  /**
   * 客户端语音模型下载：服务器清单包含全部模型文件时返回一个 fetch 包装，
   * 优先从中心服务器流式下载并按 sha256 校验，服务器失败时回退上游地址。
   * 清单缺失或离线时返回 null，由语音服务走上游下载。
   */
  async createSpeechModelFetch(): Promise<typeof fetch | null> {
    const { client, log } = this.options;
    let files = this.resourceFiles;
    if (!files) {
      if (!this.status.online) {
        return null;
      }
      try {
        files = (await client.getResourcesManifest()).files;
        this.resourceFiles = files;
      } catch {
        return null;
      }
    }
    for (const spec of SENSE_VOICE_MODEL_FILES) {
      const requiredPath = `${SPEECH_RESOURCE_PREFIX}/${spec.name}`;
      if (!files.some((file) => file.path === requiredPath)) {
        return null;
      }
    }
    const upstream = this.options.upstreamFetch ?? fetch;
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const spec = SENSE_VOICE_MODEL_FILES.find((item) => item.urls.includes(url));
      if (spec) {
        const relativePath = `${SPEECH_RESOURCE_PREFIX}/${spec.name}`;
        try {
          const response = await client.fetchResource(relativePath);
          if (response.ok) {
            log(`[sync] 从中心服务器下载语音模型文件 ${spec.name}`);
            return response;
          }
          log(`[sync] 中心服务器下载 ${spec.name} 返回 ${response.status}，回退上游地址`);
        } catch (error) {
          log(`[sync] 中心服务器下载 ${spec.name} 失败，回退上游地址：${describeSyncError(error)}`);
        }
      }
      return upstream(input as RequestInfo, init);
    }) as typeof fetch;
  }
}
