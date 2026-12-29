import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { normalizeContextItem, type ChatContextItem } from "@runfold/agent-core";
import type { OfficeSelectionAnchor } from "@runfold/protocol";
import type { OfficeManager } from "./office/manager";
import type { SessionRuntime } from "@runfold/agent-runtime";
import { asWebviewPanel } from "./session/panel-adapter.ts";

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
    return this.resolveBesideColumn(asWebviewPanel(runtime.panel)?.viewColumn);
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

  /** 解析上下文中引用的工作区文件：精确路径不存在时按路径后缀反查，多候选时让用户选择 */
  private async resolveContextPath(
    workspaceFolder: vscode.WorkspaceFolder,
    relativePath: string,
  ): Promise<string | null> {
    const exactUri = vscode.Uri.joinPath(workspaceFolder.uri, ...relativePath.split("/"));
    try {
      const stat = await vscode.workspace.fs.stat(exactUri);
      if (stat.type !== vscode.FileType.Directory) {
        return relativePath;
      }
    } catch {
      // 精确路径不存在，继续按后缀在工作区内反查（模型常只写文件名）
    }
    if (/[*?[\]{}()!]/.test(relativePath)) {
      return null;
    }
    const decode = (value: string): string => {
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    };
    const rootPath = decode(workspaceFolder.uri.path).replace(/\/+$/, "");
    let candidates: string[] = [];
    try {
      const found = await vscode.workspace.findFiles(
        `**/${relativePath}`,
        "**/{node_modules,.git,dist,out,build,release,coverage}/**",
        20,
      );
      candidates = found
        .map((uri) => {
          const filePath = decode(uri.path);
          return filePath.startsWith(`${rootPath}/`) ? filePath.slice(rootPath.length + 1) : "";
        })
        .filter(Boolean)
        .filter((value, index, all) => all.indexOf(value) === index);
    } catch (error) {
      this.options.output.appendLine(
        `[context] 在工作区中查找 ${relativePath} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (candidates.length === 0) {
      return null;
    }
    if (candidates.length === 1) {
      return candidates[0]!;
    }
    candidates.sort((a, b) => a.length - b.length || a.localeCompare(b));
    const picked = await vscode.window.showQuickPick(
      candidates.map((candidate) => {
        const dir = path.posix.dirname(candidate);
        return {
          label: path.posix.basename(candidate),
          description: dir === "." ? undefined : dir,
          candidate,
        };
      }),
      { placeHolder: `找到多个名为 ${relativePath} 的文件，请选择要打开的文件` },
    );
    return picked?.candidate ?? null;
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
      const targetPath = await this.resolveContextPath(workspaceFolder, context.path);
      if (!targetPath) {
        this.options.output.appendLine(`[context] 未在工作区中找到文件：${context.path}`);
        vscode.window.showWarningMessage(`未在工作区中找到文件：${context.path}`);
        return;
      }
      const uri = vscode.Uri.joinPath(workspaceFolder.uri, ...targetPath.split("/"));
      if (/\.(docx|xlsx|pptx)$/i.test(targetPath)) {
        const reveal = this.officeAnchorFromContext(context);
        await this.options.officeManager.openUri(uri, {
          viewColumn: this.resolveContextTargetColumn(runtime),
          preserveFocus: false,
          ...(reveal ? { reveal } : {}),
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

  /** 把 Office 编辑器中的选区锚点转换为会话上下文并投递到输入框 */
  async addOfficeContext(filePath: string, anchor: OfficeSelectionAnchor): Promise<void> {
    try {
      const resolved = await this.resolveWorkspaceFileContext(vscode.Uri.file(filePath));
      if ("error" in resolved) {
        vscode.window.showWarningMessage(resolved.error);
        return;
      }
      const raw =
        anchor.format === "xlsx"
          ? {
              kind: "xlsx-range",
              path: resolved.path,
              sheet: anchor.sheet,
              range: anchor.range,
              preview: anchor.preview,
            }
          : anchor.format === "docx"
            ? {
                kind: "docx-selection",
                path: resolved.path,
                paraId: anchor.paraId,
                story: anchor.story,
                endParaId: anchor.endParaId,
                paragraph: anchor.paragraph,
                paragraphEnd: anchor.paragraphEnd,
                charStart: anchor.charStart,
                charEnd: anchor.charEnd,
                quote: anchor.quote,
              }
            : {
                kind: "pptx-selection",
                path: resolved.path,
                slide: anchor.slide,
                target: anchor.target,
                slideId: anchor.slideId,
                shapeId: anchor.shapeId,
                storyId: anchor.storyId,
                anchor: anchor.anchor,
                focus: anchor.focus,
                shapeName: anchor.shapeName,
                quote: anchor.quote,
              };
      const context = normalizeContextItem(raw);
      if (!context) {
        vscode.window.showWarningMessage("Office 选区信息无效，无法添加到对话");
        return;
      }
      const runtime = await this.options.ensureContextRuntime();
      if (!runtime) {
        return;
      }
      this.options.postContext(runtime, context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.output.appendLine(`[context] 添加 Office 选区上下文失败：${message}`);
      vscode.window.showErrorMessage(`添加到对话失败：${message}`);
    }
  }

  /** 从会话上下文中的 Office 锚点还原用于面板定位的 reveal 目标 */
  private officeAnchorFromContext(context: ChatContextItem): OfficeSelectionAnchor | null {
    if (context.kind === "xlsx-range") {
      return {
        format: "xlsx",
        sheet: context.sheet,
        range: context.range,
        ...(context.preview ? { preview: context.preview } : {}),
      };
    }
    if (context.kind === "docx-selection") {
      return {
        format: "docx",
        paraId: context.paraId,
        ...(context.story ? { story: context.story } : {}),
        ...(context.endParaId ? { endParaId: context.endParaId } : {}),
        ...(context.paragraph ? { paragraph: context.paragraph } : {}),
        ...(context.paragraphEnd ? { paragraphEnd: context.paragraphEnd } : {}),
        ...(context.charStart !== undefined ? { charStart: context.charStart } : {}),
        ...(context.charEnd !== undefined ? { charEnd: context.charEnd } : {}),
        ...(context.quote ? { quote: context.quote } : {}),
      };
    }
    if (context.kind === "pptx-selection") {
      return {
        format: "pptx",
        slide: context.slide,
        ...(context.target ? { target: context.target } : {}),
        ...(context.slideId ? { slideId: context.slideId } : {}),
        ...(context.shapeId ? { shapeId: context.shapeId } : {}),
        ...(context.storyId ? { storyId: context.storyId } : {}),
        ...(context.anchor !== undefined ? { anchor: context.anchor } : {}),
        ...(context.focus !== undefined ? { focus: context.focus } : {}),
        ...(context.shapeName ? { shapeName: context.shapeName } : {}),
        ...(context.quote ? { quote: context.quote } : {}),
      };
    }
    return null;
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
