import type { MediaCaptureMode } from "@runfold/protocol";
import type { CameraCaptureHandle, MediaCaptureService, VoiceCaptureHandle } from "../../media/capture-service";
import type { WebviewViewHost } from "../../webview-view-host";
import type { SessionRuntime } from "./session-runtime";

export interface SessionMediaControllerOptions {
  viewHost: WebviewViewHost;
  captureService: MediaCaptureService;
  mode: MediaCaptureMode;
  log: (line: string) => void;
}

interface SessionMediaSlot {
  /** 每次开始 / 取消语音采集递增，用于丢弃过期启动结果与异步回调 */
  voiceToken: number;
  voice?: VoiceCaptureHandle;
  cameraToken: number;
  camera?: CameraCaptureHandle;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 会话媒体采集协调器：维护每个会话的语音 / 摄像头采集会话，
 * 将扩展宿主侧无头浏览器采集结果通过 Webview 消息回发，
 * 并在取消、标签页关闭与扩展停用时释放设备。
 */
export class SessionMediaController {
  private readonly slots = new Map<string, SessionMediaSlot>();

  constructor(private readonly options: SessionMediaControllerOptions) {}

  get mode(): MediaCaptureMode {
    return this.options.mode;
  }

  async startVoice(runtime: SessionRuntime): Promise<void> {
    const slot = this.ensureSlot(runtime.sessionId);
    this.cancelVoiceInternal(slot);
    const token = slot.voiceToken;
    try {
      const handle = await this.options.captureService.startVoice();
      if (slot.voiceToken !== token) {
        await handle.cancel().catch(() => undefined);
        return;
      }
      slot.voice = handle;
      this.options.viewHost.postToRuntime(runtime, { type: "voice_capture_started" });
    } catch (error) {
      if (slot.voiceToken !== token) {
        return;
      }
      const message = errorMessage(error);
      this.options.log(`[media] 打开麦克风失败：${message}`);
      this.options.viewHost.postToRuntime(runtime, { type: "voice_capture_failed", error: message });
    }
  }

  async stopVoice(runtime: SessionRuntime, requestId: string): Promise<void> {
    const slot = this.slots.get(runtime.sessionId);
    if (!slot?.voice) {
      this.options.viewHost.postToRuntime(runtime, {
        type: "voice_capture_audio",
        requestId,
        error: "麦克风尚未开始录音，请重试",
      });
      return;
    }
    const handle = slot.voice;
    slot.voice = undefined;
    slot.voiceToken += 1;
    const token = slot.voiceToken;
    try {
      const result = await handle.stop();
      if (slot.voiceToken !== token) {
        return;
      }
      this.options.viewHost.postToRuntime(runtime, {
        type: "voice_capture_audio",
        requestId,
        pcmBase64: result.pcmBase64,
        sampleRate: result.sampleRate,
      });
    } catch (error) {
      if (slot.voiceToken !== token) {
        return;
      }
      const message = errorMessage(error);
      this.options.log(`[media] 结束录音失败：${message}`);
      this.options.viewHost.postToRuntime(runtime, {
        type: "voice_capture_audio",
        requestId,
        error: message,
      });
    }
  }

  cancelVoice(runtime: SessionRuntime): void {
    const slot = this.slots.get(runtime.sessionId);
    if (!slot) {
      return;
    }
    this.cancelVoiceInternal(slot);
  }

  async startCamera(runtime: SessionRuntime): Promise<void> {
    const slot = this.ensureSlot(runtime.sessionId);
    this.closeCameraInternal(slot);
    const token = slot.cameraToken;
    try {
      const handle = await this.options.captureService.startCamera(
        (dataUrl) => {
          if (slot.cameraToken !== token) {
            return;
          }
          this.options.viewHost.postToRuntime(runtime, { type: "camera_capture_frame", dataUrl });
        },
        (message) => {
          if (slot.cameraToken !== token) {
            return;
          }
          slot.cameraToken += 1;
          slot.camera = undefined;
          this.options.log(`[media] 摄像头预览中断：${message}`);
          this.options.viewHost.postToRuntime(runtime, { type: "camera_capture_failed", error: message });
        },
      );
      if (slot.cameraToken !== token) {
        await handle.close().catch(() => undefined);
        return;
      }
      slot.camera = handle;
      this.options.viewHost.postToRuntime(runtime, { type: "camera_capture_ready" });
    } catch (error) {
      if (slot.cameraToken !== token) {
        return;
      }
      const message = errorMessage(error);
      this.options.log(`[media] 打开摄像头失败：${message}`);
      this.options.viewHost.postToRuntime(runtime, { type: "camera_capture_failed", error: message });
    }
  }

  async captureCameraPhoto(runtime: SessionRuntime, requestId: string): Promise<void> {
    const handle = this.slots.get(runtime.sessionId)?.camera;
    if (!handle) {
      this.options.viewHost.postToRuntime(runtime, {
        type: "camera_capture_photo_result",
        requestId,
        error: "摄像头尚未就绪，请关闭后重新打开",
      });
      return;
    }
    try {
      const { dataUrl } = await handle.capture();
      this.options.viewHost.postToRuntime(runtime, {
        type: "camera_capture_photo_result",
        requestId,
        dataUrl,
      });
    } catch (error) {
      this.options.viewHost.postToRuntime(runtime, {
        type: "camera_capture_photo_result",
        requestId,
        error: errorMessage(error),
      });
    }
  }

  closeCamera(runtime: SessionRuntime): void {
    const slot = this.slots.get(runtime.sessionId);
    if (!slot) {
      return;
    }
    this.closeCameraInternal(slot);
  }

  /** 会话标签页关闭或删除时释放该会话占用的麦克风与摄像头 */
  closeSession(sessionId: string): void {
    const slot = this.slots.get(sessionId);
    if (!slot) {
      return;
    }
    this.cancelVoiceInternal(slot);
    this.closeCameraInternal(slot);
    this.slots.delete(sessionId);
  }

  dispose(): void {
    for (const sessionId of [...this.slots.keys()]) {
      this.closeSession(sessionId);
    }
  }

  private ensureSlot(sessionId: string): SessionMediaSlot {
    let slot = this.slots.get(sessionId);
    if (!slot) {
      slot = { voiceToken: 0, cameraToken: 0 };
      this.slots.set(sessionId, slot);
    }
    return slot;
  }

  private cancelVoiceInternal(slot: SessionMediaSlot): void {
    slot.voiceToken += 1;
    const handle = slot.voice;
    slot.voice = undefined;
    if (handle) {
      void handle.cancel().catch((error) => {
        this.options.log(`[media] 取消录音失败：${errorMessage(error)}`);
      });
    }
  }

  private closeCameraInternal(slot: SessionMediaSlot): void {
    slot.cameraToken += 1;
    const handle = slot.camera;
    slot.camera = undefined;
    if (handle) {
      void handle.close().catch((error) => {
        this.options.log(`[media] 关闭摄像头失败：${errorMessage(error)}`);
      });
    }
  }
}
