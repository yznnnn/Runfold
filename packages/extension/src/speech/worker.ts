import * as readline from "node:readline";
import { createRequire } from "node:module";

/**
 * 本地语音识别子进程：常驻加载 sherpa-onnx WASM 运行时 + SenseVoice 模型，
 * 通过 stdin/stdout 按行 JSON 通信，避免同步推理阻塞扩展宿主主线程。
 * WASM 方案让同一份扩展产物可在 Windows / Linux / macOS 上直接运行。
 */

const requireFromHere = createRequire(__filename);

interface TranscribeRequest {
  id: number;
  type: "transcribe";
  modelPath: string;
  tokensPath: string;
  language: string;
  numThreads: number;
  sampleRate: number;
  pcmBase64: string;
}

interface TranscribeResponse {
  id: number;
  ok: boolean;
  text?: string;
  lang?: string;
  error?: string;
}

const SUPPORTED_LANGUAGES = new Set(["auto", "zh", "en", "ja", "ko", "yue"]);

let recognizer: { key: string; instance: any } | undefined;
let sherpaModule: any;

function loadSherpa(): any {
  if (!sherpaModule) {
    sherpaModule = requireFromHere("sherpa-onnx");
  }
  return sherpaModule;
}

function resolveLanguage(raw: string): string {
  return SUPPORTED_LANGUAGES.has(raw) ? raw : "auto";
}

function getRecognizer(request: TranscribeRequest): any {
  const language = resolveLanguage(request.language);
  const key = `${request.modelPath}|${request.tokensPath}|${language}`;
  if (recognizer?.key === key) {
    return recognizer.instance;
  }
  const sherpa = loadSherpa();
  const instance = sherpa.createOfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: {
        model: request.modelPath,
        language,
        useInverseTextNormalization: 1,
      },
      tokens: request.tokensPath,
      // WASM 版本为单线程运行
      numThreads: 1,
      provider: "cpu",
      debug: 0,
    },
  });
  recognizer = { key, instance };
  return instance;
}

function decodePcm16(pcmBase64: string): Float32Array {
  const pcm = Buffer.from(pcmBase64, "base64");
  const frameCount = Math.floor(pcm.byteLength / 2);
  const samples = new Float32Array(frameCount);
  for (let index = 0; index < frameCount; index += 1) {
    samples[index] = pcm.readInt16LE(index * 2) / 32768;
  }
  return samples;
}

function transcribe(request: TranscribeRequest): TranscribeResponse {
  const samples = decodePcm16(request.pcmBase64);
  if (samples.length === 0) {
    return { id: request.id, ok: true, text: "" };
  }
  const instance = getRecognizer(request);
  const stream = instance.createStream();
  try {
    stream.acceptWaveform(request.sampleRate, samples);
    instance.decode(stream);
    const result = instance.getResult(stream);
    const text = typeof result?.text === "string" ? result.text.trim() : "";
    return {
      id: request.id,
      ok: true,
      text,
      ...(typeof result?.lang === "string" && result.lang ? { lang: result.lang } : {}),
    };
  } finally {
    stream.free?.();
  }
}

function respond(response: TranscribeResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

function handleLine(line: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    process.stderr.write("[speech-worker] 忽略无法解析的消息\n");
    return;
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown }).type !== "transcribe") {
    return;
  }
  const request = parsed as TranscribeRequest;
  const id = typeof request.id === "number" ? request.id : -1;
  try {
    const response = transcribe(request);
    respond(response);
  } catch (error) {
    respond({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", handleLine);
input.on("close", () => process.exit(0));
process.on("uncaughtException", (error) => {
  process.stderr.write(`[speech-worker] 未捕获异常：${error.stack ?? error.message}\n`);
  process.exit(1);
});
