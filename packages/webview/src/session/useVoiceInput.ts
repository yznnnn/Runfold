import { useCallback, useEffect, useRef, useState } from "react";
import type { ExtensionToWebviewMessage, MediaCaptureMode, SpeechStatusInfo } from "@runfold/protocol";
import { vscode } from "../vscodeApi";

export type VoiceInputState = "idle" | "starting" | "recording" | "transcribing";

export interface VoiceInputController {
  state: VoiceInputState;
  elapsedMs: number;
  toggle(): void;
  cancel(): void;
}

export interface VoiceInputOptions {
  speech: SpeechStatusInfo | null;
  /** 采集通道：桌面端 VS Code 由扩展宿主无头浏览器采集，浏览器 / code-server 由 webview 直接采集 */
  mediaCapture?: MediaCaptureMode;
  insertText(text: string): void;
  onNotice(message: string): void;
}

const MICROPHONE_AUTH_TIMEOUT_MS = 15000;
const TRANSCRIBE_TIMEOUT_MS = 180000;
const TARGET_SAMPLE_RATE = 16000;

function describeMicrophoneError(error: unknown): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
      case "SecurityError":
        return "麦克风权限被拒绝，请在浏览器地址栏的站点设置中允许访问麦克风后重试";
      case "NotFoundError":
        return "未检测到可用的麦克风。请确认电脑已连接并启用麦克风；若通过远程桌面访问，请在远程桌面客户端打开「本地资源 → 远程音频 → 设置」，勾选「录音」并选择本机麦克风，然后刷新页面重试。";
      case "OverconstrainedError":
        return "当前麦克风不支持请求的音频参数，请检查麦克风设备后重试";
      case "NotReadableError":
        return "麦克风被其他程序占用或无法启动";
    }
  }
  return error instanceof Error ? `打开麦克风失败：${error.message}` : "打开麦克风失败";
}

function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") {
    return undefined;
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type));
}

/** 多声道混合为单声道并按线性插值重采样到 16kHz（AudioContext 已按 16k 解码时直接复用） */
function toMono16k(buffer: AudioBuffer): Float32Array {
  const channels = buffer.numberOfChannels;
  const length = buffer.length;
  let mono: Float32Array;
  if (channels === 1) {
    mono = buffer.getChannelData(0);
  } else {
    mono = new Float32Array(length);
    for (let channel = 0; channel < channels; channel += 1) {
      const data = buffer.getChannelData(channel);
      for (let index = 0; index < length; index += 1) {
        mono[index] += data[index]! / channels;
      }
    }
  }
  if (buffer.sampleRate === TARGET_SAMPLE_RATE || mono.length === 0) {
    return mono;
  }
  const ratio = buffer.sampleRate / TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.floor(mono.length / ratio));
  const output = new Float32Array(outLength);
  for (let index = 0; index < outLength; index += 1) {
    const position = index * ratio;
    const left = Math.floor(position);
    const right = Math.min(mono.length - 1, left + 1);
    const fraction = position - left;
    output[index] = mono[left]! * (1 - fraction) + mono[right]! * fraction;
  }
  return output;
}

function floatToInt16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index]!));
    view.setInt16(index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  const chunkSize = 0x2000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

interface PendingTranscription {
  requestId: string;
  resolve: (result: { text?: string; error?: string }) => void;
  timer: number;
}

interface PendingStart {
  resolve: (result: { ok: boolean; error?: string }) => void;
  timer: number;
}

interface PendingAudio {
  requestId: string;
  resolve: (result: { pcmBase64?: string; sampleRate?: number; error?: string }) => void;
  timer: number;
}

function createRequestId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `voice-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * 语音输入控制器：录音 → WebAudio 解码重采样为 16kHz Int16 PCM → 交给扩展本地识别 → 插入输入框。
 * 不调用任何云端语音服务；识别结果通过 transcribe_result 消息按 requestId 关联。
 */
export function useVoiceInput(options: VoiceInputOptions): VoiceInputController {
  const [state, setState] = useState<VoiceInputState>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const stateRef = useRef<VoiceInputState>("idle");
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const tokenRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const pendingRef = useRef<PendingTranscription | null>(null);
  const pendingStartRef = useRef<PendingStart | null>(null);
  const pendingAudioRef = useRef<PendingAudio | null>(null);

  const updateState = useCallback((next: VoiceInputState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const releaseMedia = useCallback(() => {
    clearTimer();
    const recorder = recorderRef.current;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // 忽略停止失败
        }
      }
    }
    recorderRef.current = null;
    chunksRef.current = [];
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, [clearTimer]);

  const cancel = useCallback(() => {
    if (stateRef.current !== "recording" && stateRef.current !== "starting") {
      return;
    }
    tokenRef.current += 1;
    const pendingStart = pendingStartRef.current;
    if (pendingStart) {
      pendingStartRef.current = null;
      window.clearTimeout(pendingStart.timer);
      pendingStart.resolve({ ok: false, error: "已取消录音" });
    }
    if (optionsRef.current.mediaCapture === "extension") {
      vscode.postMessage({ type: "voice_capture_cancel" });
    }
    releaseMedia();
    setElapsedMs(0);
    updateState("idle");
  }, [releaseMedia, updateState]);

  // 接收扩展回发的采集状态、音频与转写结果
  useEffect(() => {
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      if (message.type === "voice_capture_started" || message.type === "voice_capture_failed") {
        const pending = pendingStartRef.current;
        if (!pending) {
          return;
        }
        pendingStartRef.current = null;
        window.clearTimeout(pending.timer);
        pending.resolve(
          message.type === "voice_capture_started"
            ? { ok: true }
            : { ok: false, error: message.error },
        );
        return;
      }
      if (message.type === "voice_capture_audio") {
        const pending = pendingAudioRef.current;
        if (!pending || pending.requestId !== message.requestId) {
          return;
        }
        pendingAudioRef.current = null;
        window.clearTimeout(pending.timer);
        pending.resolve({
          ...(typeof message.pcmBase64 === "string" ? { pcmBase64: message.pcmBase64 } : {}),
          ...(typeof message.sampleRate === "number" ? { sampleRate: message.sampleRate } : {}),
          ...(typeof message.error === "string" ? { error: message.error } : {}),
        });
        return;
      }
      if (message.type !== "transcribe_result") {
        return;
      }
      const pending = pendingRef.current;
      if (!pending || pending.requestId !== message.requestId) {
        return;
      }
      pendingRef.current = null;
      window.clearTimeout(pending.timer);
      pending.resolve({
        ...(typeof message.text === "string" ? { text: message.text } : {}),
        ...(typeof message.error === "string" ? { error: message.error } : {}),
      });
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, []);

  // 组件卸载或切换时释放麦克风与定时器
  useEffect(
    () => () => {
      tokenRef.current += 1;
      if (
        optionsRef.current.mediaCapture === "extension" &&
        (stateRef.current === "starting" || stateRef.current === "recording")
      ) {
        vscode.postMessage({ type: "voice_capture_cancel" });
      }
      releaseMedia();
      const pendingStart = pendingStartRef.current;
      if (pendingStart) {
        pendingStartRef.current = null;
        window.clearTimeout(pendingStart.timer);
        pendingStart.resolve({ ok: false, error: "已取消录音" });
      }
      const pendingAudio = pendingAudioRef.current;
      if (pendingAudio) {
        pendingAudioRef.current = null;
        window.clearTimeout(pendingAudio.timer);
      }
      const pending = pendingRef.current;
      if (pending) {
        pendingRef.current = null;
        window.clearTimeout(pending.timer);
      }
    },
    [releaseMedia],
  );

  // 录音过程中按 Esc 取消并丢弃音频
  useEffect(() => {
    if (state !== "recording" && state !== "starting") {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state, cancel]);

  const beginElapsedTimer = useCallback(() => {
    startedAtRef.current = Date.now();
    setElapsedMs(0);
    clearTimer();
    timerRef.current = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAtRef.current);
    }, 200);
  }, [clearTimer]);

  const startRecording = useCallback(async () => {
    const speech = optionsRef.current.speech;
    if (!speech?.ready) {
      if (speech && !speech.engineAvailable) {
        optionsRef.current.onNotice("本地语音引擎不可用，请重新构建并安装扩展");
      } else if (speech && !speech.modelInstalled) {
        optionsRef.current.onNotice(
          "本地语音模型未安装，请在 设置 → 模型 → 本地语音输入 中下载或选择模型目录",
        );
      } else {
        optionsRef.current.onNotice(
          "本地语音模型未就绪，请在 设置 → 模型 → 本地语音输入 中完成配置",
        );
      }
      return;
    }
    if (optionsRef.current.mediaCapture === "extension") {
      const token = (tokenRef.current += 1);
      updateState("starting");
      const resultPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
        const timer = window.setTimeout(() => {
          if (pendingStartRef.current?.timer === timer) {
            pendingStartRef.current = null;
          }
          resolve({
            ok: false,
            error: "等待麦克风就绪超时，请检查麦克风设备与系统权限后重试",
          });
        }, MICROPHONE_AUTH_TIMEOUT_MS);
        pendingStartRef.current = { resolve, timer };
      });
      vscode.postMessage({ type: "voice_capture_start" });
      const result = await resultPromise;
      if (token !== tokenRef.current) {
        return;
      }
      if (!result.ok) {
        vscode.postMessage({ type: "voice_capture_cancel" });
        updateState("idle");
        optionsRef.current.onNotice(result.error ?? "打开麦克风失败，请重试");
        return;
      }
      beginElapsedTimer();
      updateState("recording");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      optionsRef.current.onNotice("当前环境不支持麦克风访问（需要 HTTPS 或 localhost 访问）");
      return;
    }
    const token = (tokenRef.current += 1);
    updateState("starting");
    let stream: MediaStream;
    try {
      let timer = 0;
      const requestStream = async (): Promise<MediaStream> => {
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
          // 个别驱动不支持音频处理参数时退回浏览器默认音频约束
          if (error instanceof DOMException && error.name === "OverconstrainedError") {
            return navigator.mediaDevices.getUserMedia({ audio: true });
          }
          throw error;
        }
      };
      stream = await Promise.race([
        requestStream(),
        new Promise<MediaStream>((_, reject) => {
          timer = window.setTimeout(() => {
            reject(new Error("MICROPHONE_AUTH_TIMEOUT"));
          }, MICROPHONE_AUTH_TIMEOUT_MS);
        }),
      ]).finally(() => window.clearTimeout(timer));
    } catch (error) {
      if (token !== tokenRef.current) {
        return;
      }
      updateState("idle");
      if (error instanceof Error && error.message === "MICROPHONE_AUTH_TIMEOUT") {
        optionsRef.current.onNotice(
          "等待麦克风授权超时。当前浏览器环境可能不支持麦克风（如 IDE 内置浏览器），请改用 Edge 或 Chrome 等浏览器打开，或检查站点麦克风权限后重试。",
        );
      } else {
        optionsRef.current.onNotice(describeMicrophoneError(error));
      }
      return;
    }
    if (token !== tokenRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    if (typeof MediaRecorder === "undefined") {
      stream.getTracks().forEach((track) => track.stop());
      updateState("idle");
      optionsRef.current.onNotice("当前浏览器不支持录音，请更换浏览器后重试");
      return;
    }
    try {
      const mimeType = pickRecorderMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          chunks.push(event.data);
        }
      };
      chunksRef.current = chunks;
      recorderRef.current = recorder;
      streamRef.current = stream;
      recorder.start();
      beginElapsedTimer();
      updateState("recording");
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      recorderRef.current = null;
      updateState("idle");
      optionsRef.current.onNotice(`启动录音失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }, [beginElapsedTimer, updateState]);

  const submitPcmForTranscription = useCallback(
    async (pcmBase64: string, sampleRate: number, token: number): Promise<void> => {
      const requestId = createRequestId();
      const resultPromise = new Promise<{ text?: string; error?: string }>((resolve) => {
        const timer = window.setTimeout(() => {
          if (pendingRef.current?.requestId === requestId) {
            pendingRef.current = null;
          }
          resolve({ error: "本地语音识别超时，请重试" });
        }, TRANSCRIBE_TIMEOUT_MS);
        pendingRef.current = { requestId, resolve, timer };
      });
      vscode.postMessage({
        type: "transcribe_audio",
        requestId,
        pcmBase64,
        sampleRate,
      });
      const result = await resultPromise;
      if (token !== tokenRef.current) {
        return;
      }
      setElapsedMs(0);
      updateState("idle");
      if (result.error) {
        optionsRef.current.onNotice(result.error);
        return;
      }
      const text = (result.text ?? "").trim();
      if (!text) {
        optionsRef.current.onNotice("没有识别到语音内容，请靠近麦克风重试");
        return;
      }
      optionsRef.current.insertText(text);
    },
    [updateState],
  );

  const submitBlobForTranscription = useCallback(
    async (blob: Blob, token: number): Promise<void> => {
      let samples: Float32Array;
      let audioContext: AudioContext | undefined;
      try {
        audioContext = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });
        const decoded = await audioContext.decodeAudioData(await blob.arrayBuffer());
        samples = toMono16k(decoded);
      } catch (error) {
        if (token === tokenRef.current) {
          setElapsedMs(0);
          updateState("idle");
          optionsRef.current.onNotice("音频解码失败，请重试");
        }
        return;
      } finally {
        void audioContext?.close().catch(() => undefined);
      }
      if (token !== tokenRef.current) {
        return;
      }
      if (samples.length === 0) {
        setElapsedMs(0);
        updateState("idle");
        optionsRef.current.onNotice("没有录到有效音频，请重试");
        return;
      }
      await submitPcmForTranscription(floatToInt16Base64(samples), TARGET_SAMPLE_RATE, token);
    },
    [submitPcmForTranscription, updateState],
  );

  const stopAndTranscribe = useCallback(async () => {
    const token = tokenRef.current;
    if (optionsRef.current.mediaCapture === "extension") {
      clearTimer();
      updateState("transcribing");
      const requestId = createRequestId();
      const resultPromise = new Promise<{
        pcmBase64?: string;
        sampleRate?: number;
        error?: string;
      }>((resolve) => {
        const timer = window.setTimeout(() => {
          if (pendingAudioRef.current?.requestId === requestId) {
            pendingAudioRef.current = null;
          }
          resolve({ error: "结束录音超时，请重试" });
        }, MICROPHONE_AUTH_TIMEOUT_MS);
        pendingAudioRef.current = { requestId, resolve, timer };
      });
      vscode.postMessage({ type: "voice_capture_stop", requestId });
      const result = await resultPromise;
      if (token !== tokenRef.current) {
        return;
      }
      if (result.error || !result.pcmBase64) {
        setElapsedMs(0);
        updateState("idle");
        optionsRef.current.onNotice(result.error ?? "没有录到音频，请重试");
        return;
      }
      await submitPcmForTranscription(
        result.pcmBase64,
        result.sampleRate ?? TARGET_SAMPLE_RATE,
        token,
      );
      return;
    }
    const recorder = recorderRef.current;
    const stream = streamRef.current;
    const chunks = chunksRef.current;
    clearTimer();
    updateState("transcribing");
    let blob: Blob;
    try {
      blob = await new Promise<Blob>((resolve, reject) => {
        if (!recorder || recorder.state === "inactive") {
          reject(new Error("录音尚未开始或已停止"));
          return;
        }
        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) {
            chunks.push(event.data);
          }
        };
        recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }));
        recorder.onerror = () => reject(new Error("录音过程发生错误"));
        recorder.stop();
      });
    } catch (error) {
      releaseMedia();
      if (token === tokenRef.current) {
        updateState("idle");
        optionsRef.current.onNotice(
          `录音失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }
    recorderRef.current = null;
    chunksRef.current = [];
    stream?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (token !== tokenRef.current) {
      return;
    }
    if (blob.size === 0) {
      setElapsedMs(0);
      updateState("idle");
      optionsRef.current.onNotice("没有录到音频，请重试");
      return;
    }
    await submitBlobForTranscription(blob, token);
  }, [clearTimer, releaseMedia, submitBlobForTranscription, submitPcmForTranscription, updateState]);

  const toggle = useCallback(() => {
    const current = stateRef.current;
    if (current === "recording") {
      void stopAndTranscribe();
      return;
    }
    if (current === "idle") {
      void startRecording();
    }
  }, [startRecording, stopAndTranscribe]);

  return { state, elapsedMs, toggle, cancel };
}
