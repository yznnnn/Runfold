/** 模型来源预设 id，由 @runfold/llm 的厂商预设表解析；内核不维护厂商枚举 */
export type AgentProvider = string;

export type SearchProviderId = "off" | "deepseek";

/** 模型可调参数键（具体支持项由模型元数据决定） */
export type ModelParamKey =
  | "reasoningEffort"
  | "temperature"
  | "topP"
  | "maxOutputTokens"
  | "verbosity"
  | "serviceTier"
  | "thinkingBudgetTokens";

export type ModelParamValue = string | number;
export type ModelParams = Partial<Record<ModelParamKey, ModelParamValue>>;

export interface AgentConfig {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  searchProvider: SearchProviderId;
  /** 当前模型是否支持图片输入（视觉）；关闭时图片会被省略并替换为文本占位 */
  supportsVision: boolean;
  /** 模型上下文窗口大小（tokens），用于上下文预算与历史裁剪 */
  contextWindow: number;
  /** 该模型的生成参数覆盖值；缺省项不发送给上游 */
  params?: ModelParams;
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

/** XLSX 表格选区上下文（工作表 + A1 区域） */
export interface XlsxRangeContextItem {
  kind: "xlsx-range";
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
  /** 工作表名称 */
  sheet: string;
  /** A1 区域，如 E8:G10 或单格 B2 */
  range: string;
  /** 可选的内容预览 */
  preview?: string;
}

/** DOCX 文档选区上下文（段落锚点 + 选中文本摘录） */
export interface DocxSelectionContextItem {
  kind: "docx-selection";
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
  /** 段落稳定 ID（引擎 paraId） */
  paraId: string;
  /** 段落所属 story（body / 表格单元格等，可选） */
  story?: string;
  /** 跨段选区的结束段落 ID（与 paraId 相同时可省略） */
  endParaId?: string;
  /** 段落序号（从 1 开始，可选） */
  paragraph?: number;
  /** 选区结束段落序号（从 1 开始，跨段选区时提供） */
  paragraphEnd?: number;
  /** 选区起始字符偏移（0 开始，含；位于 paraId 段落内） */
  charStart?: number;
  /** 选区结束字符偏移（0 开始，不含；跨段选区时位于 endParaId 段落内） */
  charEnd?: number;
  /** 选中的文本摘录 */
  quote?: string;
}

/** PPTX 幻灯片选区上下文（页码 + 选中元素） */
export interface PptxSelectionContextItem {
  kind: "pptx-selection";
  /** 工作区相对路径，使用 / 分隔 */
  path: string;
  /** 幻灯片页码（从 1 开始） */
  slide: number;
  /** 选中的元素类型 */
  target?: "slide" | "shape" | "text";
  /** 幻灯片会话内 ID（用于定位回跳） */
  slideId?: string;
  /** 形状 ID（可选） */
  shapeId?: string;
  /** 文本 story ID（可选） */
  storyId?: string;
  /** 文本选区偏移（UTF-16，可选） */
  anchor?: number;
  focus?: number;
  /** 形状名称（引擎 snapshot 中的可读名称，可选） */
  shapeName?: string;
  /** 选中的文本摘录 */
  quote?: string;
}

export type OfficeContextItem =
  | XlsxRangeContextItem
  | DocxSelectionContextItem
  | PptxSelectionContextItem;

export type ChatContextItem =
  | FileContextItem
  | SelectionContextItem
  | OfficeContextItem;

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: ImageAttachment[];
  /** assistant 的思考内容（DeepSeek reasoning_content），带工具调用时需原样回传 */
  reasoning?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  /**
   * 内部合成消息标记：工具返回图片时追加的 user 消息，不属于用户新回合。
   * 上下文按回合裁剪时据此避免把合成消息误判为回合起点。
   */
  synthetic?: "tool_image";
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
}

/** 会话级权限挡位：保守（逐次确认）、AI 判断（由评审模型决定是否询问）、自由（全部放行） */
export type PermissionMode = "conservative" | "ai" | "free";

export type PermissionDecision = "allow" | "ask" | "deny";

/** 权限判定来源：只读放行、挡位直接决定、AI 评审、失败回退或规则 */
export type PermissionSource = "readonly" | "mode" | "judge" | "fallback" | "rule";

export type ToolRiskLevel = "read" | "ask";

export type ToolEffectKind =
  | "read"
  | "write"
  | "exec"
  | "network"
  | "browser"
  | "office"
  | "mcp"
  | "other";

/** 工具的风险分级元数据：扩展侧权限模块据此决定是否进入询问/评审 */
export interface ToolPermissionMeta {
  risk: ToolRiskLevel;
  kind: ToolEffectKind;
}

/** 宿主在工具执行前收到的权限判定请求 */
export interface PermissionRequest {
  id: string;
  toolName: string;
  arguments: Record<string, unknown>;
  summary: string;
  preview?: string;
}

export interface PermissionResolution {
  decision: PermissionDecision;
  source: PermissionSource;
  reason?: string;
  /** AI 评审的耗时与 token 用量，用于日志与成本观察 */
  meta?: {
    elapsedMs?: number;
    promptTokens?: number;
    completionTokens?: number;
  };
}

export interface ApprovalRequest extends PermissionRequest {
  /** 触发本次询问的原因（如 AI 判断依据或回退说明） */
  reason?: string;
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
  /** 是否因用户中止而被主动终止 */
  cancelled?: boolean;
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
  runCommand(
    command: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<CommandResult>;
  searchFiles(options: SearchFilesOptions): Promise<SearchFilesResult>;
  /** 执行前的权限判定；由运行层根据权限挡位、工具风险与 AI 评审给出 allow / ask / deny */
  authorize(request: PermissionRequest, options?: { signal?: AbortSignal }): Promise<PermissionResolution>;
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

/**
 * Turn / Step 事件流：一次 send() 对应一个 turn；assistant_start 开启一个 step，
 * reasoning/text/tool 事件属于当前 step；done/aborted/error 结束当前 turn。
 */
export type AgentEvent =
  | { type: "assistant_start"; step: number }
  | { type: "reasoning_delta"; delta: string }
  | { type: "text_delta"; delta: string }
  | { type: "step_usage"; usage: TokenUsage }
  | {
      type: "tool_start";
      call: ToolCall;
      /** 自动放行时的判定来源与理由（如 AI 判断允许），供界面标注 */
      permission?: { source: PermissionSource; reason?: string };
    }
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
  | { type: "done"; finishReason: "completed"; meta?: TurnMeta }
  | { type: "aborted"; meta?: TurnMeta }
  | { type: "error"; message: string; meta?: TurnMeta };

export interface ToolContext {
  host: AgentHost;
  signal?: AbortSignal;
  /** 当前对话的历史消息快照，供工具按需读取上下文（web_fetch 用它校验 URL 白名单） */
  messages: readonly ChatMessage[];
  /** 本次工具调用的 id，用于需要与界面交互的工具（如 ask_user）关联请求 */
  callId?: string;
}

export interface ToolExecutionResult {
  ok: boolean;
  content: string;
  images?: ImageAttachment[];
}

export interface ApprovalDescription {
  summary: string;
  preview?: string;
}

export interface ToolDefinition {
  spec: ToolSpec;
  /** 可选：风险分级元数据（未声明时由权限模块按未知工具保守处理） */
  permission?: ToolPermissionMeta;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecutionResult>;
  /** 可选：生成审批卡片上的摘要与预览；未提供时循环使用通用兜底文案 */
  describeApproval?(args: Record<string, unknown>): ApprovalDescription;
}


