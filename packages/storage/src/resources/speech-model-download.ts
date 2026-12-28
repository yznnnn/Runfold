import * as crypto from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { SPEECH_MODEL_FILE, SPEECH_TOKENS_FILE } from "./speech-model-files.ts";

export interface SpeechModelFileSpec {
  name: string;
  /** 期望字节数，下载完成后校验 */
  size: number;
  /** 可选 sha256 校验（大模型文件启用） */
  sha256?: string;
  urls: readonly string[];
}

export interface SpeechDownloadProgress {
  receivedBytes: number;
  totalBytes: number;
}

export interface DownloadSpeechModelOptions {
  targetDir: string;
  files?: readonly SpeechModelFileSpec[];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (progress: SpeechDownloadProgress) => void;
  log?: (line: string) => void;
}

const SENSE_VOICE_REPO = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";
const MODEL_BASES = [
  // 社区 ModelScope 镜像，国内下载更快；下载后仍按 sha256 校验与官方文件一致
  "https://www.modelscope.cn/models/chriscrs/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/resolve/master",
  `https://huggingface.co/${SENSE_VOICE_REPO}/resolve/main`,
  `https://hf-mirror.com/${SENSE_VOICE_REPO}/resolve/main`,
];

/** SenseVoiceSmall int8 模型文件清单：大小与 sha256 来自 HuggingFace 仓库元数据 */
export const SENSE_VOICE_MODEL_FILES: readonly SpeechModelFileSpec[] = [
  {
    name: SPEECH_MODEL_FILE,
    size: 239_233_841,
    sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51",
    urls: MODEL_BASES.map((base) => `${base}/${SPEECH_MODEL_FILE}`),
  },
  {
    name: SPEECH_TOKENS_FILE,
    size: 315_894,
    sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc",
    urls: MODEL_BASES.map((base) => `${base}/${SPEECH_TOKENS_FILE}`),
  },
];

export const SPEECH_MODEL_TOTAL_BYTES = SENSE_VOICE_MODEL_FILES.reduce(
  (sum, file) => sum + file.size,
  0,
);

function createAbortError(): Error {
  const error = new Error("下载已取消");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function downloadSingleFile(
  spec: SpeechModelFileSpec,
  targetDir: string,
  result: { receivedBase: number; totalBytes: number },
  options: DownloadSpeechModelOptions,
  emitProgress: (receivedBytes: number) => void,
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const targetPath = path.join(targetDir, spec.name);
  const partPath = `${targetPath}.part`;
  let lastError: unknown;
  for (const url of spec.urls) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    const writer = fs.createWriteStream(partPath);
    try {
      const response = await fetchImpl(url, {
        redirect: "follow",
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const hash = spec.sha256 ? crypto.createHash("sha256") : undefined;
      let fileBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }
        const chunk = Buffer.from(value);
        fileBytes += chunk.byteLength;
        hash?.update(chunk);
        if (options.signal?.aborted) {
          await reader.cancel().catch(() => undefined);
          throw createAbortError();
        }
        if (!writer.write(chunk)) {
          await once(writer, "drain");
        }
        emitProgress(result.receivedBase + fileBytes);
      }
      await new Promise<void>((resolve, reject) => {
        writer.end((error?: Error | null) => (error ? reject(error) : resolve()));
      });
      if (fileBytes !== spec.size) {
        throw new Error(`文件大小不符（期望 ${spec.size}，实际 ${fileBytes}）`);
      }
      if (hash && hash.digest("hex") !== spec.sha256) {
        throw new Error("文件校验失败（sha256 不匹配）");
      }
      await fsp.rm(targetPath, { force: true });
      await fsp.rename(partPath, targetPath);
      result.receivedBase += spec.size;
      emitProgress(result.receivedBase);
      return;
    } catch (error) {
      writer.destroy();
      await fsp.rm(partPath, { force: true }).catch(() => undefined);
      if (isAbortError(error) || options.signal?.aborted) {
        throw createAbortError();
      }
      lastError = error;
      options.log?.(
        `[speech] 下载 ${spec.name} 失败（${url}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`下载 ${spec.name} 失败`);
}

/**
 * 顺序下载本地语音模型文件到目标目录：先写入 .part，校验大小/哈希后再原子改名；
 * 主地址失败时按顺序回退镜像地址，取消或失败会清理残留临时文件。
 */
export async function downloadSpeechModelFiles(
  options: DownloadSpeechModelOptions,
): Promise<void> {
  const files = options.files ?? SENSE_VOICE_MODEL_FILES;
  const total = files.reduce((sum, file) => sum + file.size, 0);
  await fsp.mkdir(options.targetDir, { recursive: true });
  const result = { receivedBase: 0, totalBytes: total };
  let lastEmit = 0;
  const emitProgress = (receivedBytes: number) => {
    if (!options.onProgress) {
      return;
    }
    const now = Date.now();
    if (receivedBytes < total && now - lastEmit < 200) {
      return;
    }
    lastEmit = now;
    options.onProgress({ receivedBytes, totalBytes: total });
  };
  emitProgress(0);
  for (const file of files) {
    await downloadSingleFile(file, options.targetDir, result, options, emitProgress);
  }
}

export { isAbortError };
