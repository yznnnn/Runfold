import * as fs from "node:fs/promises";
import * as path from "node:path";

/** SenseVoiceSmall int8 模型目录与文件约定（本地离线推理，不调用任何云端接口） */
export const SPEECH_MODEL_ID = "sense-voice-int8";
export const SPEECH_MODEL_FILE = "model.int8.onnx";
export const SPEECH_TOKENS_FILE = "tokens.txt";

/** 模型文件最小体积门槛：只做目录有效性判断，下载校验使用精确大小与哈希 */
const MIN_MODEL_FILE_BYTES = 1024 * 1024;
const MIN_TOKENS_FILE_BYTES = 64;

export interface SpeechModelPaths {
  modelPath: string;
  tokensPath: string;
}

/** 默认模型目录：<globalStorage>/resources/speech-models/sense-voice-int8 */
export function defaultSpeechModelDir(globalStorageDir: string): string {
  return path.join(globalStorageDir, "resources", "speech-models", SPEECH_MODEL_ID);
}

export function speechModelPaths(modelDir: string): SpeechModelPaths {
  return {
    modelPath: path.join(modelDir, SPEECH_MODEL_FILE),
    tokensPath: path.join(modelDir, SPEECH_TOKENS_FILE),
  };
}

/** 判断目录下是否存在可用的 SenseVoice 模型文件（外部手动放置的模型也按同一约定识别） */
export async function isSpeechModelInstalled(modelDir: string): Promise<boolean> {
  const { modelPath, tokensPath } = speechModelPaths(modelDir);
  try {
    const [modelStat, tokensStat] = await Promise.all([fs.stat(modelPath), fs.stat(tokensPath)]);
    return (
      modelStat.isFile() &&
      modelStat.size > MIN_MODEL_FILE_BYTES &&
      tokensStat.isFile() &&
      tokensStat.size > MIN_TOKENS_FILE_BYTES
    );
  } catch {
    return false;
  }
}
