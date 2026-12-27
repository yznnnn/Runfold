import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as vscode from "vscode";
import type {
  OfficeFormat,
  OfficeProposalInput,
  OfficeProposalSummary,
} from "@runfold/protocol";
import { OfficePanelManager, type OfficeOpenPayload } from "./panel.ts";
import { backfillXlsxChartCaches } from "./xlsx-chart-cache.ts";

export interface OfficeManagerOptions {
  extensionUri: vscode.Uri;
  log: (line: string) => void;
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

function detectFormat(filePath: string): OfficeFormat {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".docx") {
    return "docx";
  }
  if (ext === ".xlsx") {
    return "xlsx";
  }
  if (ext === ".pptx") {
    return "pptx";
  }
  throw new Error(`不支持的 Office 文件类型：${ext || "(无扩展名)"}（支持 .docx / .xlsx / .pptx）`);
}

/**
 * Office 文档子系统门面：
 * - L1：headless 读写文件 + 面板渲染/重载（结果同步）
 * - L2：把提案经 RPC 提交给 Webview 中的实时编辑器（过程同步）
 * - L3：headless peer 与 Webview 编辑器经 postMessage 交换 Yrs 更新（实时协同）
 */
export class OfficeManager {
  private readonly panel: OfficePanelManager;
  private readonly docs = new Map<string, OfficeDocumentState>();
  private readonly peerSessions = new Set<string>();
  private readonly collabQueues = new Map<string, Promise<void>>();
  private peerPromise: Promise<any> | null = null;
  private disposed = false;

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
      onUserClose: (filePath) => {
        this.releaseDocument(filePath);
      },
    });
  }

  dispose(): void {
    this.disposed = true;
    this.panel.dispose();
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
    const format = detectFormat(filePath);
    const existing = this.docs.get(filePath);
    const collab = options.collab ?? existing?.collab ?? false;
    await this.ensurePeer(filePath, format);
    const rawData = new Uint8Array(await fs.promises.readFile(filePath));
    const data = await this.preparePanelBytes(filePath, format, rawData);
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
    const state: OfficeDocumentState = {
      path: filePath,
      fileName: path.basename(filePath),
      format,
      collab,
      proposals: collab ? (existing?.proposals ?? []) : [],
      version: collab ? (existing?.version ?? undefined) : undefined,
    };
    this.docs.set(filePath, state);
    if (this.panel.isOpen(filePath)) {
      this.panel.reload(payload);
    } else {
      this.panel.open(payload);
    }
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

  /** L1：读取文档内容（headless 解析） */
  async read(
    inputPath: string,
    options: { sheet?: string; range?: string; limit?: number } = {},
  ): Promise<unknown> {
    const filePath = resolveFilePath(inputPath);
    const format = detectFormat(filePath);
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
    const format = detectFormat(filePath);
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
    if (collab) {
      this.options.log(
        `[office] 协同模式编辑 ${path.basename(filePath)}，已保存 ${saved.length} 字节`,
      );
      return { ...result, path: filePath, mode: "collab", savedBytes: saved.length };
    }
    const payload: OfficeOpenPayload = {
      path: filePath,
      fileName: path.basename(filePath),
      format,
      data: await this.preparePanelBytes(filePath, format, saved),
    };
    this.docs.set(filePath, {
      path: filePath,
      fileName: path.basename(filePath),
      format,
      collab: false,
      proposals: [],
    });
    if (this.panel.isOpen(filePath)) {
      this.panel.reload(payload);
    } else {
      this.panel.open(payload);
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
    const format = detectFormat(filePath);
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
    const format = detectFormat(filePath);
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
    const format = detectFormat(filePath);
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
    const format = detectFormat(filePath);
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
      this.docs.set(filePath, {
        path: filePath,
        fileName: path.basename(filePath),
        format,
        collab: false,
        proposals: [],
      });
      this.panel.reload({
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

  private async ensurePeer(filePath: string, format: OfficeFormat): Promise<void> {
    if (this.peerSessions.has(filePath)) {
      return;
    }
    const peer = await this.loadPeer();
    const data = new Uint8Array(await fs.promises.readFile(filePath));
    const opened = await peer.openSession({ path: filePath, format, data });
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
    try {
      await fs.promises.writeFile(filePath, data);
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
