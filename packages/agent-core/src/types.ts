import type { SessionReplayEvent, SessionSummary } from "./session-log";

export type AgentProvider = "mock" | "openai";

export type SearchProviderId = "off" | "deepseek";

export interface AgentConfig {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  searchProvider: SearchProviderId;
}

export interface PublicConfig extends AgentConfig {
  hasApiKey: boolean;
  hasSearchApiKey: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ImageAttachment {
  /** data:image/...;base64,... 形式的内联图片 */
  dataUrl: string;
  name?: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: ImageAttachment[];
  /** assistant 的思考内容（DeepSeek reasoning_content），带工具调用时需原样回传 */
  reasoning?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface JsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
  requiresApproval?: boolean;
}

export interface ApprovalRequest {
  id: string;
  toolName: string;
  arguments: Record<string, unknown>;
  summary: string;
  preview?: string;
}

export interface UserQuestionOption {
  label: string;
  description?: string;
}

export interface UserQuestion {
  /** 问题标识，在一次 ask_user 调用内唯一（q1、q2…） */
  id: string;
  /** 简短分类标签（可选） */
  header?: string;
  question: string;
  options: UserQuestionOption[];
  multiSelect?: boolean;
  /** 是否允许自由输入自定义回答，默认 true */
  allowCustom?: boolean;
}

export interface UserQuestionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export type UserQuestionStatus = "answered" | "declined" | "cancelled";

export interface UserQuestionResponse {
  status: UserQuestionStatus;
  answers?: UserQuestionAnswer[];
}

export interface UserQuestionRequest {
  /** 对应工具调用 id */
  id: string;
  questions: UserQuestion[];
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  summary: string;
  date?: string;
  siteName?: string;
}

export interface WebFetchResult {
  url: string;
  title: string;
  content: string;
  truncated: boolean;
}

export interface AgentHost {
  readonly workspaceRoot: string;
  readFile(
    path: string,
    options?: { startLine?: number; endLine?: number },
  ): Promise<{ content: string; totalLines: number; truncated: boolean }>;
  writeFile(path: string, content: string): Promise<{ path: string; bytes: number; created: boolean }>;
  editFile(path: string, oldText: string, newText: string): Promise<{ path: string; replaced: number }>;
  runCommand(command: string, options?: { timeoutMs?: number }): Promise<CommandResult>;
  webSearch(
    query: string,
    options?: { count?: number; signal?: AbortSignal },
  ): Promise<WebSearchResultItem[]>;
  webFetch(url: string, options?: { signal?: AbortSignal }): Promise<WebFetchResult>;
  approve(request: ApprovalRequest): Promise<boolean>;
  askUser(request: UserQuestionRequest): Promise<UserQuestionResponse>;
  log?(message: string): void;
}

export interface TurnMeta {
  model: string;
  elapsedMs: number;
  /** 本轮结束时的毫秒级 Unix 时间戳 */
  timestamp?: number;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
}

export interface ProviderBalance {
  /** 已格式化的余额数值（保留两位小数） */
  amount: string;
  currency?: string;
  available?: boolean;
  /** 余额来源，例如 DeepSeek */
  source?: string;
}

/**
 * Turn / Step 事件流：一次 send() 对应一个 turn；assistant_start 开启一个 step，
 * reasoning/text/tool 事件属于当前 step；done/aborted/error 结束当前 turn。
 */
export type AgentEvent =
  | { type: "assistant_start"; step: number }
  | { type: "reasoning_delta"; delta: string }
  | { type: "text_delta"; delta: string }
  | { type: "step_usage"; usage: TokenUsage }
  | { type: "tool_start"; call: ToolCall }
  | {
      type: "tool_result";
      callId: string;
      name: string;
      ok: boolean;
      content: string;
      /** 本次工具调用的参数；用于持久化未产生 tool_start 的调用（审批被拒绝、未知工具） */
      arguments?: Record<string, unknown>;
    }
  | { type: "done"; finishReason: "completed" | "max_steps"; meta?: TurnMeta }
  | { type: "aborted"; meta?: TurnMeta }
  | { type: "error"; message: string; meta?: TurnMeta };

export interface ModelRequestOptions {
  signal?: AbortSignal;
  onReasoningDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
}

export interface ModelResponse {
  text: string;
  reasoning?: string;
  usage?: TokenUsage;
  toolCalls: ToolCall[];
}

export interface ModelClient {
  complete(
    messages: ChatMessage[],
    tools: ToolSpec[],
    options: ModelRequestOptions,
  ): Promise<ModelResponse>;
}

export interface ToolContext {
  host: AgentHost;
  signal?: AbortSignal;
  /** 当前对话中出现过的 URL（已规范化），web_fetch 只允许抓取这些地址 */
  knownUrls?: string[];
  /** 本次工具调用的 id，用于需要与界面交互的工具（如 ask_user）关联请求 */
  callId?: string;
}

export interface ToolDefinition {
  spec: ToolSpec;
  execute(
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<{ ok: boolean; content: string }>;
}

export interface SaveConfigInput {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  apiKey?: string;
  searchProvider?: SearchProviderId;
  searchApiKey?: string;
}

export interface SessionDetails {
  sessionId: string;
  /** 会话 JSONL 文件的绝对路径 */
  filePath: string;
  /** 会话文件是否已写入磁盘（未发言的新会话为 false） */
  exists: boolean;
}

export type WebviewToExtensionMessage =
  | { type: "init" }
  | { type: "send_prompt"; text: string; images?: ImageAttachment[] }
  | { type: "approval_response"; requestId: string; approved: boolean }
  | { type: "answer_question"; requestId: string; response: UserQuestionResponse }
  | { type: "abort" }
  | { type: "new_session" }
  | { type: "open_session"; id: string }
  | { type: "delete_session"; id: string }
  | { type: "rename_session"; id: string; title: string }
  | { type: "get_session_details" }
  | { type: "save_config"; config: SaveConfigInput }
  | { type: "export_html"; bodyHtml: string }
  | { type: "open_url"; url: string };

export type ExtensionToWebviewMessage =
  | { type: "init"; config: PublicConfig; busy: boolean; systemPrompt: string }
  | { type: "agent_event"; event: AgentEvent }
  | { type: "approval_request"; request: ApprovalRequest }
  | { type: "approval_resolved"; requestId: string; approved: boolean }
  | { type: "config_saved"; config: PublicConfig }
  | { type: "balance"; balance: ProviderBalance | null }
  | {
      type: "session_list";
      activeId: string | null;
      openIds: string[];
      sessions: SessionSummary[];
    }
  | { type: "session_loaded"; sessionId: string | null; events: SessionReplayEvent[] }
  | { type: "session_details"; details: SessionDetails }
  | { type: "notice"; level: "info" | "error"; message: string };
