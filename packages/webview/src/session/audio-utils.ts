export const TARGET_SAMPLE_RATE = 16000;
export const MICROPHONE_AUTH_TIMEOUT_MS = 15000;
export const TRANSCRIBE_TIMEOUT_MS = 180000;

/** 兼容 AudioBuffer 的纯数据结构接口，便于在无 DOM 环境做重采样单元测试 */
export interface AudioBufferLike {
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  getChannelData(channel: number): Float32Array;
}

export function describeMicrophoneError(error: unknown): string {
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

export function pickRecorderMimeType(): string | undefined {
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

/** 多声道混合为单声道并按线性插值重采样到 16kHz（已按 16k 采样时直接复用单声道数据） */
export function toMono16k(buffer: AudioBufferLike): Float32Array {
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

/** Float32 [-1, 1] 采样量化为小端 Int16 并编码为 base64 */
export function floatToInt16Base64(samples: Float32Array): string {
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
