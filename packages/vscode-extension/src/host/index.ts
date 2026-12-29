import * as vscode from "vscode";
import type {
  AgentHost,
  ApprovalRequest,
  CommandResult,
  ImageAttachment,
  PermissionRequest,
  PermissionResolution,
  ReadImageResult,
  SearchFilesOptions,
  SearchFilesResult,
  UserQuestionRequest,
  UserQuestionResponse,
} from "@runfold/agent-core";
import { runWorkspaceCommand } from "./command";
import { describeRuntimeEnvironment } from "./environment";
import { editWorkspaceFile, readWorkspaceFile, writeWorkspaceFile } from "./files";
import { readWorkspaceImage } from "./images";
import { searchWorkspaceFiles } from "./search";

export { describeRuntimeEnvironment };

/**
 * Extension Host 侧的 AgentHost 门面：把 Agent Core 的文件/命令/审批需求
 * 映射到 VS Code API 与服务器本地进程，具体能力由同目录子模块实现。
 */
export class VsCodeAgentHost implements AgentHost {
  constructor(
    private readonly authorizationHandler: (
      request: PermissionRequest,
      options?: { signal?: AbortSignal },
    ) => Promise<PermissionResolution>,
    private readonly approvalHandler: (request: ApprovalRequest) => Promise<boolean>,
    private readonly questionHandler: (request: UserQuestionRequest) => Promise<UserQuestionResponse>,
    private readonly output: vscode.OutputChannel,
    /** 归一化图片（缩放/转码/去 EXIF），由宿主通过与 Webview 共用的压缩管线实现 */
    private readonly imageNormalizer?: (dataUrl: string, name: string) => Promise<ImageAttachment | null>,
  ) {}

  get workspaceRoot(): string {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
  }

  log(message: string): void {
    this.output.appendLine(`[${new Date().toISOString()}] ${message}`);
  }

  async readFile(
    filePath: string,
    options?: { startLine?: number; endLine?: number },
  ): Promise<{ content: string; totalLines: number; truncated: boolean }> {
    return readWorkspaceFile(this.workspaceRoot, filePath, options);
  }

  async readImage(filePath: string): Promise<ReadImageResult> {
    return readWorkspaceImage(filePath, {
      workspaceRoot: this.workspaceRoot,
      ...(this.imageNormalizer ? { imageNormalizer: this.imageNormalizer } : {}),
      log: (line) => this.log(line),
    });
  }

  async writeFile(
    filePath: string,
    content: string,
  ): Promise<{ path: string; bytes: number; created: boolean }> {
    return writeWorkspaceFile(this.workspaceRoot, filePath, content);
  }

  async editFile(
    filePath: string,
    oldText: string,
    newText: string,
  ): Promise<{ path: string; replaced: number }> {
    return editWorkspaceFile(this.workspaceRoot, filePath, oldText, newText);
  }

  runCommand(
    command: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<CommandResult> {
    return runWorkspaceCommand(this.workspaceRoot, command, options);
  }

  async searchFiles(options: SearchFilesOptions): Promise<SearchFilesResult> {
    return searchWorkspaceFiles(this.workspaceRoot, options);
  }

  authorize(
    request: PermissionRequest,
    options?: { signal?: AbortSignal },
  ): Promise<PermissionResolution> {
    return this.authorizationHandler(request, options);
  }

  approve(request: ApprovalRequest): Promise<boolean> {
    return this.approvalHandler(request);
  }

  askUser(request: UserQuestionRequest): Promise<UserQuestionResponse> {
    return this.questionHandler(request);
  }
}
