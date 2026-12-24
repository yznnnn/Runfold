import type { SessionReplayEvent, SessionSummary } from "./session-log";

export type AgentProvider = "mock" | "openai";

export type SearchProviderId = "off" | "deepseek";

export interface AgentConfig {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  searchProvider: SearchProviderId;
  /** 当前模型是否支持图片输入（视觉）；关闭时图片会被省略并替换为文本占位 */
  supportsVision: boolean;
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
  /** data:image/...;base64,... 形式的内联图片（归一化后的最终发送内容） */
  dataUrl: string;
  name?: string;
  /** 归一化后的像素尺寸，用于展示与 token 估算 */
  width?: number;
  height?: number;
}

export interface FileContextItem {
  kind: "file";
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
}

export interface SelectionContextItem {
  kind: "selection";
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
  /** 选区起始行（从 1 开始，包含） */
  startLine: number;
  /** 选区结束行（从 1 开始，包含） */
  endLine: number;
}

export type ChatContextItem = FileContextItem | SelectionContextItem;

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
  [key: string]: unknown;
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

export interface ReadImageResult {
  mime: string;
  /** 原始文件字节数 */
  bytes: number;
  width?: number;
  height?: number;
  attachment: ImageAttachment;
}

export interface SearchFilesOptions {
  /** 内容正则（逐行匹配）；与 glob 至少提供一个 */
  pattern?: string;
  /** 文件路径 glob（支持 *、?、**、{a,b}；不含 / 时匹配文件名） */
  glob?: string;
  /** 搜索起始目录或文件（工作区相对路径，默认整个工作区） */
  path?: string;
  caseSensitive?: boolean;
  /** 最多返回的文件数或匹配条数 */
  maxResults?: number;
}

export interface SearchFileMatch {
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
  /** 行号（从 1 开始） */
  line: number;
  text: string;
}

export interface SearchFilesResult {
  /** 仅按 glob 列文件时返回的匹配文件路径 */
  files: string[];
  /** 内容匹配结果（提供 pattern 时返回） */
  matches: SearchFileMatch[];
  truncated: boolean;
}

export interface AgentHost {
  readonly workspaceRoot: string;
  readFile(
    path: string,
    options?: { startLine?: number; endLine?: number },
  ): Promise<{ content: string; totalLines: number; truncated: boolean }>;
  /** 读取工作区内的图片文件并归一化为可发送给模型的附件（可选能力） */
  readImage?(path: string): Promise<ReadImageResult>;
  writeFile(path: string, content: string): Promise<{ path: string; bytes: number; created: boolean }>;
  editFile(path: string, oldText: string, newText: string): Promise<{ path: string; replaced: number }>;
  runCommand(command: string, options?: { timeoutMs?: number }): Promise<CommandResult>;
  searchFiles(options: SearchFilesOptions): Promise<SearchFilesResult>;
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
      /** 工具返回的图片（如 read_file 读取图片文件） */
      images?: ImageAttachment[];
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

export interface ToolExecutionResult {
  ok: boolean;
  content: string;
  images?: ImageAttachment[];
}

export interface ToolDefinition {
  spec: ToolSpec;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecutionResult>;
}

export interface SaveConfigInput {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  apiKey?: string;
  searchProvider?: SearchProviderId;
  searchApiKey?: string;
  supportsVision?: boolean;
}

export interface SessionDetails {
  sessionId: string;
  /** 会话 JSONL 文件的绝对路径 */
  filePath: string;
  /** 会话文件是否已写入磁盘（未发言的新会话为 false） */
  exists: boolean;
}

export type SkillSource = "builtin" | "user" | "project";

export interface McpToolInfo {
  name: string;
  description: string;
  readOnly: boolean;
}

export type McpServerStatus = "disabled" | "connecting" | "connected" | "error";

export interface McpServerInfo {
  name: string;
  builtin: boolean;
  enabled: boolean;
  transport: "stdio";
  description?: string;
  status: McpServerStatus;
  error?: string;
  tools: McpToolInfo[];
}

export interface SkillInfo {
  name: string;
  description: string;
  source: SkillSource;
  enabled: boolean;
  platformSupported: boolean;
  platforms: string[];
  promptHook?: string;
  files: string[];
  error?: string;
}

export interface BrowserCapabilityInfo {
  enabled: boolean;
  available: boolean;
  browserName?: string;
  executablePath?: string;
  activeSessions: number;
  error?: string;
}

export interface CapabilitiesSnapshot {
  mcpServers: McpServerInfo[];
  mcpConfigJson: string;
  skills: SkillInfo[];
  skillDirs: string[];
  browser?: BrowserCapabilityInfo;
}

export interface SkillContentResult {
  name: string;
  content: string;
  files: string[];
}

export interface AvailableSkillInfo {
  name: string;
  description: string;
}

export type WebviewToExtensionMessage =
  | { type: "init" }
  | {
      type: "send_prompt";
      text: string;
      images?: ImageAttachment[];
      contexts?: ChatContextItem[];
    }
  | { type: "normalize_image_response"; requestId: string; image?: ImageAttachment; error?: string }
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
  | { type: "open_context"; context: ChatContextItem }
  | { type: "open_url"; url: string }
  | { type: "save_mcp_config"; configJson: string }
  | { type: "set_mcp_enabled"; name: string; enabled: boolean }
  | { type: "refresh_mcp" }
  | { type: "set_browser_enabled"; enabled: boolean }
  | { type: "set_skill_enabled"; name: string; enabled: boolean }
  | { type: "refresh_skills" }
  | { type: "read_skill"; name: string };

export type ExtensionToWebviewMessage =
  | { type: "init"; config: PublicConfig; busy: boolean; systemPrompt: string; skills?: AvailableSkillInfo[] }
  | { type: "available_skills"; skills: AvailableSkillInfo[] }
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
  | { type: "notice"; level: "info" | "error"; message: string }
  | { type: "context_added"; context: ChatContextItem }
  | { type: "capabilities_snapshot"; snapshot: CapabilitiesSnapshot }
  | { type: "skill_content"; result: SkillContentResult }
  | {
      type: "normalize_image_request";
      requestId: string;
      dataUrl: string;
      name?: string;
    };
