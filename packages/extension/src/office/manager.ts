import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as vscode from "vscode";
import type {
  OfficeFormat,
  OfficeProposalInput,
  OfficeProposalSummary,
  OfficeSelectionAnchor,
} from "@runfold/protocol";
import {
  OFFICE_VIEW_TYPES,
  OfficePanelManager,
  officeViewType,
  type OfficeOpenPayload,
} from "./panel.ts";
import { OfficeEditorProvider, type OfficeCustomDocument } from "./editor-provider.ts";
import { detectOfficeFormat, officeFilePathFromUri, officeUriForPath } from "./paths.ts";
import { backfillXlsxChartCaches } from "./xlsx-chart-cache.ts";

export interface OfficeManagerOptions {
  extensionUri: vscode.Uri;
  log: (line: string) => void;
  /** 用户在 Office 编辑器中将当前选区添加到对话 */
  onAddContext: (filePath: string, anchor: OfficeSelectionAnchor) => void;
}

export interface OfficeDocumentState {
  path: string;
  fileName: string;
  format: OfficeFormat;
  collab: boolean;
  proposals: OfficeProposalSummary[];
  version?: string;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveFilePath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("路径不能为空");
  }
  const candidates: string[] = [];
  if (path.isAbsolute(trimmed)) {
    candidates.push(trimmed);
  } else {
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const folder of folders) {
      candidates.push(path.join(folder.uri.fsPath, trimmed));
    }
    if (folders.length === 0) {
      candidates.push(path.resolve(trimmed));
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`文件不存在：${trimmed}`);
}

/**
 * Office 文档子系统门面：
 * - L1：headless 读写文件 + 面板渲染/重载（结果同步）
 * - L2：把提案经 RPC 提交给 Webview 中的实时编辑器（过程同步）
 * - L3：headless peer 与 Webview 编辑器经 postMessage 交换 Yrs 更新（实时协同）
 * 所有打开入口（Explorer、会话链接、office_* 工具）最终都通过 VS Code 自定义编辑器进入面板。
 */
export class OfficeManager {
  private readonly panel: OfficePanelManager;
  private readonly editorProvider: OfficeEditorProvider;
  private readonly docs = new Map<string, OfficeDocumentState>();
  private readonly peerSessions = new Set<string>();
  private readonly pendingReveals = new Map<string, OfficeSelectionAnchor>();
  private readonly collabQueues = new Map<string, Promise<void>>();
  private peerPromise: Promise<any> | null = null;

  constructor(private readonly options: OfficeManagerOptions) {
    this.panel = new OfficePanelManager({
      extensionUri: options.extensionUri,
      log: options.log,
      onCollabFrame: (filePath, frame) => {
        this.enqueueCollabFrame(filePath, frame);
      },
      onSave: (filePath, data, reason) => {
        void this.handlePanelSave(filePath, data, reason);
      },
      onDirty: (filePath, dirty) => {
        if (dirty) {
          this.editorProvider.markDocumentDirtyByPath(filePath);
        }
      },
      onState: (filePath, state) => {
        const doc = this.docs.get(filePath);
        if (!doc) {
          return;
        }
        if (state.proposals) {
          doc.proposals = state.proposals;
        }
        if (state.version) {
          doc.version = state.version;
        }
        if (state.error) {
          this.options.log(`[office] ${path.basename(filePath)} 状态错误：${state.error}`);
        }
      },
      onAddContext: (filePath, anchor) => {
        this.options.onAddContext(filePath, anchor);
      },
      onUserClose: (filePath) => {
        this.releaseDocument(filePath);
      },
    });
    this.editorProvider = new OfficeEditorProvider({
      resolveEditor: (document, panel) => this.resolveEditor(document, panel),
      saveDocument: (document, destination) => this.saveDocument(document, destination),
      revertDocument: (document) => this.revertDocument(document),
    });
  }

  /** 注册 docx / xlsx / pptx 的 VS Code 自定义编辑器提供器 */
  registerCustomEditors(): vscode.Disposable[] {
    return Object.values(OFFICE_VIEW_TYPES).map((viewType) =>
      vscode.window.registerCustomEditorProvider(viewType, this.editorProvider, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
    );
  }

  dispose(): void {
    this.panel.dispose();
    this.editorProvider.dispose();
    const paths = [...this.peerSessions];
    this.peerSessions.clear();
    void this.loadPeer()
      .then((peer) => {
        for (const filePath of paths) {
          try {
            peer.stopCollab(filePath);
            peer.closeSession(filePath);
          } catch {
            // 忽略释放异常
          }
        }
      })
      .catch(() => {
        // 扩展退出阶段忽略加载异常
      });
  }

  /** L1：打开文档（渲染结果）；collab=true 时同时开启 L3 实时协同 */
  async open(inputPath: string, options: { collab?: boolean } = {}): Promise<{
    path: string;
    fileName: string;
    format: OfficeFormat;
    collab: boolean;
    version?: string;
  }> {
    const filePath = resolveFilePath(inputPath);
    const format = detectOfficeFormat(filePath);
    const existing = this.docs.get(filePath);
    const collab = options.collab ?? existing?.collab ?? false;
    if (this.panel.isOpen(filePath)) {
      const payload = await this.preparePayload(filePath, format, collab);
      const state = this.updateDocumentState(filePath, format, collab, existing);
      this.panel.reload(filePath, payload);
      this.options.log(
        `[office] 打开 ${path.basename(filePath)} (${format})${collab ? " [协同模式]" : ""}`,
      );
      return {
        path: filePath,
        fileName: state.fileName,
        format,
        collab,
        ...(state.version ? { version: state.version } : {}),
      };
    }
    const state = this.updateDocumentState(filePath, format, collab, existing);
    try {
      await vscode.commands.executeCommand(
        "vscode.openWith",
        officeUriForPath(filePath),
        officeViewType(format),
        {
          viewColumn: vscode.ViewColumn.Beside,
          preserveFocus: true,
          preview: false,
        },
      );
    } catch (error) {
      if (existing) {
        this.docs.set(filePath, existing);
      } else {
        this.docs.delete(filePath);
      }
      throw error;
    }
    const current = this.docs.get(filePath) ?? state;
    return {
      path: filePath,
      fileName: current.fileName,
      format,
      collab: current.collab,
      ...(current.version ? { version: current.version } : {}),
    };
  }

  /** 从会话链接等 UI 入口打开 Office 文件（已打开时直接聚焦，并可定位到指定选区） */
  async openUri(
    uri: vscode.Uri,
    options: {
      viewColumn?: vscode.ViewColumn;
      preserveFocus?: boolean;
      reveal?: OfficeSelectionAnchor;
    } = {},
  ): Promise<void> {
    const filePath = officeFilePathFromUri(uri);
    const format = detectOfficeFormat(filePath);
    if (this.panel.isOpen(filePath)) {
      this.panel.reveal(filePath, options.viewColumn, options.preserveFocus ?? false);
      if (options.reveal) {
        this.panel.revealSelection(filePath, options.reveal);
      }
      return;
    }
    if (options.reveal) {
      this.pendingReveals.set(filePath, options.reveal);
    }
    const showOptions: vscode.TextDocumentShowOptions = {
      preserveFocus: options.preserveFocus ?? false,
      preview: false,
    };
    if (options.viewColumn !== undefined) {
      showOptions.viewColumn = options.viewColumn;
    }
    try {
      await vscode.commands.executeCommand(
        "vscode.openWith",
        uri,
        officeViewType(format),
        showOptions,
      );
    } catch (error) {
      this.pendingReveals.delete(filePath);
      throw error;
    }
  }

  /** L1：读取文档内容（headless 解析） */
  async read(
    inputPath: string,
    options: { sheet?: string; range?: string; limit?: number } = {},
  ): Promise<unknown> {
    const filePath = resolveFilePath(inputPath);
    const format = detectOfficeFormat(filePath);
    await this.ensurePeer(filePath, format);
    const peer = await this.loadPeer();
    return peer.readSession(filePath, options);
  }

  /** L1/L3：直接编辑文件；协同模式下修改经 CRDT 实时同步到 Webview，否则重载面板 */
  async edit(
    inputPath: string,
    inputs: OfficeProposalInput[],
  ): Promise<Record<string, unknown>> {
    const filePath = resolveFilePath(inputPath);
    const format = detectOfficeFormat(filePath);
    await this.ensurePeer(filePath, format);
    const peer = await this.loadPeer();
    const state = this.docs.get(filePath);
    const collab = Boolean(state?.collab && this.panel.isOpen(filePath));
    if (collab) {
      await this.panel.waitForReady(filePath);
    }
    const result = peer.editSession(filePath, inputs);
    const saved: Uint8Array = await peer.saveSession(filePath);
    await fs.promises.writeFile(filePath, saved);
    this.editorProvider.updateDocumentBytes(filePath, saved);
    if (collab) {
      this.options.log(
        `[office] 协同模式编辑 ${path.basename(filePath)}，已保存 ${saved.length} 字节`,
      );
      return { ...result, path: filePath, mode: "collab", savedBytes: saved.length };
    }
    this.updateDocumentState(filePath, format, false, state);
    if (this.panel.isOpen(filePath)) {
      const payload: OfficeOpenPayload = {
        path: filePath,
        fileName: path.basename(filePath),
        format,
        data: await this.preparePanelBytes(filePath, format, saved),
      };
      this.panel.reload(filePath, payload);
    } else {
      await this.open(filePath);
    }
    this.options.log(
      `[office] 编辑 ${path.basename(filePath)} 并保存 ${saved.length} 字节，面板已重载`,
    );
    return { ...result, path: filePath, mode: "reload", savedBytes: saved.length };
  }

  /** L2：向 Webview 实时编辑器提交提案（tracked changes） */
  async propose(
    inputPath: string,
    proposals: OfficeProposalInput[],
  ): Promise<{ ok: boolean; proposals: OfficeProposalSummary[] }> {
    const filePath = resolveFilePath(inputPath);
    const format = detectOfficeFormat(filePath);
    if (!this.panel.isOpen(filePath)) {
      await this.open(filePath, { collab: this.docs.get(filePath)?.collab ?? false });
    }
    const result = await this.panel.rpc(filePath, "propose", { proposals });
    const state = this.ensureState(filePath, format);
    state.proposals = result?.proposals ?? [];
    return { ok: true, proposals: state.proposals };
  }

  /** L2：接受 / 拒绝 / 撤销提案 */
  async decide(
    inputPath: string,
    action: "accept" | "reject" | "withdraw",
    ids?: string[],
  ): Promise<{ ok: boolean; proposals: OfficeProposalSummary[] }> {
    const filePath = resolveFilePath(inputPath);
    const format = detectOfficeFormat(filePath);
    if (!this.panel.isOpen(filePath)) {
      throw new Error("该文档尚未在 Office 面板中打开，无法操作提案");
    }
    const result = await this.panel.rpc(filePath, "proposal_decision", {
      action,
      ...(ids && ids.length > 0 ? { ids } : {}),
    });
    const state = this.ensureState(filePath, format);
    state.proposals = result?.proposals ?? [];
    return { ok: true, proposals: state.proposals };
  }

  /** L2：读取当前文档状态（版本与提案列表） */
  async state(inputPath: string): Promise<Record<string, unknown>> {
    const filePath = resolveFilePath(inputPath);
    const format = detectOfficeFormat(filePath);
    const doc = this.docs.get(filePath);
    if (!this.panel.isOpen(filePath)) {
      return {
        path: filePath,
        format,
        panelOpen: false,
        collab: false,
        proposals: [],
      };
    }
    const live = await this.panel.rpc(filePath, "read_state", {});
    const state = this.ensureState(filePath, format);
    if (live?.proposals) {
      state.proposals = live.proposals;
    }
    if (live?.version) {
      state.version = live.version;
    }
    return {
      path: filePath,
      format,
      panelOpen: true,
      collab: Boolean(doc?.collab),
      version: state.version,
      proposals: state.proposals,
    };
  }

  /** L3：启动 / 停止实时协同 */
  async collab(
    inputPath: string,
    action: "start" | "stop" | "status",
  ): Promise<Record<string, unknown>> {
    const filePath = resolveFilePath(inputPath);
    const format = detectOfficeFormat(filePath);
    const doc = this.docs.get(filePath);
    if (action === "status") {
      return {
        path: filePath,
        format,
        panelOpen: this.panel.isOpen(filePath),
        collab: Boolean(doc?.collab),
        proposals: doc?.proposals ?? [],
        version: doc?.version,
      };
    }
    if (action === "start") {
      const info = await this.open(filePath, { collab: true });
      return { ...info, collab: true, message: "实时协同已开启，Agent 的编辑将直接同步到编辑器" };
    }
    const peer = await this.loadPeer();
    peer.stopCollab(filePath);
    if (this.panel.isOpen(filePath)) {
      const raw = new Uint8Array(await fs.promises.readFile(filePath));
      const data = await this.preparePanelBytes(filePath, format, raw);
      this.updateDocumentState(filePath, format, false, doc);
      this.panel.reload(filePath, {
        path: filePath,
        fileName: path.basename(filePath),
        format,
        data,
      });
    } else if (doc) {
      doc.collab = false;
    }
    return { path: filePath, format, collab: false, message: "已停止实时协同" };
  }

  /** 关闭面板与 headless 会话 */
  close(inputPath: string): Record<string, unknown> {
    const filePath = resolveFilePath(inputPath);
    this.panel.closePanel(filePath);
    this.releaseDocument(filePath);
    return { path: filePath, closed: true };
  }

  private async resolveEditor(
    document: OfficeCustomDocument,
    panel: vscode.WebviewPanel,
  ): Promise<void> {
    const filePath = document.filePath;
    const format = document.format;
    this.panel.attach(filePath, panel);
    const existing = this.docs.get(filePath);
    const collab = existing?.collab ?? false;
    this.updateDocumentState(filePath, format, collab, existing);
    let payload: OfficeOpenPayload;
    try {
      payload = await this.preparePayload(filePath, format, collab, document.bytes);
    } catch (error) {
      this.options.log(
        `[office] 准备 ${document.fileName} 面板失败，使用原始字节：${errorMessage(error)}`,
      );
      payload = {
        path: filePath,
        fileName: document.fileName,
        format,
        data: document.bytes,
      };
    }
    if (!this.panel.isOpen(filePath)) {
      this.releaseDocument(filePath);
      return;
    }
    const pendingReveal = this.pendingReveals.get(filePath);
    if (pendingReveal) {
      this.pendingReveals.delete(filePath);
      payload = { ...payload, reveal: pendingReveal };
    }
    this.panel.pushOpen(filePath, payload);
    this.options.log(
      `[office] 打开 ${document.fileName} (${format})${collab ? " [协同模式]" : ""}`,
    );
  }

  private async saveDocument(
    document: OfficeCustomDocument,
    destination?: vscode.Uri,
  ): Promise<void> {
    const targetUri = destination ?? document.uri;
    const targetPath = destination ? officeFilePathFromUri(destination) : document.filePath;
    // VS Code 保存（Ctrl+S / 自动保存 / 关闭前保存）时向已打开的 Webview 获取最新序列化字节
    const latest = await this.snapshotEditorBytes(document.filePath);
    if (latest) {
      document.bytes = latest;
      this.editorProvider.updateDocumentBytes(document.filePath, latest);
    }
    await vscode.workspace.fs.writeFile(targetUri, document.bytes);
    if (!destination) {
      this.editorProvider.updateDocumentBytes(targetPath, document.bytes);
      const doc = this.docs.get(targetPath);
      if (doc && !doc.collab && this.peerSessions.has(targetPath)) {
        // 文件已由自定义编辑器保存，旧 headless 会话状态过期，下次操作时重新打开
        const peer = await this.loadPeer();
        peer.closeSession(targetPath);
        this.peerSessions.delete(targetPath);
      }
    }
    this.options.log(
      `[office] 已写入 ${path.basename(targetPath)}（${document.bytes.length} 字节，原因：${destination ? "VS Code 另存为" : "VS Code 保存"}）`,
    );
  }

  private async revertDocument(document: OfficeCustomDocument): Promise<void> {
    const filePath = document.filePath;
    const format = document.format;
    const state = this.docs.get(filePath);
    if (this.peerSessions.has(filePath)) {
      const peer = await this.loadPeer();
      peer.stopCollab(filePath);
      peer.closeSession(filePath);
      this.peerSessions.delete(filePath);
    }
    this.updateDocumentState(filePath, format, false, state);
    this.editorProvider.updateDocumentBytes(filePath, document.bytes);
    if (this.panel.isOpen(filePath)) {
      const payload = await this.preparePayload(filePath, format, false, document.bytes);
      if (this.panel.isOpen(filePath)) {
        this.panel.reload(filePath, payload);
      }
    }
    this.options.log(
      `[office] 已还原 ${document.fileName}（${document.bytes.length} 字节，原因：VS Code Revert）`,
    );
  }

  /** 统一准备打开负载：headless peer + xlsx 图表缓存 + 协同初始化 */
  private async preparePayload(
    filePath: string,
    format: OfficeFormat,
    collab: boolean,
    rawData?: Uint8Array,
  ): Promise<OfficeOpenPayload> {
    await this.ensurePeer(filePath, format, rawData);
    const existing = this.docs.get(filePath);
    const raw = rawData ?? new Uint8Array(await fs.promises.readFile(filePath));
    const data = await this.preparePanelBytes(filePath, format, raw);
    const payload: OfficeOpenPayload = {
      path: filePath,
      fileName: path.basename(filePath),
      format,
      data,
    };
    if (collab) {
      const peer = await this.loadPeer();
      const clientId = Math.floor(Math.random() * 0x7fffffff) + 1;
      const collabInfo = peer.startCollab(filePath, (frame: Uint8Array) => {
        this.panel.sendCollabFrame(filePath, frame);
      });
      payload.collab = {
        clientId,
        initialUpdate: toBase64(collabInfo.initialUpdate),
        roomId: `${format}:${path.basename(filePath)}`,
      };
    } else if (existing?.collab) {
      const peer = await this.loadPeer();
      peer.stopCollab(filePath);
    }
    return payload;
  }

  /** 打开/重载前为 XLSX 图表补齐缓存值（仅影响面板展示字节） */
  private async preparePanelBytes(
    filePath: string,
    format: OfficeFormat,
    data: Uint8Array,
  ): Promise<Uint8Array> {
    if (format !== "xlsx") {
      return data;
    }
    try {
      const peer = await this.loadPeer();
      const result = backfillXlsxChartCaches(data, (sheet, range) =>
        peer.readXlsxRangeValues(filePath, sheet, range),
      );
      if (result.changed) {
        this.options.log(
          `[office] 已为 ${path.basename(filePath)} 补齐 ${result.filled} 处图表缓存值`,
        );
      }
      return result.data;
    } catch (error) {
      this.options.log(`[office] 图表缓存补齐跳过：${errorMessage(error)}`);
      return data;
    }
  }

  private updateDocumentState(
    filePath: string,
    format: OfficeFormat,
    collab: boolean,
    existing?: OfficeDocumentState,
  ): OfficeDocumentState {
    const state: OfficeDocumentState = {
      path: filePath,
      fileName: path.basename(filePath),
      format,
      collab,
      proposals: collab ? (existing?.proposals ?? []) : [],
      version: collab ? existing?.version : undefined,
    };
    this.docs.set(filePath, state);
    return state;
  }

  private ensureState(filePath: string, format: OfficeFormat): OfficeDocumentState {
    const existing = this.docs.get(filePath);
    if (existing) {
      return existing;
    }
    const created: OfficeDocumentState = {
      path: filePath,
      fileName: path.basename(filePath),
      format,
      collab: false,
      proposals: [],
    };
    this.docs.set(filePath, created);
    return created;
  }

  private async ensurePeer(filePath: string, format: OfficeFormat, data?: Uint8Array): Promise<void> {
    if (this.peerSessions.has(filePath)) {
      return;
    }
    const peer = await this.loadPeer();
    const bytes = data ?? new Uint8Array(await fs.promises.readFile(filePath));
    const opened = await peer.openSession({ path: filePath, format, data: bytes });
    this.peerSessions.add(filePath);
    this.options.log(
      `[office] headless peer 已打开 ${path.basename(filePath)} (${format}) version=${opened.version}`,
    );
  }

  private loadPeer(): Promise<any> {
    if (!this.peerPromise) {
      const peerFile = path.join(this.options.extensionUri.fsPath, "dist", "office-peer.mjs");
      const peerUrl = pathToFileURL(peerFile).href;
      const dynamicImport = new Function("u", "return import(u)") as (
        url: string,
      ) => Promise<any>;
      this.peerPromise = dynamicImport(peerUrl).catch((error) => {
        this.peerPromise = null;
        throw error;
      });
    }
    return this.peerPromise;
  }

  private enqueueCollabFrame(filePath: string, frame: Uint8Array): void {
    if (!this.peerSessions.has(filePath)) {
      return;
    }
    const previous = this.collabQueues.get(filePath) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        const peer = await this.loadPeer();
        await peer.applyRemoteUpdate(filePath, frame);
      })
      .catch((error) => {
        this.options.log(`[office] 应用协同更新失败：${errorMessage(error)}`);
      });
    this.collabQueues.set(filePath, next);
  }

  private async handlePanelSave(
    filePath: string,
    data: Uint8Array,
    reason?: string,
  ): Promise<void> {
    if (await this.saveThroughEditor(filePath, data, reason)) {
      return;
    }
    try {
      await fs.promises.writeFile(filePath, data);
      this.editorProvider.updateDocumentBytes(filePath, data);
      const doc = this.docs.get(filePath);
      if (doc && !doc.collab && this.peerSessions.has(filePath)) {
        // L2 提案结算或用户手动保存后文件已更新，旧的 headless 会话状态过期，下次操作时重新打开
        const peer = await this.loadPeer();
        peer.closeSession(filePath);
        this.peerSessions.delete(filePath);
      }
      this.options.log(
        `[office] 已写入 ${path.basename(filePath)}（${data.length} 字节，原因：${reason ?? "editor"}）`,
      );
    } catch (error) {
      this.options.log(`[office] 写入文件失败：${errorMessage(error)}`);
    }
  }

  /**
   * Webview 触发的保存经由 VS Code 保存管线完成：
   * 先更新文档字节并确保标记为脏，再调用 workspace.save 走 saveCustomDocument 持久化，
   * 这样文件写入与 VS Code 脏状态清理保持一致。
   */
  private async saveThroughEditor(
    filePath: string,
    data: Uint8Array,
    reason?: string,
  ): Promise<boolean> {
    const document = this.editorProvider.findDocument(filePath);
    if (!document) {
      return false;
    }
    this.editorProvider.updateDocumentBytes(filePath, data);
    this.editorProvider.markDocumentDirtyByPath(filePath);
    this.options.log(
      `[office] 编辑器保存 ${path.basename(filePath)}（原因：${reason ?? "editor"}），交由 VS Code 持久化`,
    );
    try {
      let saved = await vscode.workspace.save(document.uri);
      if (!saved) {
        // 等待 VS Code 处理完脏事件后重试一次
        await new Promise((resolve) => setTimeout(resolve, 0));
        saved = await vscode.workspace.save(document.uri);
      }
      if (saved) {
        return true;
      }
      this.options.log(
        `[office] VS Code 保存未返回结果，回退直接写入 ${path.basename(filePath)}`,
      );
    } catch (error) {
      this.options.log(`[office] VS Code 保存失败，回退直接写入：${errorMessage(error)}`);
    }
    return false;
  }

  /** 向已就绪的 Webview 编辑器请求当前内容的序列化字节 */
  private async snapshotEditorBytes(filePath: string): Promise<Uint8Array | null> {
    if (!this.panel.isOpen(filePath) || !this.panel.isReady(filePath)) {
      return null;
    }
    try {
      const result = await this.panel.rpc(filePath, "save", {}, 15000);
      if (result && typeof result.data === "string") {
        return new Uint8Array(Buffer.from(result.data, "base64"));
      }
    } catch (error) {
      this.options.log(`[office] 获取编辑器最新内容失败：${errorMessage(error)}`);
    }
    return null;
  }

  private releaseDocument(filePath: string): void {
    this.docs.delete(filePath);
    this.collabQueues.delete(filePath);
    if (!this.peerSessions.has(filePath)) {
      return;
    }
    this.peerSessions.delete(filePath);
    void this.loadPeer()
      .then((peer) => {
        peer.stopCollab(filePath);
        peer.closeSession(filePath);
      })
      .catch(() => {
        // 忽略
      });
  }
}
