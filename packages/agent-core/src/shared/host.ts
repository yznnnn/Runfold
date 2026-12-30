import type { ImageAttachment } from "@runfold/llm/contract";
import type { PermissionGate } from "./permission.ts";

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

export interface ReadFileResult {
  /** 统一按 LF 换行返回的文本内容 */
  content: string;
  totalLines: number;
  /** 请求范围是否因单次行数上限未读全 */
  truncated: boolean;
  /** 实际返回的起止行（1-based，包含）；空区间为 0 */
  startLine?: number;
  endLine?: number;
  /** 返回区间之后是否还有未读行 */
  hasMore?: boolean;
  /** 下一段起始行（hasMore 为 true 时提供） */
  nextStartLine?: number;
  lineEnding?: "lf" | "crlf";
}

export interface EditFileResult {
  path: string;
  replaced: number;
  /** 替换文本在新内容中的起止行（1-based，包含） */
  startLine?: number;
  endLine?: number;
  lineEnding?: "lf" | "crlf";
  /** 替换完成后附近带行号的预览（仅供查看，不可直接复制为 oldText） */
  preview?: string;
}

/** 工具运行环境窄端口：内置文件与命令工具通过它访问宿主工作区 */
export interface WorkspaceToolEnv {
  readonly workspaceRoot: string;
  readFile(path: string, options?: { startLine?: number; endLine?: number }): Promise<ReadFileResult>;
  /** 读取图片文件并归一化为可发送给模型的附件（可选能力） */
  readImage?(path: string): Promise<ReadImageResult>;
  writeFile(path: string, content: string): Promise<{ path: string; bytes: number; created: boolean }>;
  editFile(path: string, oldText: string, newText: string): Promise<EditFileResult>;
  runCommand(
    command: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<CommandResult>;
  searchFiles(options: SearchFilesOptions): Promise<SearchFilesResult>;
}

/** 用户交互窄端口：ask_user 等工具通过它等待用户回答 */
export interface InteractionPort {
  askUser(request: UserQuestionRequest): Promise<UserQuestionResponse>;
}

/** 工具执行所需窄端口的组合：工作区环境、用户交互与权限判定 */
export interface ToolHost extends WorkspaceToolEnv, InteractionPort, PermissionGate {}

/** 宿主门面：在工具执行端口之外额外提供日志出口 */
export interface AgentHost extends ToolHost {
  log?(message: string): void;
}
