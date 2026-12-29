import * as path from "node:path";
import * as vscode from "vscode";
import type { OfficeFormat } from "@runfold/protocol";
import { detectOfficeFormat, officeFilePathFromUri } from "./paths.ts";

export interface OfficeCustomDocument extends vscode.CustomDocument {
  readonly uri: vscode.Uri;
  readonly filePath: string;
  readonly fileName: string;
  readonly format: OfficeFormat;
  /** 自定义文档当前保存/Revert 对应的文件字节 */
  bytes: Uint8Array;
}

export interface OfficeEditorHost {
  resolveEditor(document: OfficeCustomDocument, panel: vscode.WebviewPanel): Promise<void> | void;
  saveDocument(document: OfficeCustomDocument, destination?: vscode.Uri): Promise<void>;
  revertDocument(document: OfficeCustomDocument): Promise<void>;
}

class OfficeDocument implements OfficeCustomDocument {
  bytes: Uint8Array;
  private disposed = false;

  constructor(
    private readonly provider: OfficeEditorProvider,
    readonly uri: vscode.Uri,
    readonly filePath: string,
    readonly fileName: string,
    readonly format: OfficeFormat,
    bytes: Uint8Array,
  ) {
    this.bytes = bytes;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.provider.forgetDocument(this.filePath, this);
  }
}

/**
 * Office 文档的自定义编辑器提供器：
 * 把 docx / xlsx / pptx 接入 VS Code 官方 CustomEditorProvider 生命周期，
 * 渲染仍由 Runfold 的 Webview 与 BetterOffice 引擎承担。
 */
export class OfficeEditorProvider
  implements vscode.CustomEditorProvider<OfficeCustomDocument>, vscode.Disposable
{
  private readonly documentsByPath = new Map<string, Set<OfficeDocument>>();
  private readonly dirtyStates = new Map<OfficeCustomDocument, { dirty: boolean; version: number }>();
  private readonly changeEmitter = new vscode.EventEmitter<
    vscode.CustomDocumentContentChangeEvent<OfficeCustomDocument>
  >();
  readonly onDidChangeCustomDocument = this.changeEmitter.event;

  constructor(private readonly host: OfficeEditorHost) {}

  dispose(): void {
    this.changeEmitter.dispose();
    this.documentsByPath.clear();
    this.dirtyStates.clear();
  }

  async openCustomDocument(
    uri: vscode.Uri,
    openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken,
  ): Promise<OfficeCustomDocument> {
    if (uri.scheme !== "file" && uri.scheme !== "vscode-remote") {
      throw new Error(`不支持的 Office 文件地址：${uri.toString()}`);
    }
    const filePath = officeFilePathFromUri(uri);
    const format = detectOfficeFormat(filePath);
    let bytes: Uint8Array;
    if (openContext.untitledDocumentData) {
      bytes = openContext.untitledDocumentData;
    } else if (openContext.backupId) {
      try {
        bytes = await vscode.workspace.fs.readFile(vscode.Uri.parse(openContext.backupId));
      } catch {
        bytes = await vscode.workspace.fs.readFile(uri);
      }
    } else {
      bytes = await vscode.workspace.fs.readFile(uri);
    }
    const document = new OfficeDocument(
      this,
      uri,
      filePath,
      path.basename(filePath),
      format,
      bytes,
    );
    let documents = this.documentsByPath.get(filePath);
    if (!documents) {
      documents = new Set();
      this.documentsByPath.set(filePath, documents);
    }
    documents.add(document);
    return document;
  }

  async resolveCustomEditor(
    document: OfficeCustomDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
  ): Promise<void> {
    await this.host.resolveEditor(document, webviewPanel);
  }

  async saveCustomDocument(
    document: OfficeCustomDocument,
    _cancellation: vscode.CancellationToken,
  ): Promise<void> {
    const versionBefore = this.dirtyStates.get(document)?.version ?? 0;
    await this.host.saveDocument(document);
    this.finishDocumentSave(document, versionBefore);
  }

  async saveCustomDocumentAs(
    document: OfficeCustomDocument,
    destination: vscode.Uri,
    _cancellation: vscode.CancellationToken,
  ): Promise<void> {
    const versionBefore = this.dirtyStates.get(document)?.version ?? 0;
    await this.host.saveDocument(document, destination);
    this.finishDocumentSave(document, versionBefore);
  }

  async revertCustomDocument(
    document: OfficeCustomDocument,
    _cancellation: vscode.CancellationToken,
  ): Promise<void> {
    const bytes = await vscode.workspace.fs.readFile(document.uri);
    this.updateDocumentBytes(document.filePath, bytes);
    await this.host.revertDocument(document);
    this.dirtyStates.delete(document);
  }

  async backupCustomDocument(
    document: OfficeCustomDocument,
    context: vscode.CustomDocumentBackupContext,
    _cancellation: vscode.CancellationToken,
  ): Promise<vscode.CustomDocumentBackup> {
    const parent = context.destination.with({
      path: path.posix.dirname(context.destination.path),
    });
    try {
      await vscode.workspace.fs.createDirectory(parent);
    } catch {
      // 目标目录可能已存在
    }
    await vscode.workspace.fs.writeFile(context.destination, document.bytes);
    return {
      id: context.destination.toString(),
      delete: async () => {
        try {
          await vscode.workspace.fs.delete(context.destination);
        } catch {
          // 忽略备份清理异常
        }
      },
    };
  }

  /** 更新指定文件已打开自定义文档的字节，保持保存/Revert 与磁盘内容一致 */
  updateDocumentBytes(filePath: string, bytes: Uint8Array): void {
    const documents = this.documentsByPath.get(filePath);
    if (!documents) {
      return;
    }
    for (const document of documents) {
      document.bytes = bytes;
    }
  }

  /** 获取指定文件当前打开的自定义文档（用于保存/脏状态绑定到 VS Code 编辑器） */
  findDocument(filePath: string): OfficeCustomDocument | undefined {
    for (const document of this.documentsByPath.get(filePath) ?? []) {
      return document;
    }
    return undefined;
  }

  /**
   * Webview 报告尚未保存的修改：首次变脏时触发 onDidChangeCustomDocument，
   * 让 VS Code 标签页显示脏状态并在关闭前提示保存。
   */
  markDocumentDirtyByPath(filePath: string): boolean {
    const documents = this.documentsByPath.get(filePath);
    if (!documents || documents.size === 0) {
      return false;
    }
    let marked = false;
    for (const document of documents) {
      const state = this.dirtyStates.get(document) ?? { dirty: false, version: 0 };
      state.version += 1;
      const shouldFire = !state.dirty;
      state.dirty = true;
      this.dirtyStates.set(document, state);
      if (shouldFire) {
        this.changeEmitter.fire({ document });
      }
      marked = true;
    }
    return marked;
  }

  /** @internal 由 OfficeDocument.dispose 调用，移除已释放文档引用 */
  forgetDocument(filePath: string, document: OfficeDocument): void {
    this.dirtyStates.delete(document);
    const documents = this.documentsByPath.get(filePath);
    if (!documents) {
      return;
    }
    documents.delete(document);
    if (documents.size === 0) {
      this.documentsByPath.delete(filePath);
    }
  }

  private finishDocumentSave(document: OfficeCustomDocument, versionBefore: number): void {
    const state = this.dirtyStates.get(document);
    if (!state) {
      return;
    }
    if (state.version === versionBefore) {
      this.dirtyStates.delete(document);
      return;
    }
    // 保存期间又收到新的修改：等 VS Code 完成本次保存清理后再重新标记脏状态
    state.dirty = false;
    setTimeout(() => {
      const current = this.dirtyStates.get(document);
      if (!current || current.dirty) {
        return;
      }
      current.dirty = true;
      this.changeEmitter.fire({ document });
    }, 0);
  }
}
