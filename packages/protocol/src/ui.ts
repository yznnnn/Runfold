import type {
  AgentConfig,
  AgentEvent,
  AgentProvider,
  ApprovalRequest,
  ChatContextItem,
  ImageAttachment,
  SearchProviderId,
  SessionReplayEvent,
  SessionSummary,
  UserQuestionResponse,
} from "@native-agent/agent-core";

/** 安全下发给界面的配置视图：密钥只暴露是否已设置 */
export interface PublicConfig extends AgentConfig {
  hasApiKey: boolean;
  hasSearchApiKey: boolean;
}

export interface ModelOptionInfo {
  id: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  supportsTools?: boolean;
  reasoning?: boolean;
}

/** 下发给设置界面的厂商预设视图（纯数据，不包含协议兼容细节） */
export interface ProviderPresetInfo {
  id: string;
  label: string;
  protocol: string;
  /** 鉴权方式：缺省为静态 API Key，siwc 为 ChatGPT 订阅 OAuth */
  auth?: "api-key" | "siwc";
  defaultBaseUrl: string;
  defaultModel: string;
  defaultSupportsVision: boolean;
  defaultContextWindow: number;
  models: readonly ModelOptionInfo[];
}

/** SIWC（ChatGPT 订阅）登录状态与账号可用模型 */
export interface SiwcStatusInfo {
  loggedIn: boolean;
  pending: boolean;
  email?: string;
  planEnabled?: boolean;
  models?: ModelOptionInfo[];
}

export interface SaveConfigInput {
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  apiKey?: string;
  searchProvider?: SearchProviderId;
  searchApiKey?: string;
  supportsVision?: boolean;
  contextWindow?: number;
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

export type ToolGroupId = "core" | "web" | "browser" | "skills" | "mcp";

export interface CapabilityToolInfo {
  name: string;
  description: string;
  group: ToolGroupId;
  enabled: boolean;
  requiresApproval?: boolean;
  /** 未启用或受限时的补充说明，例如开关未开、被 MCP 替代或浏览器不可用 */
  statusText?: string;
}

export interface CapabilitiesSnapshot {
  mcpServers: McpServerInfo[];
  mcpConfigJson: string;
  skills: SkillInfo[];
  skillDirs: string[];
  browser?: BrowserCapabilityInfo;
  /** 当前可用与未启用的全部工具清单（核心、联网、浏览器、技能、MCP） */
  tools: CapabilityToolInfo[];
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

export interface ProviderBalance {
  /** 已格式化的余额数值（保留两位小数） */
  amount: string;
  currency?: string;
  available?: boolean;
  /** 余额来源，例如 DeepSeek */
  source?: string;
}

/** 界面 → 扩展宿主消息 */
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
  | { type: "siwc_login" }
  | { type: "siwc_logout" }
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

/** 扩展宿主 → 界面消息 */
export type ExtensionToWebviewMessage =
  | {
      type: "init";
      config: PublicConfig;
      providers: readonly ProviderPresetInfo[];
      busy: boolean;
      systemPrompt: string;
      skills?: AvailableSkillInfo[];
      siwc?: SiwcStatusInfo;
    }
  | { type: "siwc_status"; siwc: SiwcStatusInfo }
  | { type: "open_settings" }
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
