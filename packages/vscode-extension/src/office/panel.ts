import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type {
  OfficeFormat,
  OfficePanelCommand,
  OfficePanelEvent,
  OfficeProposalSummary,
  OfficeSelectionAnchor,
} from "@runfold/protocol";
import { RunfoldPanel, type PanelDisposeReason } from "../panels/base.ts";
import { renderWebviewHtml } from "../panels/html.ts";

/** 每种 Office 格式对应的自定义编辑器 viewType（与 package.json contributes.customEditors 一致） */
export const OFFICE_VIEW_TYPES: Record<OfficeFormat, string> = {
  docx: "runfold.office.docx",
  xlsx: "runfold.office.xlsx",
  pptx: "runfold.office.pptx",
};

export function officeViewType(format: OfficeFormat): string {
  return OFFICE_VIEW_TYPES[format];
}

export interface OfficeOpenPayload {
  path: string;
  fileName: string;
  format: OfficeFormat;
  data: Uint8Array;
  reveal?: OfficeSelectionAnchor;
  collab?: { clientId: number; initialUpdate: string; roomId: string };
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface OfficePanelStateUpdate {
  ready?: boolean;
  version?: string;
  proposals?: OfficeProposalSummary[];
  error?: string;
}

interface OfficePanelCallbacks {
  onCollabFrame: (frame: Uint8Array) => void;
  onSave: (data: Uint8Array, reason?: string) => void;
  onDirty: (dirty: boolean) => void;
  onState: (state: OfficePanelStateUpdate) => void;
  onAddContext: (anchor: OfficeSelectionAnchor) => void;
  onDisposed: (reason: PanelDisposeReason) => void;
}

interface OfficePanelViewOptions {
  extensionUri: vscode.Uri;
  html: (webview: vscode.Webview) => string;
  callbacks: OfficePanelCallbacks;
}

export interface OfficePanelManagerOptions {
  extensionUri: vscode.Uri;
  log: (line: string) => void;
  onCollabFrame: (filePath: string, frame: Uint8Array) => void;
  onSave: (filePath: string, data: Uint8Array, reason?: string) => void;
  onDirty: (filePath: string, dirty: boolean) => void;
  onState: (
    filePath: string,
    state: {
      ready?: boolean;
      version?: string;
      proposals?: OfficeProposalSummary[];
      error?: string;
    },
  ) => void;
  onAddContext: (filePath: string, anchor: OfficeSelectionAnchor) => void;
  onUserClose: (filePath: string) => void;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"));
}

function officePanelTitle(fileName: string): string {
  return `Office · ${fileName.slice(0, 48)}`;
}

/** Office 文档视图：维护打开负载重放、编辑器就绪等待与 RPC 请求表 */
class OfficePanel extends RunfoldPanel<OfficePanelCommand> {
  editorReady = false;
  revision = 0;
  lastOpen?: OfficePanelEvent;
  private pendingReveal?: OfficeSelectionAnchor;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly readyWaiters: Array<() => void> = [];
  private readonly callbacks: OfficePanelCallbacks;

  constructor(panel: vscode.WebviewPanel, options: OfficePanelViewOptions) {
    super({ panel, extensionUri: options.extensionUri, html: options.html });
    this.callbacks = options.callbacks;
  }

  pushOpen(payload: OfficeOpenPayload): void {
    this.revision += 1;
    this.editorReady = false;
    const event: OfficePanelEvent = {
      type: "office_open",
      path: payload.path,
      fileName: payload.fileName,
      format: payload.format,
      data: toBase64(payload.data),
      revision: this.revision,
      ...(payload.reveal ? { reveal: payload.reveal } : {}),
      ...(payload.collab ? { collab: payload.collab } : {}),
    };
    this.lastOpen = event;
    this.setTitle(officePanelTitle(payload.fileName));
    if (this.isWebviewReady) {
      this.postMessage(event);
    }
  }

  writeCollabFrame(frame: Uint8Array): void {
    if (!this.isWebviewReady) {
      return;
    }
    this.postMessage({
      type: "office_collab",
      frame: toBase64(frame),
    } satisfies OfficePanelEvent);
  }

  /** 请求 Webview 定位并高亮选区；Webview 未握手完成时暂存，就绪后再发送 */
  revealSelection(target: OfficeSelectionAnchor): void {
    if (this.isWebviewReady) {
      this.postMessage({ type: "office_reveal", target } satisfies OfficePanelEvent);
      return;
    }
    this.pendingReveal = target;
  }

  async waitForReady(timeoutMs = 60000): Promise<void> {
    if (this.isDisposed) {
      throw new Error("Office 面板尚未打开");
    }
    if (this.editorReady) {
      return;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.readyWaiters.indexOf(waiter);
        if (index >= 0) {
          this.readyWaiters.splice(index, 1);
        }
        reject(new Error("等待 Office 编辑器就绪超时"));
      }, timeoutMs);
      const waiter = () => {
        clearTimeout(timer);
        resolve();
      };
      this.readyWaiters.push(waiter);
    });
  }

  async rpc(method: string, params?: unknown, timeoutMs = 60000): Promise<any> {
    await this.waitForReady();
    const id = crypto.randomBytes(8).toString("hex");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Office RPC 超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.postMessage({
        type: "office_rpc",
        id,
        method,
        params,
      } satisfies OfficePanelEvent);
    });
  }

  protected override handleMessage(message: OfficePanelCommand): void {
    if (!message || typeof message !== "object") {
      return;
    }
    switch (message.type) {
      case "office_ready": {
        this.markWebviewReady();
        if (this.lastOpen) {
          this.postMessage(this.lastOpen);
        }
        if (this.pendingReveal) {
          const target = this.pendingReveal;
          this.pendingReveal = undefined;
          this.postMessage({ type: "office_reveal", target } satisfies OfficePanelEvent);
        }
        break;
      }
      case "office_rpc_result": {
        const pending = this.pending.get(message.id);
        if (!pending) {
          return;
        }
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) {
          pending.resolve(message.result);
        } else {
          pending.reject(new Error(message.error ?? "Office RPC 调用失败"));
        }
        break;
      }
      case "office_collab": {
        this.callbacks.onCollabFrame(fromBase64(message.frame));
        break;
      }
      case "office_save": {
        this.callbacks.onSave(fromBase64(message.data), message.reason);
        break;
      }
      case "office_dirty": {
        this.callbacks.onDirty(message.dirty);
        break;
      }
      case "office_state": {
        if (message.ready) {
          this.editorReady = true;
          for (const waiter of this.readyWaiters.splice(0)) {
            waiter();
          }
        }
        this.callbacks.onState({
          ready: message.ready,
          version: message.version,
          proposals: message.proposals,
          error: message.error,
        });
        break;
      }
      case "office_add_context": {
        const anchor = message.anchor;
        if (
          anchor &&
          typeof anchor === "object" &&
          (anchor.format === "docx" || anchor.format === "xlsx" || anchor.format === "pptx")
        ) {
          this.callbacks.onAddContext(anchor);
        }
        break;
      }
    }
  }

  protected override onPanelDisposed(_reason: PanelDisposeReason): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Office 面板已关闭"));
    }
    this.pending.clear();
    for (const waiter of this.readyWaiters.splice(0)) {
      waiter();
    }
    this.callbacks.onDisposed(_reason);
  }
}

/**
 * Office 文档面板宿主：每个文件路径对应一个编辑器标签页。
 * 负责 Webview HTML（importmap / CSP）、消息收发、RPC 请求响应与协同帧转发。
 */
export class OfficePanelManager {
  private readonly panels = new Map<string, OfficePanel>();
  private importMapCache: Record<string, string> | null = null;
  private disposing = false;

  constructor(private readonly options: OfficePanelManagerOptions) {}

  /** 由 CustomEditorProvider 在 resolveCustomEditor 时挂载 VS Code 提供的 WebviewPanel */
  attach(filePath: string, panel: vscode.WebviewPanel): void {
    const existing = this.panels.get(filePath);
    if (existing?.panel === panel) {
      return;
    }
    if (existing) {
      this.panels.delete(filePath);
      existing.close();
    }
    const view = this.createPanel(filePath, panel);
    this.panels.set(filePath, view);
  }

  /** 推送打开/重载负载（不改变编辑器位置） */
  pushOpen(filePath: string, payload: OfficeOpenPayload): void {
    this.panels.get(filePath)?.pushOpen(payload);
  }

  /** 对已打开的文档定位并高亮选区 */
  revealSelection(filePath: string, target: OfficeSelectionAnchor): void {
    this.panels.get(filePath)?.revealSelection(target);
  }

  /** 已有面板重载并聚焦（工具 open/edit/collab 流程使用） */
  reload(filePath: string, payload: OfficeOpenPayload): void {
    const view = this.panels.get(filePath);
    if (!view) {
      return;
    }
    view.pushOpen(payload);
    view.reveal(undefined, true);
  }

  reveal(filePath: string, viewColumn?: vscode.ViewColumn, preserveFocus = false): void {
    this.panels.get(filePath)?.reveal(viewColumn, preserveFocus);
  }

  isOpen(filePath: string): boolean {
    return this.panels.has(filePath);
  }

  isReady(filePath: string): boolean {
    return this.panels.get(filePath)?.editorReady ?? false;
  }

  /** 等待当前文档的编辑器就绪（onReady 并回传 office_state.ready） */
  waitForReady(filePath: string, timeoutMs = 60000): Promise<void> {
    const panel = this.panels.get(filePath);
    if (!panel) {
      return Promise.reject(new Error("Office 面板尚未打开"));
    }
    return panel.waitForReady(timeoutMs);
  }

  /** 向 Webview 编辑器发起 RPC 调用（L2 提案与状态操作） */
  async rpc(filePath: string, method: string, params?: unknown, timeoutMs = 60000): Promise<any> {
    const panel = this.panels.get(filePath);
    if (!panel) {
      throw new Error("Office 面板尚未打开");
    }
    return panel.rpc(method, params, timeoutMs);
  }

  /** L3：宿主 headless peer → Webview 编辑器的协同帧 */
  sendCollabFrame(filePath: string, frame: Uint8Array): void {
    this.panels.get(filePath)?.writeCollabFrame(frame);
  }

  closePanel(filePath: string): void {
    const panel = this.panels.get(filePath);
    if (!panel) {
      return;
    }
    this.panels.delete(filePath);
    panel.close();
  }

  dispose(): void {
    this.disposing = true;
    for (const filePath of [...this.panels.keys()]) {
      this.closePanel(filePath);
    }
  }

  private createPanel(filePath: string, panel: vscode.WebviewPanel): OfficePanel {
    return new OfficePanel(panel, {
      extensionUri: this.options.extensionUri,
      html: (webview) => this.buildHtml(webview, filePath),
      callbacks: {
        onCollabFrame: (frame) => this.options.onCollabFrame(filePath, frame),
        onSave: (data, reason) => this.options.onSave(filePath, data, reason),
        onDirty: (dirty) => this.options.onDirty(filePath, dirty),
        onState: (state) => this.options.onState(filePath, state),
        onAddContext: (anchor) => this.options.onAddContext(filePath, anchor),
        onDisposed: (reason) => this.handlePanelDisposed(filePath, panel, reason),
      },
    });
  }

  private handlePanelDisposed(
    filePath: string,
    panel: vscode.WebviewPanel,
    reason: PanelDisposeReason,
  ): void {
    const current = this.panels.get(filePath);
    if (current?.panel !== panel) {
      return;
    }
    this.panels.delete(filePath);
    if (reason === "user" && !this.disposing) {
      this.options.log(`[office-panel] 用户关闭 Office 标签页 ${filePath}`);
      this.options.onUserClose(filePath);
    }
  }

  private loadImportMap(): Record<string, string> {
    if (this.importMapCache) {
      return this.importMapCache;
    }
    const file = path.join(this.options.extensionUri.fsPath, "dist", "office", "importmap.json");
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
      this.importMapCache = raw;
      return raw;
    } catch (error) {
      this.options.log(
        `[office-panel] 读取 importmap.json 失败：${error instanceof Error ? error.message : String(error)}`,
      );
      this.importMapCache = {};
      return this.importMapCache;
    }
  }

  private buildHtml(webview: vscode.Webview, filePath: string): string {
    const safePath = filePath.replace(/[^A-Za-z0-9_.-]/g, "_");
    return renderWebviewHtml({
      webview,
      extensionUri: this.options.extensionUri,
      view: "office",
      title: "Office",
      styles: ["office/vendor/docx-react-styles.css", "office/main.css"],
      scripts: [{ file: "office/main.js", type: "module" }],
      csp: {
        "img-src": ["blob:"],
        "font-src": [webview.cspSource, "data:", "blob:"],
        "script-src": ["'wasm-unsafe-eval'", webview.cspSource, "blob:"],
        "worker-src": [webview.cspSource, "blob:"],
        "connect-src": [webview.cspSource, "data:", "blob:"],
      },
      data: { path: safePath },
      importMap: this.loadImportMap(),
    });
  }
}
