import { Fragment, useEffect, useReducer, useRef, useState } from "react";
import { MarkdownView } from "./MarkdownView";
import { vscode } from "./vscodeApi";
import type {
  AgentEvent,
  AgentProvider,
  ApprovalRequest,
  ExtensionToWebviewMessage,
  ImageAttachment,
  ProviderBalance,
  PublicConfig,
  SearchProviderId,
  TurnMeta,
} from "../../agent-core/src/types";

const MAX_ATTACHMENTS = 4;
const MAX_IMAGE_FILE_BYTES = 4 * 1024 * 1024;
const CAMERA_START_TIMEOUT_MS = 15000;

function readImageFile(file: File): Promise<ImageAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve({ dataUrl: reader.result, name: file.name || undefined });
      } else {
        reject(new Error("读取图片失败"));
      }
    };
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

interface UiToolCall {
  callId: string;
  name: string;
  argsText: string;
  status: "running" | "done" | "error";
  result?: string;
}

interface UiUserMessage {
  id: string;
  role: "user";
  content: string;
  images?: ImageAttachment[];
  timestamp?: number;
}

interface UiAssistantMessage {
  id: string;
  role: "assistant";
  content: string;
  toolCalls: UiToolCall[];
  streaming: boolean;
  error?: string;
  meta?: TurnMeta;
}

type UiMessage = UiUserMessage | UiAssistantMessage;

interface UiState {
  seq: number;
  messages: UiMessage[];
  activeAssistantId: string | null;
  pendingApprovals: ApprovalRequest[];
  busy: boolean;
}

type Action =
  | { type: "local_submit"; text: string; images?: ImageAttachment[]; timestamp: number }
  | { type: "local_reset" }
  | { type: "sync_busy"; busy: boolean }
  | { type: "agent_event"; event: AgentEvent }
  | { type: "approval_request"; request: ApprovalRequest }
  | { type: "approval_resolved"; requestId: string; approved: boolean };

const INITIAL_STATE: UiState = {
  seq: 0,
  messages: [],
  activeAssistantId: null,
  pendingApprovals: [],
  busy: false,
};

function loadPersistedState(): UiState {
  const saved = vscode.getState() as { seq?: unknown; messages?: unknown } | undefined;
  if (!saved || !Array.isArray(saved.messages)) {
    return INITIAL_STATE;
  }
  const messages = (saved.messages as UiMessage[]).map((message) =>
    message.role === "assistant" ? { ...message, streaming: false } : message,
  );
  return {
    ...INITIAL_STATE,
    seq: typeof saved.seq === "number" ? saved.seq : messages.length * 2,
    messages,
  };
}

function createAssistant(state: UiState): { state: UiState; id: string } {
  const seq = state.seq + 1;
  const id = `a-${seq}`;
  const message: UiAssistantMessage = {
    id,
    role: "assistant",
    content: "",
    toolCalls: [],
    streaming: true,
  };
  return {
    state: {
      ...state,
      seq,
      messages: [...state.messages, message],
      activeAssistantId: id,
      busy: true,
    },
    id,
  };
}

function ensureActive(state: UiState): { state: UiState; id: string } {
  if (state.activeAssistantId) {
    return { state, id: state.activeAssistantId };
  }
  return createAssistant(state);
}

function updateAssistant(
  state: UiState,
  id: string,
  updater: (message: UiAssistantMessage) => UiAssistantMessage,
): UiState {
  return {
    ...state,
    messages: state.messages.map((message) =>
      message.id === id && message.role === "assistant" ? updater(message) : message,
    ),
  };
}

function applyAgentEvent(state: UiState, event: AgentEvent): UiState {
  switch (event.type) {
    case "assistant_start": {
      return createAssistant(state).state;
    }
    case "text_delta": {
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) => ({
        ...message,
        content: message.content + event.delta,
        streaming: true,
      }));
    }
    case "tool_start": {
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) => {
        const card: UiToolCall = {
          callId: event.call.id,
          name: event.call.name,
          argsText: JSON.stringify(event.call.arguments, null, 2),
          status: "running",
        };
        const index = message.toolCalls.findIndex((tool) => tool.callId === event.call.id);
        const toolCalls =
          index >= 0
            ? message.toolCalls.map((tool, i) => (i === index ? card : tool))
            : [...message.toolCalls, card];
        return { ...message, toolCalls };
      });
    }
    case "tool_result": {
      const { state: next, id } = ensureActive(state);
      return updateAssistant(next, id, (message) => {
        const status: UiToolCall["status"] = event.ok ? "done" : "error";
        const index = message.toolCalls.findIndex((tool) => tool.callId === event.callId);
        const toolCalls =
          index >= 0
            ? message.toolCalls.map((tool, i) =>
                i === index ? { ...tool, status, result: event.content } : tool,
              )
            : [
                ...message.toolCalls,
                {
                  callId: event.callId,
                  name: event.name,
                  argsText: "（操作未执行）",
                  status,
                  result: event.content,
                } satisfies UiToolCall,
              ];
        return { ...message, toolCalls };
      });
    }
    case "done": {
      let next = state;
      if (state.activeAssistantId) {
        next = updateAssistant(next, state.activeAssistantId, (message) => ({
          ...message,
          streaming: false,
          ...(event.meta ? { meta: event.meta } : {}),
        }));
      }
      return { ...next, activeAssistantId: null, busy: false, pendingApprovals: [] };
    }
    case "aborted": {
      let next = state;
      if (state.activeAssistantId) {
        next = updateAssistant(next, state.activeAssistantId, (message) => ({
          ...message,
          streaming: false,
          content:
            message.content || (message.toolCalls.length > 0 ? "" : "（已停止）"),
          ...(event.meta ? { meta: event.meta } : {}),
        }));
      }
      return { ...next, activeAssistantId: null, busy: false, pendingApprovals: [] };
    }
    case "error": {
      let next = state;
      if (state.activeAssistantId) {
        next = updateAssistant(next, state.activeAssistantId, (message) => ({
          ...message,
          streaming: false,
          error: event.message,
          ...(event.meta ? { meta: event.meta } : {}),
        }));
      } else {
        const seq = state.seq + 1;
        next = {
          ...state,
          seq,
          messages: [
            ...state.messages,
            {
              id: `a-${seq}`,
              role: "assistant",
              content: "",
              toolCalls: [],
              streaming: false,
              error: event.message,
              ...(event.meta ? { meta: event.meta } : {}),
            },
          ],
        };
      }
      return { ...next, activeAssistantId: null, busy: false, pendingApprovals: [] };
    }
    default:
      return state;
  }
}

function reducer(state: UiState, action: Action): UiState {
  switch (action.type) {
    case "local_submit": {
      const seq = state.seq + 1;
      return {
        ...state,
        seq,
        messages: [
          ...state.messages,
          {
            id: `u-${seq}`,
            role: "user",
            content: action.text,
            timestamp: action.timestamp,
            ...(action.images && action.images.length > 0 ? { images: action.images } : {}),
          },
        ],
        activeAssistantId: null,
        pendingApprovals: [],
        busy: true,
      };
    }
    case "local_reset":
      return { ...INITIAL_STATE, seq: state.seq + 1 };
    case "sync_busy":
      return { ...state, busy: action.busy };
    case "approval_request":
      return {
        ...state,
        busy: true,
        pendingApprovals: [
          ...state.pendingApprovals.filter((request) => request.id !== action.request.id),
          action.request,
        ],
      };
    case "approval_resolved":
      return {
        ...state,
        pendingApprovals: state.pendingApprovals.filter(
          (request) => request.id !== action.requestId,
        ),
      };
    case "agent_event":
      return applyAgentEvent(state, action.event);
    default:
      return state;
  }
}

const TOOL_STATUS_TEXT: Record<UiToolCall["status"], string> = {
  running: "执行中...",
  done: "完成",
  error: "失败",
};

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.max(0, Math.round(ms))} ms`;
  }
  if (ms < 60000) {
    return `${(ms / 1000).toFixed(1)} s`;
  }
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

function formatTimestamp(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number, length = 2): string => String(value).padStart(length, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    `${pad(date.getMilliseconds(), 3)}`
  );
}

function configModelLabel(config: PublicConfig | null): string {
  if (!config) {
    return "";
  }
  return config.provider === "mock" ? "Mock 模型" : config.model || "(未设置模型)";
}

const CURRENCY_SYMBOLS: Record<string, string> = { CNY: "¥", USD: "$" };

function formatBalance(balance: ProviderBalance): string {
  const symbol = balance.currency
    ? (CURRENCY_SYMBOLS[balance.currency] ?? `${balance.currency} `)
    : "";
  return `${symbol}${balance.amount}`;
}

function truncateText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n...(已截断)` : text;
}

function extractSources(tool: UiToolCall): Array<{ title: string; url: string }> {
  if (tool.name !== "web_search" || tool.status !== "done" || !tool.result) {
    return [];
  }
  try {
    const parsed = JSON.parse(tool.result) as { results?: unknown };
    if (!Array.isArray(parsed.results)) {
      return [];
    }
    return parsed.results.flatMap((item) => {
      const record = item as { title?: unknown; url?: unknown };
      if (typeof record.url !== "string" || !/^https?:\/\//i.test(record.url)) {
        return [];
      }
      const title =
        typeof record.title === "string" && record.title ? record.title : record.url;
      return [{ title, url: record.url }];
    });
  } catch {
    return [];
  }
}

function ToolCard({ tool }: { tool: UiToolCall }) {
  const sources = extractSources(tool);
  return (
    <div className={`tool-card status-${tool.status}`}>
      <div className="tool-head">
        <span className="tool-name">{tool.name}</span>
        <span className="tool-status">{TOOL_STATUS_TEXT[tool.status]}</span>
      </div>
      {sources.length > 0 && (
        <div className="tool-sources">
          {sources.map((source, index) => (
            <button
              key={`${source.url}-${index}`}
              className="source-link"
              title={source.url}
              onClick={() => vscode.postMessage({ type: "open_url", url: source.url })}
            >
              {index + 1}. {source.title}
            </button>
          ))}
        </div>
      )}
      <details className="tool-details">
        <summary>参数</summary>
        <pre>{tool.argsText}</pre>
      </details>
      {tool.result !== undefined && (
        <details className="tool-details" open={tool.status === "error"}>
          <summary>结果</summary>
          <pre>{truncateText(tool.result, 4000)}</pre>
        </details>
      )}
    </div>
  );
}

function MessageView({ message }: { message: UiMessage }) {
  if (message.role === "user") {
    return (
      <div className="message user-message">
        <div className="bubble">
          {message.images && message.images.length > 0 && (
            <div className="message-images">
              {message.images.map((image, index) => (
                <img
                  key={`${image.name ?? "image"}-${index}`}
                  src={image.dataUrl}
                  alt={image.name ?? `图片 ${index + 1}`}
                />
              ))}
            </div>
          )}
          {message.content}
        </div>
        {message.timestamp !== undefined && (
          <div className="user-message-time">{formatTimestamp(message.timestamp)}</div>
        )}
      </div>
    );
  }

  return (
    <div className="message assistant-message">
      {message.content.length > 0 && (
        <div className="assistant-bubble">
          <MarkdownView content={message.content} />
          {message.streaming && <span className="cursor" />}
        </div>
      )}
      {message.streaming && message.content.length === 0 && message.toolCalls.length === 0 && (
        <div className="thinking">思考中...</div>
      )}
      {message.toolCalls.length > 0 && (
        <div className="tool-list">
          {message.toolCalls.map((tool) => (
            <ToolCard key={tool.callId} tool={tool} />
          ))}
        </div>
      )}
      {message.error && <div className="error-box">{message.error}</div>}
      {message.meta && (
        <div className="message-meta">
          <span className="message-meta-left">
            <span>{message.meta.model}</span>
            <span>·</span>
            <span>耗时 {formatDuration(message.meta.elapsedMs)}</span>
          </span>
          {message.meta.timestamp !== undefined && (
            <span className="message-meta-time">{formatTimestamp(message.meta.timestamp)}</span>
          )}
        </div>
      )}
    </div>
  );
}

function ApprovalCard({
  request,
  onRespond,
}: {
  request: ApprovalRequest;
  onRespond: (requestId: string, approved: boolean) => void;
}) {
  return (
    <div className="approval-card">
      <div className="approval-title">需要审批</div>
      <div className="approval-summary">{request.summary}</div>
      <details className="tool-details">
        <summary>查看参数</summary>
        <pre>{JSON.stringify(request.arguments, null, 2)}</pre>
      </details>
      {request.preview && <pre className="approval-preview">{request.preview}</pre>}
      <div className="approval-actions">
        <button className="btn primary" onClick={() => onRespond(request.id, true)}>
          允许
        </button>
        <button className="btn secondary" onClick={() => onRespond(request.id, false)}>
          拒绝
        </button>
      </div>
    </div>
  );
}

interface DraftConfig {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  searchProvider: SearchProviderId;
  searchApiKey: string;
  disableCopilotChat: boolean;
}

function SettingsPanel({
  draft,
  config,
  onChange,
  onSave,
}: {
  draft: DraftConfig;
  config: PublicConfig | null;
  onChange: (patch: Partial<DraftConfig>) => void;
  onSave: () => void;
}) {
  return (
    <div className="settings-panel">
      <div className="settings-title">模型设置</div>
      <label className="field">
        <span>Provider</span>
        <select
          value={draft.provider}
          onChange={(event) => onChange({ provider: event.target.value as AgentProvider })}
        >
          <option value="mock">Mock（离线演示）</option>
          <option value="openai">OpenAI 兼容接口</option>
        </select>
      </label>
      <label className="field">
        <span>Base URL</span>
        <input
          value={draft.baseUrl}
          onChange={(event) => onChange({ baseUrl: event.target.value })}
          placeholder="https://api.openai.com/v1"
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>模型</span>
        <input
          value={draft.model}
          onChange={(event) => onChange({ model: event.target.value })}
          placeholder="gpt-4o-mini"
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>API Key</span>
        <input
          type="password"
          value={draft.apiKey}
          onChange={(event) => onChange({ apiKey: event.target.value })}
          placeholder={config?.hasApiKey ? "已保存，留空保持不变" : "sk-..."}
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>联网搜索</span>
        <select
          value={draft.searchProvider}
          onChange={(event) =>
            onChange({ searchProvider: event.target.value as SearchProviderId })
          }
        >
          <option value="deepseek">DeepSeek Search API</option>
          <option value="off">关闭</option>
        </select>
      </label>
      {draft.searchProvider !== "off" && (
        <label className="field">
          <span>搜索 API Key（可选）</span>
          <input
            type="password"
            value={draft.searchApiKey}
            onChange={(event) => onChange({ searchApiKey: event.target.value })}
            placeholder={
              config?.hasSearchApiKey ? "已保存，留空保持不变" : "留空则复用上方模型 API Key"
            }
            spellCheck={false}
          />
        </label>
      )}
      <label className="checkbox-field">
        <input
          type="checkbox"
          checked={draft.disableCopilotChat}
          onChange={(event) => onChange({ disableCopilotChat: event.target.checked })}
        />
        <span>禁用 GitHub Copilot Chat（右侧仅保留 Native Agent 对话）</span>
      </label>
      <div className="settings-hint">
        Mock 模式无需 API Key，可离线验证完整 Agent 链路。OpenAI 兼容模式支持任何提供
        /chat/completions 的服务（如 OpenAI、DeepSeek、本地模型网关）。
        联网搜索通过 DeepSeek Search / Fetch API 获取实时信息，搜索词与抓取的网页地址会发送给该服务；
        未单独配置搜索 API Key 时复用上方模型 API Key。
        勾选“禁用 GitHub Copilot Chat”会关闭 VS Code 内置 AI 功能（chat.disableAIFeatures）。
      </div>
      <div className="settings-actions">
        <button className="btn primary" onClick={onSave}>
          保存
        </button>
      </div>
    </div>
  );
}

function describeCameraError(error: unknown): string {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
      case "SecurityError":
        return "摄像头权限被拒绝，请在浏览器地址栏的站点设置中允许访问摄像头后重试";
      case "NotFoundError":
      case "OverconstrainedError":
        return "未检测到可用的摄像头";
      case "NotReadableError":
        return "摄像头被其他程序占用或无法启动";
    }
  }
  return error instanceof Error ? `打开摄像头失败：${error.message}` : "打开摄像头失败";
}

function CameraCapture({
  onCapture,
  onClose,
}: {
  onCapture: (file: File) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [status, setStatus] = useState<"starting" | "ready" | "error">("starting");
  const [framesReady, setFramesReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      if (!cancelled) {
        setStatus("error");
        setError(
          "等待摄像头授权超时。当前浏览器环境可能不支持摄像头（如 IDE 内置浏览器），请改用 Edge 或 Chrome 等浏览器打开，或检查站点摄像头权限后重试。",
        );
      }
    }, CAMERA_START_TIMEOUT_MS);
    const stopStream = () => {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };

    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        window.clearTimeout(timer);
        setStatus("error");
        setError("当前环境不支持摄像头访问（需要 HTTPS 或 localhost 访问）");
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
          audio: false,
        });
        window.clearTimeout(timer);
        if (cancelled || timedOut) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          void video.play().catch(() => undefined);
        }
        setStatus("ready");
      } catch (err) {
        window.clearTimeout(timer);
        if (!cancelled && !timedOut) {
          setStatus("error");
          setError(describeCameraError(err));
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      stopStream();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const capture = () => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) {
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) {
      setStatus("error");
      setError("截图失败，请重试");
      return;
    }
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          setStatus("error");
          setError("截图失败，请重试");
          return;
        }
        onCapture(new File([blob], `camera-${Date.now()}.jpg`, { type: "image/jpeg" }));
      },
      "image/jpeg",
      0.92,
    );
  };

  return (
    <div className="camera-overlay" role="dialog" aria-modal="true" aria-label="摄像头拍照">
      <div className="camera-modal">
        <div className="camera-title">摄像头拍照</div>
        <div className="camera-preview">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            onLoadedMetadata={() => setFramesReady(true)}
          />
          {status === "starting" && <div className="camera-placeholder">正在打开摄像头…</div>}
          {status === "error" && (
            <div className="camera-placeholder camera-placeholder-error">{error}</div>
          )}
        </div>
        <div className="camera-actions">
          <button
            className="btn primary"
            onClick={capture}
            disabled={status !== "ready" || !framesReady}
          >
            截图
          </button>
          <button className="btn secondary" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

type ViewKind = "chat" | "settings";

export function App({ mode }: { mode: ViewKind }) {
  const [state, dispatch] = useReducer(reducer, undefined, loadPersistedState);
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [balance, setBalance] = useState<ProviderBalance | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [draft, setDraft] = useState<DraftConfig>({
    provider: "mock",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiKey: "",
    searchProvider: "deepseek",
    searchApiKey: "",
    disableCopilotChat: true,
  });
  const [notice, setNotice] = useState<{ level: "info" | "error"; message: string } | null>(
    null,
  );
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let pendingDelta = "";
    let frame = 0;
    const flushDeltas = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      if (!pendingDelta) {
        return;
      }
      const delta = pendingDelta;
      pendingDelta = "";
      dispatch({ type: "agent_event", event: { type: "text_delta", delta } });
    };

    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      if (message.type === "agent_event" && message.event.type === "text_delta") {
        pendingDelta += message.event.delta;
        if (!frame) {
          frame = requestAnimationFrame(flushDeltas);
        }
        return;
      }
      // 其余消息先冲刷已缓冲的流式文本，保证事件顺序
      flushDeltas();
      switch (message.type) {
        case "init": {
          setConfig(message.config);
          dispatch({ type: "sync_busy", busy: message.busy });
          break;
        }
        case "agent_event": {
          dispatch({ type: "agent_event", event: message.event });
          break;
        }
        case "approval_request": {
          dispatch({ type: "approval_request", request: message.request });
          break;
        }
        case "approval_resolved": {
          dispatch({
            type: "approval_resolved",
            requestId: message.requestId,
            approved: message.approved,
          });
          break;
        }
        case "config_saved": {
          setConfig(message.config);
          setBalance(null);
          setDraft((current) => ({ ...current, apiKey: "", searchApiKey: "" }));
          if (mode === "settings") {
            setNotice({ level: "info", message: "设置已保存" });
          }
          break;
        }
        case "balance": {
          setBalance(message.balance);
          break;
        }
        case "session_reset": {
          dispatch({ type: "local_reset" });
          setAttachments([]);
          setNotice(null);
          setCameraOpen(false);
          break;
        }
        case "notice": {
          setNotice({ level: message.level, message: message.message });
          break;
        }
      }
    };

    window.addEventListener("message", handler);
    vscode.postMessage({ type: "init" });
    return () => {
      if (frame) {
        cancelAnimationFrame(frame);
      }
      window.removeEventListener("message", handler);
    };
  }, []);

  useEffect(() => {
    if (mode === "chat") {
      vscode.setState({ seq: state.seq, messages: state.messages });
    }
  }, [mode, state.seq, state.messages]);

  useEffect(() => {
    const element = listRef.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
    }
  }, [state.messages, state.pendingApprovals]);

  useEffect(() => {
    if (mode !== "settings") {
      return;
    }
    const base = config ?? {
      provider: "mock" as AgentProvider,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      hasApiKey: false,
      searchProvider: "deepseek" as SearchProviderId,
      hasSearchApiKey: false,
      disableCopilotChat: true,
    };
    setDraft({
      provider: base.provider,
      baseUrl: base.baseUrl,
      model: base.model,
      apiKey: "",
      searchProvider: base.searchProvider,
      searchApiKey: "",
      disableCopilotChat: base.disableCopilotChat,
    });
  }, [mode, config]);

  const saveSettings = () => {
    vscode.postMessage({
      type: "save_config",
      config: {
        provider: draft.provider,
        baseUrl: draft.baseUrl,
        model: draft.model,
        apiKey: draft.apiKey.trim() || undefined,
        searchProvider: draft.searchProvider,
        searchApiKey: draft.searchApiKey.trim() || undefined,
        disableCopilotChat: draft.disableCopilotChat,
      },
    });
  };

  const addFiles = async (files: File[]) => {
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length === 0) {
      return;
    }
    const rejected: string[] = [];
    const accepted: File[] = [];
    let remaining = MAX_ATTACHMENTS - attachments.length;
    for (const file of imageFiles) {
      if (file.size > MAX_IMAGE_FILE_BYTES) {
        rejected.push(
          `${file.name || "图片"} 超过 ${Math.round(MAX_IMAGE_FILE_BYTES / 1024 / 1024)}MB 限制`,
        );
        continue;
      }
      if (remaining <= 0) {
        rejected.push(`最多添加 ${MAX_ATTACHMENTS} 张图片`);
        break;
      }
      accepted.push(file);
      remaining -= 1;
    }
    const loaded: ImageAttachment[] = [];
    for (const file of accepted) {
      try {
        loaded.push(await readImageFile(file));
      } catch {
        rejected.push(`${file.name || "图片"} 读取失败`);
      }
    }
    if (loaded.length > 0) {
      setAttachments((current) => [...current, ...loaded]);
    }
    if (rejected.length > 0) {
      setNotice({ level: "error", message: rejected[0]! });
    }
  };

  const handleCameraCapture = (file: File) => {
    setCameraOpen(false);
    void addFiles([file]);
  };

  const submit = () => {
    const text = input.trim();
    if ((!text && attachments.length === 0) || state.busy) {
      return;
    }
    const images = attachments.length > 0 ? attachments : undefined;
    dispatch({ type: "local_submit", text, images, timestamp: Date.now() });
    vscode.postMessage({ type: "send_prompt", text, images });
    setInput("");
    setAttachments([]);
  };

  const respondApproval = (requestId: string, approved: boolean) => {
    vscode.postMessage({ type: "approval_response", requestId, approved });
  };

  return (
    <div className="agent-root">
      {notice && (
        <div className={`notice notice-${notice.level}`}>
          <span>{notice.message}</span>
          <button className="notice-close" onClick={() => setNotice(null)}>
            关闭
          </button>
        </div>
      )}

      {mode === "settings" ? (
        <SettingsPanel
          draft={draft}
          config={config}
          onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
          onSave={saveSettings}
        />
      ) : (
        <>
          <div className="messages" ref={listRef}>
            {state.messages.length === 0 && (
              <div className="empty-state">
                <h3>Native Agent POC</h3>
                <p>在下方输入任务，Agent 会读取工作区、调用工具并在需要时向你申请审批。</p>
                <p>
                  默认使用 Mock 模型离线演示完整链路：read_file、write_file、edit_file、run_command。
                </p>
                <p>
                  开启联网搜索后可使用 web_search、web_fetch 获取实时信息，回答会附带来源链接。
                </p>
                <p>在左侧“设置”中可切换为 OpenAI 兼容模型并配置联网搜索。</p>
              </div>
            )}
            {state.messages.map((message, index) => (
              <Fragment key={message.id}>
                {message.role === "user" && index > 0 && (
                  <div className="turn-divider" aria-hidden="true">
                    <span className="turn-divider-line" />
                    <span className="turn-divider-dot" />
                    <span className="turn-divider-line" />
                  </div>
                )}
                <MessageView message={message} />
              </Fragment>
            ))}
          </div>

          {state.pendingApprovals.map((request) => (
            <ApprovalCard key={request.id} request={request} onRespond={respondApproval} />
          ))}

          <div
            className="composer"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              void addFiles(Array.from(event.dataTransfer.files));
            }}
          >
            {attachments.length > 0 && (
              <div className="attachment-list">
                {attachments.map((image, index) => (
                  <div className="attachment-item" key={`${image.name ?? "image"}-${index}`}>
                    <img src={image.dataUrl} alt={image.name ?? `图片 ${index + 1}`} />
                    <button
                      className="attachment-remove"
                      title="移除图片"
                      aria-label="移除图片"
                      onClick={() =>
                        setAttachments((current) => current.filter((_, i) => i !== index))
                      }
                    >
                      <svg
                        viewBox="0 0 24 24"
                        width="10"
                        height="10"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="3"
                        strokeLinecap="round"
                        aria-hidden="true"
                      >
                        <path d="M6 6l12 12M18 6L6 18" />
                      </svg>
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onPaste={(event) => {
                const files: File[] = [];
                for (const item of Array.from(event.clipboardData.items)) {
                  if (item.kind === "file" && item.type.startsWith("image/")) {
                    const file = item.getAsFile();
                    if (file) {
                      files.push(file);
                    }
                  }
                }
                if (files.length > 0) {
                  event.preventDefault();
                  void addFiles(files);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  submit();
                }
              }}
              placeholder="描述任务，可粘贴或拖入图片"
              rows={2}
            />
            <div className="composer-actions">
              <div className="composer-left">
                <button
                  className="icon-button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={state.busy || attachments.length >= MAX_ATTACHMENTS}
                  title="添加图片（也支持粘贴或拖拽）"
                  aria-label="添加图片"
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="16"
                    height="16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <rect x="3" y="3" width="18" height="18" rx="3" />
                    <circle cx="8.5" cy="8.5" r="1.5" />
                    <path d="M21 15l-5-5L5 21" />
                  </svg>
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  hidden
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    event.target.value = "";
                    void addFiles(files);
                  }}
                />
                <button
                  className="icon-button"
                  onClick={() => setCameraOpen(true)}
                  disabled={state.busy || attachments.length >= MAX_ATTACHMENTS}
                  title="拍照（摄像头）"
                  aria-label="拍照"
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="16"
                    height="16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
                    <circle cx="12" cy="13" r="3.5" />
                  </svg>
                </button>
              </div>
              <div className="composer-right">
                {balance && (
                  <>
                    <span
                      className={`composer-balance${balance.available === false ? " unavailable" : ""}`}
                      title={
                        `${balance.source ? `${balance.source} ` : ""}账户余额：` +
                        `${formatBalance(balance)}${balance.available === false ? "（不可用）" : ""}`
                      }
                    >
                      余额 {formatBalance(balance)}
                    </span>
                    {config && <span className="composer-status-sep">·</span>}
                  </>
                )}
                {config && (
                  <span className="composer-model" title={`当前模型：${configModelLabel(config)}`}>
                    {configModelLabel(config)}
                  </span>
                )}
                {state.busy && (
                  <button
                    className="icon-button"
                    onClick={() => vscode.postMessage({ type: "abort" })}
                    title="停止"
                    aria-label="停止"
                  >
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
                      <rect x="6" y="6" width="12" height="12" rx="2" />
                    </svg>
                  </button>
                )}
                <button
                  className="icon-button primary"
                  onClick={submit}
                  disabled={state.busy || (input.trim().length === 0 && attachments.length === 0)}
                  title="发送（Enter）"
                  aria-label="发送"
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="16"
                    height="16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M12 19V5" />
                    <path d="M5 12l7-7 7 7" />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {mode === "chat" && cameraOpen && (
        <CameraCapture onCapture={handleCameraCapture} onClose={() => setCameraOpen(false)} />
      )}
    </div>
  );
}
