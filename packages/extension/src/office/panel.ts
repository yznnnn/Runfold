import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type {
  OfficeFormat,
  OfficePanelCommand,
  OfficePanelEvent,
  OfficeProposalSummary,
} from "@runfold/protocol";

export const OFFICE_VIEW_TYPE = "runfold.office";

export interface OfficeOpenPayload {
  path: string;
  fileName: string;
  format: OfficeFormat;
  data: Uint8Array;
  collab?: { clientId: number; initialUpdate: string; roomId: string };
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PanelRecord {
  panel: vscode.WebviewPanel;
  path: string;
  disposables: vscode.Disposable[];
  webviewReady: boolean;
  editorReady: boolean;
  revision: number;
  lastOpen?: OfficePanelEvent;
  readyWaiters: Array<() => void>;
  pending: Map<string, PendingRpc>;
  suppressClose: boolean;
}

export interface OfficePanelManagerOptions {
  extensionUri: vscode.Uri;
  log: (line: string) => void;
  onCollabFrame: (filePath: string, frame: Uint8Array) => void;
  onSave: (filePath: string, data: Uint8Array, reason?: string) => void;
  onState: (
    filePath: string,
    state: {
      ready?: boolean;
      version?: string;
      proposals?: OfficeProposalSummary[];
      error?: string;
    },
  ) => void;
  onUserClose: (filePath: string) => void;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"));
}

/**
 * Office 文档面板宿主：每个文件路径对应一个编辑器标签页。
 * 负责 Webview HTML（importmap / CSP）、消息收发、RPC 请求响应与协同帧转发。
 */
export class OfficePanelManager {
  private readonly panels = new Map<string, PanelRecord>();
  private readonly pendingOpen = new Map<string, { payload: OfficeOpenPayload; revision: number }>();
  private importMapCache: Record<string, string> | null = null;
  private disposing = false;

  constructor(private readonly options: OfficePanelManagerOptions) {}

  open(payload: OfficeOpenPayload): void {
    const existing = this.panels.get(payload.path);
    if (existing) {
      this.pushOpen(existing, payload);
      existing.panel.reveal(existing.panel.viewColumn, true);
      return;
    }
    this.pendingOpen.set(payload.path, { payload, revision: 1 });
    const panel = vscode.window.createWebviewPanel(
      OFFICE_VIEW_TYPE,
      this.panelTitle(payload.fileName),
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "dist")],
      },
    );
    this.attachPanel(payload.path, panel);
    const pending = this.pendingOpen.get(payload.path);
    this.pendingOpen.delete(payload.path);
    if (pending) {
      this.pushOpen(this.panels.get(payload.path)!, pending.payload);
    }
  }

  reload(payload: OfficeOpenPayload): void {
    this.open(payload);
  }

  isOpen(filePath: string): boolean {
    return this.panels.has(filePath);
  }

  /** 等待当前文档的编辑器就绪（onReady 并回传 office_state.ready） */
  waitForReady(filePath: string, timeoutMs = 60000): Promise<void> {
    const record = this.panels.get(filePath);
    if (!record) {
      return Promise.reject(new Error("Office 面板尚未打开"));
    }
    if (record.editorReady) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = record.readyWaiters.indexOf(waiter);
        if (index >= 0) {
          record.readyWaiters.splice(index, 1);
        }
        reject(new Error("等待 Office 编辑器就绪超时"));
      }, timeoutMs);
      const waiter = () => {
        clearTimeout(timer);
        resolve();
      };
      record.readyWaiters.push(waiter);
    });
  }

  /** 向 Webview 编辑器发起 RPC 调用（L2 提案与状态操作） */
  async rpc(filePath: string, method: string, params?: unknown, timeoutMs = 60000): Promise<any> {
    const record = this.panels.get(filePath);
    if (!record) {
      throw new Error("Office 面板尚未打开");
    }
    await this.waitForReady(filePath);
    const id = crypto.randomBytes(8).toString("hex");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        record.pending.delete(id);
        reject(new Error(`Office RPC 超时：${method}`));
      }, timeoutMs);
      record.pending.set(id, { resolve, reject, timer });
      void record.panel.webview.postMessage({
        type: "office_rpc",
        id,
        method,
        params,
      } satisfies OfficePanelEvent);
    });
  }

  /** L3：宿主 headless peer → Webview 编辑器的协同帧 */
  sendCollabFrame(filePath: string, frame: Uint8Array): void {
    const record = this.panels.get(filePath);
    if (!record || !record.webviewReady) {
      return;
    }
    void record.panel.webview.postMessage({
      type: "office_collab",
      frame: toBase64(frame),
    } satisfies OfficePanelEvent);
  }

  closePanel(filePath: string): void {
    const record = this.panels.get(filePath);
    if (!record) {
      return;
    }
    record.suppressClose = true;
    this.disposeRecord(filePath, record);
    try {
      record.panel.dispose();
    } catch {
      // 面板可能已被关闭
    }
  }

  dispose(): void {
    this.disposing = true;
    for (const filePath of [...this.panels.keys()]) {
      this.closePanel(filePath);
    }
  }

  private panelTitle(fileName: string): string {
    return `Office · ${fileName.slice(0, 48)}`;
  }

  private pushOpen(record: PanelRecord, payload: OfficeOpenPayload): void {
    record.revision += 1;
    record.editorReady = false;
    const event: OfficePanelEvent = {
      type: "office_open",
      path: payload.path,
      fileName: payload.fileName,
      format: payload.format,
      data: toBase64(payload.data),
      revision: record.revision,
      ...(payload.collab ? { collab: payload.collab } : {}),
    };
    record.lastOpen = event;
    record.panel.title = this.panelTitle(payload.fileName);
    if (record.webviewReady) {
      void record.panel.webview.postMessage(event);
    }
  }

  private attachPanel(filePath: string, panel: vscode.WebviewPanel): void {
    const record: PanelRecord = {
      panel,
      path: filePath,
      disposables: [],
      webviewReady: false,
      editorReady: false,
      revision: 0,
      readyWaiters: [],
      pending: new Map(),
      suppressClose: false,
    };
    panel.iconPath = {
      light: vscode.Uri.joinPath(this.options.extensionUri, "assets", "runfold-light.svg"),
      dark: vscode.Uri.joinPath(this.options.extensionUri, "assets", "runfold-dark.svg"),
    };
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, "dist")],
    };
    panel.webview.html = this.buildHtml(panel.webview, filePath);
    record.disposables.push(
      panel.webview.onDidReceiveMessage((message: OfficePanelCommand) => {
        this.handleCommand(filePath, record, message);
      }),
    );
    record.disposables.push(
      panel.onDidDispose(() => {
        if (this.panels.get(filePath) !== record) {
          return;
        }
        const wasSuppressed = record.suppressClose;
        this.disposeRecord(filePath, record);
        if (!wasSuppressed && !this.disposing) {
          this.options.log(`[office-panel] 用户关闭 Office 标签页 ${filePath}`);
          this.options.onUserClose(filePath);
        }
      }),
    );
    this.panels.set(filePath, record);
  }

  private handleCommand(filePath: string, record: PanelRecord, message: OfficePanelCommand): void {
    if (!message || typeof message !== "object") {
      return;
    }
    switch (message.type) {
      case "office_ready": {
        record.webviewReady = true;
        if (record.lastOpen) {
          void record.panel.webview.postMessage(record.lastOpen);
        }
        break;
      }
      case "office_rpc_result": {
        const pending = record.pending.get(message.id);
        if (!pending) {
          return;
        }
        record.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) {
          pending.resolve(message.result);
        } else {
          pending.reject(new Error(message.error ?? "Office RPC 调用失败"));
        }
        break;
      }
      case "office_collab": {
        this.options.onCollabFrame(filePath, fromBase64(message.frame));
        break;
      }
      case "office_save": {
        this.options.onSave(filePath, fromBase64(message.data), message.reason);
        break;
      }
      case "office_state": {
        if (message.ready) {
          record.editorReady = true;
          for (const waiter of record.readyWaiters.splice(0)) {
            waiter();
          }
        }
        this.options.onState(filePath, {
          ready: message.ready,
          version: message.version,
          proposals: message.proposals,
          error: message.error,
        });
        break;
      }
    }
  }

  private disposeRecord(filePath: string, record: PanelRecord): void {
    for (const pending of record.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Office 面板已关闭"));
    }
    record.pending.clear();
    for (const waiter of record.readyWaiters.splice(0)) {
      waiter();
    }
    for (const disposable of record.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // 忽略释放异常
      }
    }
    if (this.panels.get(filePath) === record) {
      this.panels.delete(filePath);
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
    const nonce = crypto.randomBytes(16).toString("hex");
    const distRoot = vscode.Uri.joinPath(this.options.extensionUri, "dist");
    const asset = (relative: string) =>
      webview.asWebviewUri(vscode.Uri.joinPath(distRoot, ...relative.split("/"))).toString();

    const importMap: Record<string, string> = {};
    for (const [specifier, relative] of Object.entries(this.loadImportMap())) {
      const normalized = relative.startsWith("dist/") ? relative.slice("dist/".length) : relative;
      importMap[specifier] = asset(normalized);
    }
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data: blob:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource} data: blob:`,
      `script-src 'nonce-${nonce}' 'wasm-unsafe-eval' ${webview.cspSource} blob:`,
      `worker-src ${webview.cspSource} blob:`,
      `connect-src ${webview.cspSource} data: blob:`,
    ].join("; ");
    const safePath = filePath.replace(/[^A-Za-z0-9_.-]/g, "_");
    const importMapJson = JSON.stringify({ imports: importMap }).replace(/</g, "\\u003c");
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <link rel="stylesheet" href="${asset("office/vendor/docx-react-styles.css")}" />
  <link rel="stylesheet" href="${asset("office/main.css")}" />
  <title>Office</title>
</head>
<body>
  <div id="root" data-view="office" data-path="${safePath}"></div>
  <script type="importmap" nonce="${nonce}">${importMapJson}</script>
  <script type="module" nonce="${nonce}" src="${asset("office/main.js")}"></script>
</body>
</html>`;
  }
}
