import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SpeechLanguage, SpeechStatusInfo } from "@runfold/protocol";
import type { ConfigStore } from "../config-store.ts";
import {
  downloadSpeechModelFiles,
  SPEECH_MODEL_TOTAL_BYTES,
  type SpeechDownloadProgress,
} from "@runfold/storage";
import { defaultSpeechModelDir, isSpeechModelInstalled, speechModelPaths } from "@runfold/storage";
import { SpeechWorkerClient } from "./worker-client.ts";

const SUPPORTED_LANGUAGES: readonly SpeechLanguage[] = ["auto", "zh", "en"];
const MAX_PCM_BASE64_LENGTH = 48 * 1024 * 1024;
const NUM_THREADS = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)));

export interface SpeechServiceOptions {
  /** 扩展 globalStorage 目录 */
  dataDir: string;
  /** 扩展 dist 目录（含 speech-worker.js 与 node_modules 原生引擎） */
  distDir: string;
  configStore: ConfigStore;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** 客户端模式：解析中心服务器资源下载用的 fetch；返回 null 时回退上游地址 */
  resolveDownloadFetch?: () => Promise<typeof fetch | null>;
  chooseDirectory?: () => Promise<string | undefined>;
  onStatusChange?: (status: SpeechStatusInfo) => void;
}

interface ActiveDownload {
  controller: AbortController;
  receivedBytes: number;
  totalBytes: number;
}

/**
 * 本地语音输入服务：管理 SenseVoice 模型目录/下载与常驻识别子进程，
 * 全程本地离线推理，不调用任何厂商或云端接口。
 */
export class SpeechService {
  private readonly worker: SpeechWorkerClient;
  private readonly defaultModelDir: string;
  private activeDownload?: ActiveDownload;
  private cachedStatus?: SpeechStatusInfo;
  private lastError?: string;

  constructor(private readonly options: SpeechServiceOptions) {
    this.defaultModelDir = defaultSpeechModelDir(options.dataDir);
    this.worker = new SpeechWorkerClient({
      workerPath: path.join(options.distDir, "speech-worker.js"),
      distDir: options.distDir,
      log: options.log,
    });
  }

  async getStatus(): Promise<SpeechStatusInfo> {
    const settings = await this.options.configStore.getSpeechSettings();
    const modelDir = settings.modelDir ?? this.defaultModelDir;
    const modelInstalled = await isSpeechModelInstalled(modelDir);
    const engineAvailable = this.isEngineAvailable();
    const status: SpeechStatusInfo = {
      ready: modelInstalled && engineAvailable,
      modelInstalled,
      engineAvailable,
      modelDir,
      customDir: Boolean(settings.modelDir),
      language: settings.language,
      ...(this.activeDownload
        ? {
            download: {
              receivedBytes: this.activeDownload.receivedBytes,
              totalBytes: this.activeDownload.totalBytes,
            },
          }
        : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
    this.cachedStatus = status;
    return status;
  }

  async refreshStatus(): Promise<SpeechStatusInfo> {
    const status = await this.getStatus();
    this.emit(status);
    return status;
  }

  async transcribe(input: {
    pcmBase64: string;
    sampleRate: number;
  }): Promise<{ text: string }> {
    if (
      typeof input.pcmBase64 !== "string" ||
      input.pcmBase64.length === 0 ||
      input.pcmBase64.length > MAX_PCM_BASE64_LENGTH
    ) {
      throw new Error("音频数据无效或过大");
    }
    const sampleRate =
      Number.isFinite(input.sampleRate) && input.sampleRate >= 8000 && input.sampleRate <= 48000
        ? Math.round(input.sampleRate)
        : 16000;
    const status = await this.getStatus();
    if (!status.engineAvailable) {
      const message = "本地语音引擎不可用（缺少 sherpa-onnx WASM 运行时），请重新构建并安装扩展";
      this.reportError(message);
      throw new Error(message);
    }
    if (!status.modelInstalled) {
      const message = "本地语音模型未就绪，请在 设置 → 模型 → 本地语音输入 中下载或选择模型目录";
      this.reportError(message);
      throw new Error(message);
    }
    const { modelPath, tokensPath } = speechModelPaths(status.modelDir);
    try {
      const result = await this.worker.transcribe({
        modelPath,
        tokensPath,
        language: status.language,
        numThreads: NUM_THREADS,
        sampleRate,
        pcmBase64: input.pcmBase64,
      });
      if (this.lastError) {
        this.lastError = undefined;
        void this.refreshStatus();
      }
      return { text: result.text.trim() };
    } catch (error) {
      const message = `本地语音识别失败：${error instanceof Error ? error.message : String(error)}`;
      this.reportError(message);
      throw new Error(message);
    }
  }

  /** 启动模型下载（后台进行，通过状态回调推送进度）；返回时仅表示已启动 */
  async startDownload(): Promise<SpeechStatusInfo> {
    if (this.activeDownload) {
      return this.refreshStatus();
    }
    const status = await this.getStatus();
    const targetDir = status.modelDir;
    const controller = new AbortController();
    this.activeDownload = {
      controller,
      receivedBytes: 0,
      totalBytes: SPEECH_MODEL_TOTAL_BYTES,
    };
    this.lastError = undefined;
    let downloadFetch = this.options.fetchImpl;
    if (this.options.resolveDownloadFetch) {
      try {
        downloadFetch = (await this.options.resolveDownloadFetch()) ?? downloadFetch;
      } catch (error) {
        this.options.log(
          `[speech] 解析中心服务器资源下载失败，回退上游地址：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const initial = await this.refreshStatus();
    void downloadSpeechModelFiles({
      targetDir,
      ...(downloadFetch ? { fetchImpl: downloadFetch } : {}),
      signal: controller.signal,
      log: this.options.log,
      onProgress: (progress: SpeechDownloadProgress) => {
        if (!this.activeDownload || this.activeDownload.controller !== controller) {
          return;
        }
        this.activeDownload.receivedBytes = progress.receivedBytes;
        if (!this.cachedStatus) {
          return;
        }
        this.cachedStatus = {
          ...this.cachedStatus,
          download: { receivedBytes: progress.receivedBytes, totalBytes: progress.totalBytes },
        };
        this.emit(this.cachedStatus);
      },
    }).then(
      () => {
        this.options.log(`[speech] 本地语音模型下载完成：${targetDir}`);
        if (this.activeDownload?.controller === controller) {
          this.activeDownload = undefined;
        }
        void this.refreshStatus().catch((error) => {
          this.options.log(`[speech] 刷新语音状态失败：${formatError(error)}`);
        });
      },
      (error: unknown) => {
        if (this.activeDownload?.controller === controller) {
          this.activeDownload = undefined;
        }
        if (error instanceof Error && error.name === "AbortError") {
          this.options.log("[speech] 本地语音模型下载已取消");
        } else {
          this.lastError = `模型下载失败：${formatError(error)}`;
          this.options.log(`[speech] ${this.lastError}`);
        }
        void this.refreshStatus().catch(() => undefined);
      },
    );
    return initial;
  }

  cancelDownload(): SpeechStatusInfo | undefined {
    this.activeDownload?.controller.abort();
    return this.cachedStatus;
  }

  async chooseModelDir(): Promise<SpeechStatusInfo> {
    if (!this.options.chooseDirectory) {
      return this.refreshStatus();
    }
    const picked = await this.options.chooseDirectory();
    if (!picked) {
      return this.refreshStatus();
    }
    this.lastError = undefined;
    await this.options.configStore.updateSpeechSettings({ modelDir: picked });
    this.options.log(`[speech] 已切换本地语音模型目录：${picked}`);
    return this.refreshStatus();
  }

  async resetModelDir(): Promise<SpeechStatusInfo> {
    this.lastError = undefined;
    await this.options.configStore.updateSpeechSettings({ modelDir: null });
    return this.refreshStatus();
  }

  async setLanguage(language: SpeechLanguage): Promise<SpeechStatusInfo> {
    if (!SUPPORTED_LANGUAGES.includes(language)) {
      throw new Error("不支持的语音识别语言");
    }
    this.lastError = undefined;
    await this.options.configStore.updateSpeechSettings({ language });
    return this.refreshStatus();
  }

  dispose(): void {
    this.activeDownload?.controller.abort();
    this.activeDownload = undefined;
    this.worker.stop();
  }

  private isEngineAvailable(): boolean {
    return (
      fs.existsSync(path.join(this.options.distDir, "speech-worker.js")) &&
      fs.existsSync(path.join(this.options.distDir, "node_modules", "sherpa-onnx", "package.json"))
    );
  }

  private reportError(message: string): void {
    this.lastError = message;
    void this.refreshStatus().catch(() => undefined);
  }

  private emit(status: SpeechStatusInfo): void {
    try {
      this.options.onStatusChange?.(status);
    } catch (error) {
      this.options.log(`[speech] 推送语音状态失败：${formatError(error)}`);
    }
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
