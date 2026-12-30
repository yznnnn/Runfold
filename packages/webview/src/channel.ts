/**
 * Webview 与宿主之间的最小出站通道接口。
 * 入站消息统一走标准 DOM window message 事件，宿主可通过 HTML 桥接脚本或 setHostChannel 注入通道。
 */
export interface UiChannel {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

let activeChannel: UiChannel | undefined;

/** 宿主代码或测试可在加载界面前显式注入通道（覆盖缓存实例） */
export function setHostChannel(channel: UiChannel | undefined): void {
  activeChannel = channel;
}

/**
 * 懒加载获取通道：优先取注入实例，其次取 HTML 桥接脚本挂载的 __runfoldChannel，
 * 最后回退到 VS Code 的 acquireVsCodeApi()。避免模块加载期顶层调用宿主全局函数。
 */
export function getHostChannel(): UiChannel {
  if (activeChannel) {
    return activeChannel;
  }
  const hostGlobal = globalThis as typeof globalThis & {
    __runfoldChannel?: UiChannel;
    acquireVsCodeApi?: () => UiChannel;
  };
  if (hostGlobal.__runfoldChannel) {
    activeChannel = hostGlobal.__runfoldChannel;
    return activeChannel;
  }
  if (typeof hostGlobal.acquireVsCodeApi === "function") {
    activeChannel = hostGlobal.acquireVsCodeApi();
    return activeChannel;
  }
  throw new Error("宿主未注入 Webview 通信通道（UiChannel）");
}
