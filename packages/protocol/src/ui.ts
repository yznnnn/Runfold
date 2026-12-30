import type {
  AgentConfig,
  AgentEvent,
  AgentProvider,
  ApprovalRequest,
  ChatContextItem,
  ImageAttachment,
  ModelParams,
  PermissionMode,
  SearchProviderId,
  SessionReplayEvent,
  SessionSummary,
  UserQuestionResponse,
} from "@runfold/agent-core";

/** 安全下发给界面的配置视图：密钥只暴露是否已设置 */
export interface PublicConfig extends AgentConfig {
  hasApiKey: boolean;
  hasSearchApiKey: boolean;
}

export interface ModelParamOptionInfo {
  value: string;
  label: string;
}

export interface ModelParamFieldInfo {
  key: string;
  label: string;
  kind: "select" | "number";
  options?: readonly ModelParamOptionInfo[];
  min?: number;
  max?: number;
  step?: number;
  defaultValue?: string | number;
  hint?: string;
}

export interface ModelOptionInfo {
  id: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  supportsTools?: boolean;
  reasoning?: boolean;
  /** 该模型支持的可调参数定义（由厂商元数据与协议能力生成） */
  paramFields?: readonly ModelParamFieldInfo[];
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

/** 已保存的模型来源（设置界面卡片视图） */
export interface ModelSourceInfo {
  id: string;
  name: string;
  provider: AgentProvider;
  baseUrl: string;
  model: string;
  supportsVision: boolean;
  contextWindow: number;
  hasApiKey: boolean;
  active: boolean;
  /** 该模型配置保存的参数覆盖值 */
  params?: ModelParams;
  /** 剩余额度/余额摘要（该来源提供查询接口且查询成功时展示） */
  quota?: string;
}

/** 新增或编辑模型来源 */
export interface SaveSourceInput {
  /** 携带 id 表示编辑现有来源，缺省表示新建 */
  id?: string;
  name?: string;
  provider: AgentProvider;
  baseUrl: string;
  model?: string;
  apiKey?: string;
  supportsVision?: boolean;
  contextWindow?: number;
  params?: ModelParams;
}



/** 全局设置（联网搜索，与模型来源解耦） */
export interface SaveGlobalSettingsInput {
  searchProvider?: SearchProviderId;
  searchApiKey?: string;
}

/** 本地测试环境 HTTPS 证书下载信息（浏览器需要信任该证书才能启用 Webview 与麦克风） */
export interface HttpsCertificateInfo {
  available: boolean;
  fileName?: string;
  downloadPath?: string;
}

/** 本地语音识别语言：auto 由模型自动检测 */
export type SpeechLanguage = "auto" | "zh" | "en";

/**
 * 麦克风 / 摄像头采集通道：
 * - webview：浏览器或 code-server 网页版，webview 内直接调用 getUserMedia
 * - extension：VS Code 桌面端，Electron 主进程拒绝 webview 的媒体权限，改由扩展宿主用无头浏览器采集
 */
export type MediaCaptureMode = "webview" | "extension";

/** 本地语音输入状态（模型、引擎与下载进度，下发给界面展示） */
export interface SpeechStatusInfo {
  /** 引擎与模型均就绪，可以直接转写 */
  ready: boolean;
  /** 当前使用的模型目录（自定义目录或默认目录） */
  modelDir: string;
  /** 是否使用用户自定义目录 */
  customDir: boolean;
  /** 本地推理引擎是否可用 */
  engineAvailable: boolean;
  /** 模型文件是否已就绪 */
  modelInstalled: boolean;
  language: SpeechLanguage;
  /** 正在下载模型时的进度 */
  download?: { receivedBytes: number; totalBytes: number };
  /** 最近一次错误（下载或识别失败） */
  error?: string;
}

/** 当前会话历史在当前激活模型下的上下文占用投影快照 */
export interface ContextUsageInfo {
  /** 按当前模型窗口投影并应用裁剪后的请求输入 tokens（含工具定义，估算） */
  estimatedTokens: number;
  /** 当前模型可用的输入 token 预算（窗口减去输出预留与安全余量） */
  inputBudgetTokens: number;
  /** 当前模型上下文窗口大小 */
  contextWindow: number;
  droppedTurns: number;
  droppedMessages: number;
  prunedToolResults: number;
  omittedImages: number;
  /** 应用全部治理后仍超出输入预算 */
  overBudget: boolean;
}

export interface SessionDetails {
  sessionId: string;
  /** 会话 JSONL 文件的绝对路径 */
  filePath: string;
  /** 会话文件是否已写入磁盘（未发言的新会话为 false） */
  exists: boolean;
}

export type InstanceMode = "local" | "client" | "server";

export interface InstanceSyncStatus {
  online: boolean;
  lastSyncAt?: number;
  error?: string;
}

/** 本机实例配置视图（下发给设置界面展示与编辑） */
export interface InstanceInfo {
  filePath: string;
  machineKey: string;
  machineName: string;
  mode: InstanceMode;
  dataDir: string;
  warnings: string[];
  local: { dataDir: string | null };
  client: { serverUrl: string; dataDir: string | null; hasToken: boolean };
  server: {
    dataDir: string | null;
    host: string;
    port: number;
    running: boolean;
    error?: string;
    /** 仅服务器模式回显本机令牌，供复制到客户端 */
    token?: string;
  };
  sync?: InstanceSyncStatus;
}

export interface InstanceConfigPatch {
  machineName?: string;
  mode?: InstanceMode;
  local?: { dataDir?: string | null };
  client?: { serverUrl?: string; dataDir?: string | null };
  server?: { dataDir?: string | null; host?: string; port?: number };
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

export interface ComputerCapabilityInfo {
  enabled: boolean;
  platformSupported: boolean;
  driverInstalled: boolean;
  driverRunning: boolean;
  driverVersion: string;
  preparing?: boolean;
  progressText?: string;
  error?: string;
}

export type ToolGroupId = "core" | "web" | "browser" | "computer" | "office" | "skills" | "mcp";

export interface CapabilityToolInfo {
  name: string;
  description: string;
  group: ToolGroupId;
  enabled: boolean;
  /** 风险分级：read 只读自动放行；ask 进入询问 / AI 判断 */
  risk: "read" | "ask";
  /** 效果类别（read / write / exec / network / browser / office / mcp / other） */
  kind: string;
  /** 未启用或受限时的补充说明，例如开关未开、被 MCP 替代或浏览器不可用 */
  statusText?: string;
}

export interface CapabilitiesSnapshot {
  mcpServers: McpServerInfo[];
  mcpConfigJson: string;
  skills: SkillInfo[];
  skillDirs: string[];
  browser?: BrowserCapabilityInfo;
  computer?: ComputerCapabilityInfo;
  /** 当前可用与未启用的全部工具清单（核心、联网、浏览器、电脑、技能、MCP） */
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
export type { PermissionMode };

export type WebviewToExtensionMessage =
  | { type: "init" }
  | {
      type: "send_prompt";
      /** 提交标识：宿主据此回发接受或拒绝回执（prompt_rejected） */
      requestId?: string;
      text: string;
      images?: ImageAttachment[];
      contexts?: ChatContextItem[];
    }
  | { type: "normalize_image_response"; requestId: string; image?: ImageAttachment; error?: string }
  | { type: "approval_response"; requestId: string; approved: boolean }
  | { type: "set_permission_mode"; mode: PermissionMode }
  | { type: "answer_question"; requestId: string; response: UserQuestionResponse }
  | { type: "abort" }
  | { type: "new_session" }
  | { type: "open_session"; id: string }
  | { type: "delete_session"; id: string }
  | { type: "rename_session"; id: string; title: string }
  | { type: "get_session_details" }
  | { type: "save_source"; source: SaveSourceInput }
  | { type: "activate_source"; id: string }
  | { type: "duplicate_source"; id: string }
  | { type: "delete_source"; id: string }
  | { type: "save_global_settings"; settings: SaveGlobalSettingsInput }
  | { type: "siwc_login" }
  | { type: "siwc_logout" }
  | { type: "export_html"; bodyHtml: string }
  | { type: "open_context"; context: ChatContextItem }
  | { type: "open_url"; url: string }
  | { type: "save_mcp_config"; configJson: string }
  | { type: "set_mcp_enabled"; name: string; enabled: boolean }
  | { type: "refresh_mcp" }
  | { type: "set_browser_enabled"; enabled: boolean }
  | { type: "set_computer_enabled"; enabled: boolean }
  | { type: "prepare_computer_driver" }
  | { type: "open_computer_panel" }
  | { type: "set_skill_enabled"; name: string; enabled: boolean }
  | { type: "refresh_skills" }
  | { type: "read_skill"; name: string }
  | {
      type: "transcribe_audio";
      requestId: string;
      /** 16kHz 单声道 Int16 PCM 的 base64 */
      pcmBase64: string;
      sampleRate: number;
    }
  | { type: "voice_capture_start" }
  | { type: "voice_capture_stop"; requestId: string }
  | { type: "voice_capture_cancel" }
  | { type: "camera_capture_start" }
  | { type: "camera_capture_photo"; requestId: string }
  | { type: "camera_capture_close" }
  | { type: "download_speech_model" }
  | { type: "cancel_speech_download" }
  | { type: "choose_speech_model_dir" }
  | { type: "reset_speech_model_dir" }
  | { type: "set_speech_language"; language: SpeechLanguage }
  | { type: "get_https_certificate" }
  | { type: "get_instance_info" }
  | { type: "save_instance_config"; patch: InstanceConfigPatch }
  | { type: "set_client_token"; token: string }
  | { type: "regenerate_server_token" }
  | { type: "reload_window" }
  | { type: "refresh_client_sync" };

/** 提交被拒绝的回执（如上一轮仍在收尾）：带回原始输入，供界面撤销乐观消息并恢复草稿 */
export interface PromptRejectedMessage {
  type: "prompt_rejected";
  requestId: string;
  reason: string;
  text: string;
  images?: ImageAttachment[];
  contexts?: ChatContextItem[];
}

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
      sources?: readonly ModelSourceInfo[];
      speech?: SpeechStatusInfo;
      /** 本机实例配置与运行模式（客户端模式下配置只读） */
      instance?: InstanceInfo;
      /** 当前会话的权限挡位（仅会话面板下发） */
      permissionMode?: PermissionMode;
      /** 麦克风 / 摄像头采集通道（仅会话面板下发，缺省为 webview） */
      mediaCapture?: MediaCaptureMode;
    }
  | { type: "instance_info"; instance: InstanceInfo }
  | { type: "permission_mode"; mode: PermissionMode }
  | { type: "speech_status"; speech: SpeechStatusInfo }
  | { type: "transcribe_result"; requestId: string; text?: string; error?: string }
  | { type: "voice_capture_started" }
  | { type: "voice_capture_failed"; error: string }
  | {
      type: "voice_capture_audio";
      requestId: string;
      /** 采集宿主侧已完成解码并重采样为 16kHz 单声道 PCM16，Webview 直接交给本地语音识别 */
      pcmBase64?: string;
      sampleRate?: number;
      error?: string;
    }
  | { type: "camera_capture_ready" }
  | { type: "camera_capture_failed"; error: string }
  | { type: "camera_capture_frame"; dataUrl: string }
  | { type: "camera_capture_photo_result"; requestId: string; dataUrl?: string; error?: string }
  | { type: "https_certificate"; certificate: HttpsCertificateInfo }
  | { type: "siwc_status"; siwc: SiwcStatusInfo }
  | { type: "sources_updated"; sources: readonly ModelSourceInfo[] }
  | { type: "providers_updated"; providers: readonly ProviderPresetInfo[] }
  | { type: "available_skills"; skills: AvailableSkillInfo[] }
  | { type: "agent_event"; event: AgentEvent }
  | { type: "approval_request"; request: ApprovalRequest }
  | { type: "approval_resolved"; requestId: string; approved: boolean }
  | { type: "config_saved"; config: PublicConfig }
  | { type: "context_usage"; usage: ContextUsageInfo }
  | {
      type: "session_list";
      activeId: string | null;
      openIds: string[];
      sessions: SessionSummary[];
    }
  | { type: "session_loaded"; sessionId: string | null; events: SessionReplayEvent[] }
  | { type: "session_details"; details: SessionDetails }
  | { type: "notice"; level: "info" | "error"; message: string }
  | PromptRejectedMessage
  | { type: "context_added"; context: ChatContextItem }
  | { type: "capabilities_snapshot"; snapshot: CapabilitiesSnapshot }
  | { type: "skill_content"; result: SkillContentResult }
  | {
      type: "normalize_image_request";
      requestId: string;
      dataUrl: string;
      name?: string;
    };
