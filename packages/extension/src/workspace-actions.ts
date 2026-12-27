import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { normalizeContextItem, type ChatContextItem } from "@runfold/agent-core";
import type { OfficeManager } from "./office/manager";
import type { SessionRuntime } from "./session";

export interface WorkspaceActionsOptions {
  output: vscode.OutputChannel;
  ensureContextRuntime(): Promise<SessionRuntime | null>;
  postContext(runtime: SessionRuntime, context: ChatContextItem): void;
  officeManager: OfficeManager;
}

/**
 * 编辑器/工作区侧动作：上下文文件打开、文件与选区上下文添加、外链打开，
 * 以及与会话面板相关的编辑器分组解析。
 */
export class WorkspaceActions {
  constructor(private readonly options: WorkspaceActionsOptions) {}

  /** 选择与会话面板不同的编辑器分组，已有其他分组则复用，否则分屏打开 */
  resolveBesideColumn(sessionColumn?: vscode.ViewColumn): vscode.ViewColumn {
    if (sessionColumn === undefined) {
      return vscode.ViewColumn.Beside;
    }
    const others = vscode.window.tabGroups.all.filter(
      (group) => group.viewColumn !== sessionColumn,
    );
    if (others.length === 0) {
      return vscode.ViewColumn.Beside;
    }
    others.sort(
      (a, b) => Math.abs(a.viewColumn - sessionColumn) - Math.abs(b.viewColumn - sessionColumn),
    );
    return others[0]!.viewColumn;
  }

  private resolveContextTargetColumn(runtime: SessionRuntime): vscode.ViewColumn {
    return this.resolveBesideColumn(runtime.panel?.viewColumn);
  }

  /** 在内置 Simple Browser 标签页中打开外链，优先使用会话之外的编辑器分组 */
  async openUrlInSimpleBrowser(runtime: SessionRuntime, url: string): Promise<void> {
    const uri = vscode.Uri.parse(url);
    try {
      await vscode.commands.executeCommand("simpleBrowser.api.open", uri, {
        viewColumn: this.resolveContextTargetColumn(runtime),
        preserveFocus: false,
      });
      return;
    } catch (error) {
      this.options.output.appendLine(
        `[browser] simpleBrowser.api.open 失败，尝试 simpleBrowser.show：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      await vscode.commands.executeCommand("simpleBrowser.show", url);
      return;
    } catch (error) {
      this.options.output.appendLine(
        `[browser] simpleBrowser.show 失败，回退到外部浏览器：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await vscode.env.openExternal(uri);
  }

  /** 打开上下文引用的文件；选区上下文会同时选中对应行范围 */
  async openContext(runtime: SessionRuntime, raw: ChatContextItem): Promise<void> {
    try {
      const context = normalizeContextItem(raw);
      if (!context) {
        return;
      }
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      if (!workspaceFolder) {
        vscode.window.showWarningMessage("请先打开工作区文件夹");
        return;
      }
      const uri = vscode.Uri.joinPath(workspaceFolder.uri, ...context.path.split("/"));
      if (/\.(docx|xlsx|pptx)$/i.test(context.path)) {
        await this.options.officeManager.openUri(uri, {
          viewColumn: this.resolveContextTargetColumn(runtime),
          preserveFocus: false,
        });
        return;
      }
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, {
        viewColumn: this.resolveContextTargetColumn(runtime),
        preview: false,
        preserveFocus: false,
      });
      if (context.kind !== "selection" || document.lineCount === 0) {
        return;
      }
      const startLine = Math.min(Math.max(1, context.startLine), document.lineCount);
      const endLine = Math.min(Math.max(startLine, context.endLine), document.lineCount);
      const range = new vscode.Range(
        new vscode.Position(startLine - 1, 0),
        new vscode.Position(endLine - 1, document.lineAt(endLine - 1).text.length),
      );
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(`[context] 打开上下文文件失败：${message}`);
      vscode.window.showErrorMessage(`打开文件失败：${message}`);
    }
  }

  async addFileContext(uri?: vscode.Uri): Promise<void> {
    try {
      const providedUri =
        uri && typeof uri.scheme === "string" && typeof uri.fsPath === "string" ? uri : undefined;
      const target = providedUri ?? vscode.window.activeTextEditor?.document.uri;
      if (!target) {
        vscode.window.showInformationMessage("没有可添加到对话的文件");
        return;
      }
      const resolved = await this.resolveWorkspaceFileContext(target);
      if ("error" in resolved) {
        vscode.window.showWarningMessage(resolved.error);
        return;
      }
      const runtime = await this.options.ensureContextRuntime();
      if (!runtime) {
        return;
      }
      this.options.postContext(runtime, { kind: "file", path: resolved.path });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(`[context] 添加文件上下文失败：${message}`);
      vscode.window.showErrorMessage(`添加到对话失败：${message}`);
    }
  }

  async addSelectionContext(): Promise<void> {
    try {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage("请先在编辑器中选中要添加的行");
        return;
      }
      if (editor.selection.isEmpty) {
        vscode.window.showInformationMessage("请先选中要添加到对话的行");
        return;
      }
      const resolved = await this.resolveWorkspaceFileContext(editor.document.uri);
      if ("error" in resolved) {
        vscode.window.showWarningMessage(resolved.error);
        return;
      }
      const { start, end } = editor.selection;
      const startLine = start.line + 1;
      const endLine = end.character === 0 && end.line > start.line ? end.line : end.line + 1;
      const runtime = await this.options.ensureContextRuntime();
      if (!runtime) {
        return;
      }
      this.options.postContext(runtime, {
        kind: "selection",
        path: resolved.path,
        startLine,
        endLine: Math.max(startLine, endLine),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(`[context] 添加选区上下文失败：${message}`);
      vscode.window.showErrorMessage(`添加到对话失败：${message}`);
    }
  }

  /** 把 URI 解析为工作区相对路径（/ 分隔）；不在工作区或不是文件时返回错误说明 */
  private async resolveWorkspaceFileContext(
    uri: vscode.Uri,
  ): Promise<{ path: string } | { error: string }> {
    if (uri.scheme !== "file" && uri.scheme !== "vscode-remote") {
      return { error: "只能添加工作区内的文件" };
    }
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
      return { error: "请先打开工作区文件夹" };
    }
    const sanitize = (value: string): string => {
      const trimmed = value.trim();
      if (process.platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(trimmed)) {
        return trimmed.slice(1).replace(/\//g, "\\");
      }
      return trimmed;
    };
    const candidates = new Set<string>();
    if (uri.fsPath) {
      candidates.add(sanitize(uri.fsPath));
    }
    try {
      const decoded = decodeURIComponent(uri.path);
      if (decoded) {
        candidates.add(sanitize(decoded));
      }
    } catch {
      // 无法解码时忽略该候选路径
    }
    const root = path.resolve(workspaceRoot);
    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }
      const absolute = path.resolve(candidate);
      const relative = path.relative(root, absolute);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        continue;
      }
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(absolute);
      } catch {
        return { error: "文件不存在或无法访问" };
      }
      if (!stat.isFile()) {
        return { error: "暂不支持添加文件夹，请选择文件" };
      }
      return { path: relative.split(path.sep).join("/") };
    }
    return { error: "只能添加当前工作区内的文件" };
  }
}
