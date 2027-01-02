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

type RawMessageListener = (data: unknown) => void;

const messageListeners = new Set<RawMessageListener>();
let listeningWindow = false;

function dispatchWindowMessage(event: MessageEvent): void {
  for (const listener of [...messageListeners]) {
    listener(event.data);
  }
}

/** 全 Webview 共享同一个 window message 监听，按订阅者集合分发，避免各组件重复挂全局监听 */
function addRawMessageListener(listener: RawMessageListener): () => void {
  messageListeners.add(listener);
  if (!listeningWindow && typeof window !== "undefined") {
    window.addEventListener("message", dispatchWindowMessage);
    listeningWindow = true;
  }
  return () => {
    if (!messageListeners.delete(listener)) {
      return;
    }
    if (messageListeners.size === 0 && listeningWindow && typeof window !== "undefined") {
      window.removeEventListener("message", dispatchWindowMessage);
      listeningWindow = false;
    }
  };
}

/** 按 type 订阅宿主消息（支持单个或数组 type），回调拿到经对象守卫过滤后的 message */
export function onHostMessage<T extends { type: string } = { type: string }>(
  types: string | readonly string[],
  listener: (message: T) => void,
): () => void {
  const allowed = new Set(typeof types === "string" ? [types] : types);
  return addRawMessageListener((data) => {
    if (!data || typeof data !== "object") {
      return;
    }
    const type = (data as { type?: unknown }).type;
    if (typeof type === "string" && allowed.has(type)) {
      listener(data as T);
    }
  });
}

export interface TypedChannelApi<Command> {
  postMessage(message: Command): void;
  getState(): unknown;
  setState(state: unknown): void;
}

export interface TypedChannel<Command, Event extends { type: string }> {
  api: TypedChannelApi<Command>;
  onEvent(listener: (event: Event) => void): () => void;
  onMessage<K extends Event["type"]>(
    types: K | readonly K[],
    listener: (event: Extract<Event, { type: K }>) => void,
  ): () => void;
}

/** 创建类型化的面板通信通道：统一懒加载 UiChannel、对象守卫和消息订阅 */
export function createTypedChannel<
  Command,
  Event extends { type: string },
>(): TypedChannel<Command, Event> {
  return {
    api: {
      postMessage: (message) => getHostChannel().postMessage(message),
      getState: () => getHostChannel().getState(),
      setState: (state) => getHostChannel().setState(state),
    },
    onEvent: (listener) =>
      addRawMessageListener((data) => {
        if (data && typeof data === "object") {
          listener(data as Event);
        }
      }),
    onMessage: (types, listener) =>
      onHostMessage<Event>(types, listener as (message: Event) => void),
  };
}
