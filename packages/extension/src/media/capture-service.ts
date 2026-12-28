import * as http from "node:http";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { browserMissingMessage, detectBrowser } from "../browser/launcher";

export type CaptureMediaKind = "microphone" | "camera";

export interface CaptureFailure {
  ok: false;
  name?: string;
  message?: string;
}

type CaptureResult = { ok: true } | CaptureFailure;
type AudioCaptureResult = { ok: true; pcmBase64: string; sampleRate: number } | CaptureFailure;
type FrameCaptureResult = { ok: true; dataUrl: string } | CaptureFailure;

interface CapturePageApi {
  startAudio(): Promise<CaptureResult>;
  stopAudio(): Promise<AudioCaptureResult>;
  cancelAudio(): Promise<void>;
  startVideo(): Promise<CaptureResult>;
  grabVideo(quality: number, maxWidth: number): FrameCaptureResult;
  stopVideo(): Promise<void>;
}

declare global {
  interface Window {
    __runfold: CapturePageApi;
  }
}

export interface VoiceCaptureHandle {
  stop(): Promise<{ pcmBase64: string; sampleRate: number }>;
  cancel(): Promise<void>;
}

export interface CameraCaptureHandle {
  capture(): Promise<{ dataUrl: string }>;
  close(): Promise<void>;
}

const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 15_000;
const CANCEL_TIMEOUT_MS = 3_000;
const FRAME_INTERVAL_MS = 150;
const PREVIEW_MAX_WIDTH = 640;
const PREVIEW_QUALITY = 0.62;
const PHOTO_MAX_WIDTH = 1280;
const PHOTO_QUALITY = 0.92;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function timeoutError(message: string): Error {
  const error = new Error(message);
  error.name = "TimeoutError";
  return error;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/** 无头浏览器内 getUserMedia 失败时，转换为可操作的中文提示 */
export function describeCaptureError(kind: CaptureMediaKind, failure: { name?: string; message?: string }): string {
  const label = kind === "microphone" ? "麦克风" : "摄像头";
  switch (failure.name) {
    case "NotAllowedError":
    case "SecurityError":
    case "PermissionDeniedError":
      return `${label}权限被拒绝。请检查系统隐私设置中是否允许桌面应用访问${label}后重试`;
    case "NotFoundError":
    case "DevicesNotFoundError":
      return `未检测到可用的${label}。请确认设备已连接并启用后重试`;
    case "NotReadableError":
    case "TrackStartError":
      return `${label}被其他程序占用或无法启动`;
    case "OverconstrainedError":
      return kind === "microphone"
        ? "当前麦克风不支持请求的音频参数，请检查麦克风设备后重试"
        : "未检测到可用的摄像头。请确认设备已连接并启用后重试";
    case "NotSupportedError":
      return `当前环境不支持${label}访问`;
    case "EmptyRecordingError":
      return failure.message || "没有录到音频，请重试";
    case "EncodingError":
      return "音频解码失败，请重试";
    case "InvalidStateError":
    case "NotReadyError":
      return failure.message ? `打开${label}失败：${failure.message}` : `打开${label}失败`;
    case "TimeoutError":
      return failure.message || `等待${label}就绪超时，请检查设备与系统权限后重试`;
    default:
      return failure.message ? `打开${label}失败：${failure.message}` : `打开${label}失败`;
  }
}

/**
 * 桌面端 VS Code 的 webview 被 Electron 主进程拒绝媒体权限（camera / microphone），
 * 这里用系统无头浏览器 + 本地回环页面显式授予权限后采集：
 * 麦克风录制音频 Blob，摄像头按需抓帧与拍照，设备用完立即停止轨道并关闭浏览器。
 */
export class MediaCaptureService {
  private server?: http.Server;
  private serverPort?: number;
  private serverPromise?: Promise<number>;
  private readonly openedPages = new Set<{ close(): Promise<void> }>();

  constructor(private readonly options: { log: (line: string) => void }) {}

  async startVoice(): Promise<VoiceCaptureHandle> {
    const opened = await this.openPage("microphone");
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      await opened.close();
    };
    try {
      const result = await withTimeout(
        opened.page.evaluate(() => window.__runfold.startAudio()),
        START_TIMEOUT_MS,
        "等待麦克风就绪超时，请检查麦克风设备与系统权限后重试",
      );
      if (!result.ok) {
        throw new Error(describeCaptureError("microphone", result));
      }
    } catch (error) {
      await close();
      throw error;
    }
    return {
      stop: async () => {
        try {
          const result = await withTimeout(
            opened.page.evaluate(() => window.__runfold.stopAudio()),
            STOP_TIMEOUT_MS,
            "结束录音超时，请重试",
          );
          if (!result.ok) {
            throw new Error(describeCaptureError("microphone", result));
          }
          return { pcmBase64: result.pcmBase64, sampleRate: result.sampleRate };
        } finally {
          await close();
        }
      },
      cancel: async () => {
        try {
          await withTimeout(
            opened.page.evaluate(() => window.__runfold.cancelAudio()),
            CANCEL_TIMEOUT_MS,
            "取消录音超时",
          );
        } catch {
          // 取消时忽略页面异常，直接关闭浏览器释放设备
        }
        await close();
      },
    };
  }

  async startCamera(
    onFrame: (dataUrl: string) => void,
    onError: (message: string) => void,
  ): Promise<CameraCaptureHandle> {
    const opened = await this.openPage("camera");
    let closed = false;
    let frameTimer: NodeJS.Timeout | undefined;
    const close = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      if (frameTimer) {
        clearTimeout(frameTimer);
        frameTimer = undefined;
      }
      try {
        await withTimeout(
          opened.page.evaluate(() => window.__runfold.stopVideo()),
          CANCEL_TIMEOUT_MS,
          "关闭摄像头超时",
        );
      } catch {
        // 忽略停止页面视频流失败，关闭浏览器同样会释放设备
      }
      await opened.close();
    };
    try {
      const result = await withTimeout(
        opened.page.evaluate(() => window.__runfold.startVideo()),
        START_TIMEOUT_MS,
        "等待摄像头就绪超时，请检查摄像头设备与系统权限后重试",
      );
      if (!result.ok) {
        throw new Error(describeCaptureError("camera", result));
      }
    } catch (error) {
      await close();
      throw error;
    }

    const tick = async (): Promise<void> => {
      if (closed) {
        return;
      }
      try {
        const result = await opened.page.evaluate(
          (options) => window.__runfold.grabVideo(options.quality, options.maxWidth),
          { quality: PREVIEW_QUALITY, maxWidth: PREVIEW_MAX_WIDTH },
        );
        if (closed) {
          return;
        }
        if (!result.ok) {
          onError(describeCaptureError("camera", result));
          await close();
          return;
        }
        onFrame(result.dataUrl);
      } catch (error) {
        if (!closed) {
          onError(`获取摄像头画面失败：${errorMessage(error)}`);
          await close();
        }
        return;
      }
      if (!closed) {
        frameTimer = setTimeout(() => void tick(), FRAME_INTERVAL_MS);
      }
    };
    void tick();

    return {
      capture: async () => {
        if (closed) {
          throw new Error("摄像头已关闭");
        }
        const result = await withTimeout(
          opened.page.evaluate(
            (options) => window.__runfold.grabVideo(options.quality, options.maxWidth),
            { quality: PHOTO_QUALITY, maxWidth: PHOTO_MAX_WIDTH },
          ),
          STOP_TIMEOUT_MS,
          "拍照超时，请重试",
        );
        if (!result.ok) {
          throw new Error(describeCaptureError("camera", result));
        }
        return { dataUrl: result.dataUrl };
      },
      close,
    };
  }

  dispose(): void {
    for (const opened of [...this.openedPages]) {
      this.openedPages.delete(opened);
      void opened.close().catch(() => undefined);
    }
    const server = this.server;
    this.server = undefined;
    this.serverPort = undefined;
    this.serverPromise = undefined;
    if (server) {
      server.close();
      server.closeAllConnections?.();
    }
  }

  private async openPage(kind: CaptureMediaKind): Promise<{
    page: Page;
    close(): Promise<void>;
  }> {
    const port = await this.ensureServer();
    const detected = detectBrowser();
    if (!detected) {
      throw new Error(browserMissingMessage());
    }
    this.options.log(
      `[media] 启动 ${detected.name} 采集${kind === "microphone" ? "麦克风" : "摄像头"}：${detected.executablePath}`,
    );
    // playwright-core 延迟加载：避免扩展宿主在模块加载期访问 navigator 触发兼容报错
    const { chromium } = await import("playwright-core");
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({
        executablePath: detected.executablePath,
        headless: true,
        timeout: 30000,
        args: [],
      });
      const context: BrowserContext = await browser.newContext();
      const origin = `http://127.0.0.1:${port}`;
      await context.grantPermissions([kind], { origin });
      const page = await context.newPage();
      await page.goto(`${origin}/capture.html`, { waitUntil: "load", timeout: 15000 });
      const opened = { close: () => browser!.close().catch(() => undefined) };
      this.openedPages.add(opened);
      return {
        page,
        close: async () => {
          this.openedPages.delete(opened);
          await opened.close();
        },
      };
    } catch (error) {
      await browser?.close().catch(() => undefined);
      throw new Error(
        `启动媒体采集环境失败：${errorMessage(error)}。请确认系统已安装 Edge 或 Chrome 后重试`,
      );
    }
  }

  private ensureServer(): Promise<number> {
    if (this.serverPort) {
      return Promise.resolve(this.serverPort);
    }
    if (!this.serverPromise) {
      this.serverPromise = this.startServer().catch((error) => {
        this.serverPromise = undefined;
        throw error;
      });
    }
    return this.serverPromise;
  }

  private startServer(): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const method = (req.method ?? "GET").toUpperCase();
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (pathname === "/favicon.ico") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (pathname !== "/capture.html" || (method !== "GET" && method !== "HEAD")) {
          res.writeHead(404);
          res.end();
          return;
        }
        const body = Buffer.from(CAPTURE_PAGE_HTML, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "Content-Length": String(body.length),
        });
        res.end(method === "HEAD" ? undefined : body);
      });
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        const address = server.address();
        const port = address && typeof address === "object" ? address.port : 0;
        if (!port) {
          server.close();
          reject(new Error("无法分配本地采集页面端口"));
          return;
        }
        this.server = server;
        this.serverPort = port;
        resolve(port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });
  }
}

const CAPTURE_PAGE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8" /><title>Runfold Media Capture</title></head>
<body>
<script>
(() => {
  let audioSession = null;
  let videoSession = null;

  function errorInfo(error) {
    return {
      ok: false,
      name: error && error.name ? String(error.name) : "Error",
      message: error && error.message ? String(error.message) : String(error),
    };
  }

  function pickRecorderMimeType() {
    if (typeof MediaRecorder === "undefined") return "";
    const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
    for (const type of candidates) {
      if (MediaRecorder.isTypeSupported(type)) return type;
    }
    return "";
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk));
    }
    return btoa(binary);
  }

  async function requestAudio() {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: { ideal: 1 },
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (error) {
      if (error && error.name === "OverconstrainedError") {
        return navigator.mediaDevices.getUserMedia({ audio: true });
      }
      throw error;
    }
  }

  function toMono16k(buffer) {
    const channels = buffer.numberOfChannels;
    const length = buffer.length;
    let mono;
    if (channels === 1) {
      mono = buffer.getChannelData(0);
    } else {
      mono = new Float32Array(length);
      for (let channel = 0; channel < channels; channel += 1) {
        const data = buffer.getChannelData(channel);
        for (let index = 0; index < length; index += 1) {
          mono[index] += data[index] / channels;
        }
      }
    }
    if (buffer.sampleRate === 16000 || mono.length === 0) return mono;
    const ratio = buffer.sampleRate / 16000;
    const outLength = Math.max(1, Math.floor(mono.length / ratio));
    const output = new Float32Array(outLength);
    for (let index = 0; index < outLength; index += 1) {
      const position = index * ratio;
      const left = Math.floor(position);
      const right = Math.min(mono.length - 1, left + 1);
      const fraction = position - left;
      output[index] = mono[left] * (1 - fraction) + mono[right] * fraction;
    }
    return output;
  }

  async function startAudio() {
    if (audioSession) return { ok: true };
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return { ok: false, name: "NotSupportedError", message: "当前环境不支持麦克风访问" };
    }
    if (typeof MediaRecorder === "undefined") {
      return { ok: false, name: "NotSupportedError", message: "当前环境不支持录音" };
    }
    try {
      const stream = await requestAudio();
      const mimeType = pickRecorderMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType: mimeType }) : new MediaRecorder(stream);
      const chunks = [];
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data);
      };
      recorder.start();
      audioSession = { stream: stream, recorder: recorder, chunks: chunks };
      return { ok: true };
    } catch (error) {
      return errorInfo(error);
    }
  }

  async function stopAudio() {
    const session = audioSession;
    audioSession = null;
    if (!session) {
      return { ok: false, name: "InvalidStateError", message: "录音尚未开始" };
    }
    const stream = session.stream;
    const recorder = session.recorder;
    const chunks = session.chunks;
    try {
      const blob = await new Promise((resolve, reject) => {
        recorder.ondataavailable = (event) => {
          if (event.data && event.data.size > 0) chunks.push(event.data);
        };
        recorder.onstop = () => {
          resolve(new Blob(chunks, { type: recorder.mimeType || (chunks[0] && chunks[0].type) || "audio/webm" }));
        };
        recorder.onerror = () => reject(new Error("录音过程发生错误"));
        if (recorder.state === "inactive") {
          resolve(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }));
        } else {
          recorder.stop();
        }
      });
      stream.getTracks().forEach((track) => track.stop());
      if (blob.size < 512) {
        return { ok: false, name: "EmptyRecordingError", message: "录音时间太短，请重试" };
      }
      // 在采集浏览器内完成 WebM/Opus 解码与 16kHz PCM 转换，避免受宿主 webview 音频解码能力差异影响
      const audioContext = new AudioContext({ sampleRate: 16000 });
      let decoded;
      try {
        decoded = await audioContext.decodeAudioData(await blob.arrayBuffer());
      } finally {
        void audioContext.close().catch(() => undefined);
      }
      const mono = toMono16k(decoded);
      if (mono.length === 0) {
        return { ok: false, name: "EmptyRecordingError", message: "没有录到音频，请重试" };
      }
      const bytes = new Uint8Array(mono.length * 2);
      const view = new DataView(bytes.buffer);
      for (let index = 0; index < mono.length; index += 1) {
        const clamped = Math.max(-1, Math.min(1, mono[index]));
        view.setInt16(index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
      }
      return { ok: true, pcmBase64: bytesToBase64(bytes), sampleRate: 16000 };
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      return errorInfo(error);
    }
  }

  async function cancelAudio() {
    const session = audioSession;
    audioSession = null;
    if (!session) return;
    try {
      if (session.recorder.state !== "inactive") {
        session.recorder.onstop = null;
        session.recorder.stop();
      }
    } catch (error) {
      // 忽略停止录制失败
    }
    session.stream.getTracks().forEach((track) => track.stop());
  }

  async function startVideo() {
    if (videoSession) return { ok: true };
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return { ok: false, name: "NotSupportedError", message: "当前环境不支持摄像头访问" };
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
        audio: false,
      });
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.srcObject = stream;
      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (callback) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          callback();
        };
        const timer = setTimeout(() => {
          finish(() => {
            const error = new Error("摄像头画面初始化超时");
            error.name = "TimeoutError";
            reject(error);
          });
        }, 8000);
        video.onloadedmetadata = () => finish(resolve);
        video.onerror = () => finish(() => reject(new Error("摄像头画面初始化失败")));
        if (video.readyState >= 1 && video.videoWidth > 0) finish(resolve);
      });
      try {
        await video.play();
      } catch (error) {
        // 无头环境自动播放可能被拒绝，已加载 metadata 即可取帧
      }
      videoSession = { stream: stream, video: video };
      return { ok: true };
    } catch (error) {
      return errorInfo(error);
    }
  }

  function grabVideo(quality, maxWidth) {
    const session = videoSession;
    if (!session) return { ok: false, name: "NotReadyError", message: "摄像头尚未就绪" };
    const video = session.video;
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) return { ok: false, name: "NotReadyError", message: "摄像头画面尚未就绪" };
    const scale = Math.min(1, maxWidth / width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (!context) return { ok: false, name: "Error", message: "无法创建画布" };
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return { ok: true, dataUrl: canvas.toDataURL("image/jpeg", quality) };
  }

  async function stopVideo() {
    const session = videoSession;
    videoSession = null;
    if (!session) return;
    session.stream.getTracks().forEach((track) => track.stop());
    session.video.srcObject = null;
  }

  window.__runfold = {
    startAudio: startAudio,
    stopAudio: stopAudio,
    cancelAudio: cancelAudio,
    startVideo: startVideo,
    grabVideo: grabVideo,
    stopVideo: stopVideo,
  };
})();
</script>
</body>
</html>`;
