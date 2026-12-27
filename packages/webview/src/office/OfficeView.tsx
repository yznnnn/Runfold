import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { MessageSquarePlus, Save } from "lucide-react";
import { DocxEditor } from "@betteroffice/docx-react";
import { EditorToolbar, XlsxEditor } from "@betteroffice/xlsx-react";
import { PptxEditor } from "@betteroffice/pptx-react";
import type {
  OfficeCollabConfig,
  OfficeFormat,
  OfficePanelEvent,
  OfficeProposalInput,
  OfficeProposalSummary,
  OfficeSelectionAnchor,
} from "@runfold/protocol";
import {
  base64ToBytes,
  bytesToBase64,
  onOfficePanelEvent,
  postOfficeCommand,
} from "./officeApi";
import { OfficeToolbar } from "./OfficeToolbar";
import {
  getActiveSelection,
  PPTX_SELECTION_PLUGINS,
  resetActiveSelection,
  revealPptxSelection,
  revealXlsxSelection,
  subscribeActiveSelection,
  XLSX_SELECTION_PLUGINS,
} from "./office-selection";

interface OpenedDoc {
  path: string;
  fileName: string;
  format: OfficeFormat;
  bytes: Uint8Array;
  revision: number;
  collab?: OfficeCollabConfig;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readSavedBytes(result: any): Promise<Uint8Array | null> {
  if (result instanceof ArrayBuffer) {
    return new Uint8Array(result);
  }
  if (result instanceof Uint8Array) {
    return result;
  }
  if (ArrayBuffer.isView(result)) {
    return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
  }
  if (result && typeof result.arrayBuffer === "function") {
    return new Uint8Array(await result.arrayBuffer());
  }
  return null;
}

async function readEditorVersion(api: any, format: OfficeFormat): Promise<string | undefined> {
  try {
    if (format === "docx") {
      const read = await api.readParagraphs({ view: "accepted" });
      return read?.ok ? read.version : undefined;
    }
    if (typeof api.version === "function") {
      const value = await api.version();
      return typeof value === "string" ? value : undefined;
    }
  } catch {
    // 版本读取失败不影响编辑与保存
  }
  return undefined;
}

function parseA1(cell: string): { row: number; col: number } {
  const match = /^([A-Za-z]+)(\d+)$/.exec(cell.trim());
  if (!match) {
    throw new Error(`无法解析单元格地址：${cell}`);
  }
  let col = 0;
  for (const ch of match[1].toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { row: Number(match[2]) - 1, col: col - 1 };
}

export function OfficeView() {
  const [doc, setDoc] = useState<OpenedDoc | null>(null);
  const [status, setStatus] = useState("等待文档…");
  const [error, setError] = useState<string | null>(null);
  const [proposals, setProposals] = useState<OfficeProposalSummary[]>([]);
  const [collabConnected, setCollabConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 编辑器就绪后暴露命令存储的 API，供自绘工具栏订阅与驱动 */
  const [readyApi, setReadyApi] = useState<any>(null);
  /** DOCX 是否有非空选区（由编辑器 onSelectionChange 同步） */
  const [docxHasSelection, setDocxHasSelection] = useState(false);
  /** XLSX/PPTX 的当前选区（由引擎插件 selection-change 同步） */
  const activeSelection = useSyncExternalStore(subscribeActiveSelection, getActiveSelection);
  const handleDocxSelectionChange = useCallback((state: { hasSelection?: boolean } | null) => {
    setDocxHasSelection(Boolean(state?.hasSelection));
  }, []);

  const docRef = useRef<OpenedDoc | null>(null);
  const apiRef = useRef<any>(null);
  const replicaRef = useRef<any>(null);
  const collabCleanupRef = useRef<(() => void) | null>(null);
  const proposalPreviewRef = useRef<Map<string, string>>(new Map());
  const proposalsRef = useRef<OfficeProposalSummary[]>([]);
  /** 当前编辑器是否已就绪（避免初始加载阶段误上报脏状态） */
  const readyRef = useRef(false);
  /** 当前文档未保存修改是否已上报给宿主 */
  const dirtyRef = useRef(false);
  /** 最近一次干净版本的文档版本号，初始呈现不触发脏状态 */
  const cleanVersionRef = useRef<string | null>(null);
  /** 宿主/按钮请求序列化期间屏蔽编辑器的 onSave 回调，避免保存消息递归 */
  const suppressEditorSaveCountRef = useRef(0);
  /** 文档尚未就绪时暂存的定位回跳请求，就绪后执行 */
  const pendingRevealRef = useRef<OfficeSelectionAnchor | null>(null);
  proposalsRef.current = proposals;

  const markDirty = useCallback(() => {
    if (!docRef.current || !readyRef.current || dirtyRef.current) {
      return;
    }
    dirtyRef.current = true;
    postOfficeCommand({ type: "office_dirty", dirty: true });
  }, []);

  const handleDocumentChange = useCallback(
    (change?: { version?: string }) => {
      if (!readyRef.current) {
        return;
      }
      const version = change?.version;
      if (version && cleanVersionRef.current && version === cleanVersionRef.current) {
        return;
      }
      markDirty();
    },
    [markDirty],
  );

  const reportError = useCallback((message: string) => {
    setError(message);
    setStatus(message);
  }, []);

  const postState = useCallback(
    (nextProposals: OfficeProposalSummary[], extra?: { ready?: boolean; version?: string }) => {
      postOfficeCommand({
        type: "office_state",
        proposals: nextProposals,
        ...(extra?.ready !== undefined ? { ready: extra.ready } : {}),
        ...(extra?.version ? { version: extra.version } : {}),
      });
    },
    [],
  );

  /** 统一的提案列表采集（按当前格式） */
  const collectProposals = useCallback(async (): Promise<OfficeProposalSummary[]> => {
    const api = apiRef.current;
    const current = docRef.current;
    if (!api || !current) {
      return [];
    }
    if (current.format === "docx") {
      const snapshot = await api.getProposals();
      return (snapshot.proposals ?? []).map((item: any) => ({
        id: String(item.id),
        state: item.state ?? "proposed",
        preview: proposalPreviewRef.current.get(item.id) ?? String(item.id),
      }));
    }
    if (current.format === "xlsx") {
      const result = await api.readProposals();
      return (result?.proposals ?? []).map((item: any) => ({
        id: String(item.id),
        state: "proposed",
        preview:
          (item.cells ?? [])
            .map((cell: any) => `${cell.a1}: ${cell.oldText} → ${cell.newText}`)
            .join("; ") ||
          item.note ||
          String(item.id),
      }));
    }
    const access = await api.handleAsync();
    const list = await access.listProposals();
    return (list ?? []).map((item: any) => ({
      id: String(item.id),
      state: "proposed",
      preview:
        (item.changes ?? [])
          .map((change: any) => change.summary ?? change.kind ?? "")
          .filter(Boolean)
          .join("; ") ||
        item.note ||
        String(item.id),
    }));
  }, []);

  const applyProposals = useCallback(
    async (next?: OfficeProposalSummary[]) => {
      const list = next ?? (await collectProposals());
      setProposals(list);
      postState(list);
      return list;
    },
    [collectProposals, postState],
  );

  const handleEditorSave = useCallback((bytes: Uint8Array, reason = "editor") => {
    dirtyRef.current = false;
    cleanVersionRef.current = null;
    postOfficeCommand({ type: "office_save", data: bytesToBase64(bytes), reason });
    setStatus("已保存到文件");
  }, []);

  /** 序列化编辑器当前内容；屏蔽 onSave 回调避免宿主/按钮保存时重复发消息 */
  const serializeEditorBytes = useCallback(async (api: any): Promise<Uint8Array | null> => {
    suppressEditorSaveCountRef.current += 1;
    try {
      if (typeof api.flushPendingInput === "function") {
        await api.flushPendingInput();
      }
      return await readSavedBytes(await api.save());
    } finally {
      setTimeout(() => {
        suppressEditorSaveCountRef.current = Math.max(0, suppressEditorSaveCountRef.current - 1);
      }, 0);
    }
  }, []);

  /** 调用编辑器 ref.save() 并把返回的字节写回文件 */
  const saveEditorBytes = useCallback(
    async (api: any, reason: string) => {
      const bytes = await serializeEditorBytes(api);
      if (bytes) {
        handleEditorSave(bytes, reason);
        return true;
      }
      return false;
    },
    [handleEditorSave, serializeEditorBytes],
  );

  /** 定位并高亮上下文引用的原选区 */
  const applyOfficeReveal = useCallback(
    async (api: any, target: OfficeSelectionAnchor) => {
      try {
        if (target.format === "docx") {
          const located = Boolean(await api.scrollToParagraph?.(target.paraId));
          setStatus(located ? "已定位到原选区" : "未找到原选区（内容可能已变更）");
          return;
        }
        if (target.format === "xlsx") {
          let sheetId: string | undefined;
          try {
            const catalog = await api.readCells({ ranges: [] });
            const sheets = (catalog?.sheets ?? []) as Array<{ sheetId?: string; name?: string }>;
            sheetId = sheets.find((item) => item.name === target.sheet)?.sheetId;
          } catch {
            // 读取工作表目录失败时按未找到处理
          }
          const located = sheetId ? await revealXlsxSelection(api, sheetId, target.range) : false;
          setStatus(located ? "已定位到原选区" : "未找到原选区（工作表或区域可能已变更）");
          return;
        }
        let located = false;
        try {
          located = await revealPptxSelection(api, {
            slide: target.slide,
            target: target.target,
            slideId: target.slideId,
            shapeId: target.shapeId,
            storyId: target.storyId,
            anchor: target.anchor,
            focus: target.focus,
          });
        } catch {
          located = false;
        }
        if (!located) {
          try {
            located = Boolean(api.goToSlide?.(target.slide));
          } catch {
            located = false;
          }
        }
        setStatus(located ? "已定位到原选区" : "未找到原选区（幻灯片可能已变更）");
      } catch (e) {
        reportError(`定位选区失败：${errorMessage(e)}`);
      }
    },
    [reportError],
  );

  const handleReady = useCallback(
    (format: OfficeFormat, revision: number, api: any) => {
      if (docRef.current?.revision !== revision) {
        return;
      }
      apiRef.current = api;
      setReadyApi(api);
      setStatus("就绪");
      void (async () => {
        const version = await readEditorVersion(api, format);
        if (docRef.current?.revision !== revision) {
          return;
        }
        cleanVersionRef.current = version ?? null;
        dirtyRef.current = false;
        readyRef.current = true;
        postState(proposalsRef.current, { ready: true, ...(version ? { version } : {}) });
        const pendingReveal = pendingRevealRef.current;
        if (pendingReveal) {
          pendingRevealRef.current = null;
          void applyOfficeReveal(api, pendingReveal);
        }
      })();
    },
    [applyOfficeReveal, postState],
  );

  const handleReplica = useCallback((replica: any) => {
    collabCleanupRef.current?.();
    collabCleanupRef.current = null;
    replicaRef.current = replica;
    if (!replica) {
      setCollabConnected(false);
      return;
    }
    try {
      const unsubscribe = replica.onUpdate?.((update: Uint8Array, origin: string) => {
        if (origin === "local") {
          postOfficeCommand({ type: "office_collab", frame: bytesToBase64(update) });
        }
      });
      collabCleanupRef.current = typeof unsubscribe === "function" ? unsubscribe : null;
      setCollabConnected(true);
    } catch (e) {
      setCollabConnected(false);
      reportError(`协同初始化失败：${errorMessage(e)}`);
    }
  }, []);

  const applyRemoteFrame = useCallback(async (frame: Uint8Array) => {
    const replica = replicaRef.current;
    if (!replica) {
      return;
    }
    try {
      const target = replica.async ?? replica;
      await target.applyUpdate(frame);
    } catch (e) {
      reportError(`应用远端协同更新失败：${errorMessage(e)}`);
    }
  }, []);

  /** L2：提交提案到当前编辑器 */
  const rpcPropose = useCallback(
    async (params: { proposals?: OfficeProposalInput[] } | undefined) => {
      const api = apiRef.current;
      const current = docRef.current;
      if (!api || !current) {
        throw new Error("编辑器尚未就绪");
      }
      const inputs = params?.proposals ?? [];
      if (!Array.isArray(inputs) || inputs.length === 0) {
        throw new Error("缺少提案内容 proposals");
      }
      if (current.format === "docx") {
        const read = await api.readParagraphs({ view: "accepted" });
        if (!read?.ok) {
          throw new Error(read?.failure?.message ?? "读取文档段落失败");
        }
        const identities = await api.getParagraphIdentities();
        const sessionId = String(identities?.sessionId ?? "");
        if (!sessionId) {
          throw new Error("无法获取文档会话标识");
        }
        const paragraphs = read.paragraphs as Array<{ story: string; paraId: string; text: string }>;
        const previewMap = proposalPreviewRef.current;
        const pending = inputs.map((input, index) => {
          const id = input.id || `proposal-${Date.now()}-${index}`;
          const find = input.find ?? "";
          let paragraph =
            typeof input.paragraphIndex === "number" ? paragraphs[input.paragraphIndex] : undefined;
          if (!paragraph && find) {
            paragraph = paragraphs.find((item) => item.text.includes(find));
          }
          if (!paragraph && !find) {
            paragraph = paragraphs[0];
          }
          if (!paragraph) {
            throw new Error(find ? `未找到包含「${find}」的段落` : "文档中没有可编辑的段落");
          }
          const replaceText = input.replace ?? input.value ?? "";
          previewMap.set(id, find ? `「${find}」→「${replaceText}」` : `追加「${replaceText}」`);
          const anchor = {
            kind: "session",
            sessionId,
            story: paragraph.story,
            paraId: paragraph.paraId,
          };
          const suggest = { author: "Runfold Agent", date: new Date().toISOString() };
          if (find) {
            return {
              id,
              paragraph: anchor,
              suggest,
              op: "replaceText",
              search: find,
              replaceWith: replaceText,
              occurrence: input.occurrence ?? "first",
            };
          }
          return {
            id,
            paragraph: anchor,
            suggest,
            op: "insertText",
            at: "end",
            text: replaceText,
          };
        });
        const result = await api.proposeChanges({
          expectVersion: read.version,
          proposals: pending,
        });
        if (!result?.ok) {
          throw new Error(result?.failure?.message ?? JSON.stringify(result?.failure ?? "提案失败"));
        }
        const list = await applyProposals();
        return { ok: true, proposals: list };
      }
      if (current.format === "xlsx") {
        if (typeof api.proposeChanges !== "function") {
          throw new Error("当前 XLSX 编辑器不支持提案接口");
        }
        const catalog = await api.readCells({ ranges: [] });
        if (!catalog?.ok) {
          throw new Error(catalog?.failure?.message ?? "读取工作表目录失败");
        }
        const sheets = (catalog.sheets ?? []) as Array<{ sheetId: string; name: string }>;
        const edits = inputs.map((input) => {
          const parsed = parseA1(input.cell ?? "A1");
          const sheetIndex = input.sheet
            ? sheets.findIndex((sheet) => sheet.name === input.sheet)
            : 0;
          if (sheetIndex < 0) {
            throw new Error(`未找到工作表：${input.sheet}`);
          }
          return {
            sheet: sheetIndex,
            row: parsed.row,
            col: parsed.col,
            input: input.value ?? input.replace ?? "",
          };
        });
        const note = inputs.map((input) => input.note).filter(Boolean).join("; ") || null;
        const result = await api.proposeChanges({ agentId: "runfold-agent", note, edits });
        if (!result?.ok) {
          throw new Error(result?.failure?.message ?? "XLSX 提案提交失败");
        }
        const list = await applyProposals();
        return { ok: true, proposals: list };
      }
      // pptx
      const access = await api.handleAsync();
      const edits: any[] = [];
      for (const input of inputs) {
        const find = input.find ?? "";
        if (!find) {
          throw new Error("PPTX 提案需要提供 find 文本");
        }
        const found = await api.findText({ text: find, limit: 1 });
        if (!found?.ok || !found.matches?.length) {
          throw new Error(`未找到文本「${find}」`);
        }
        const range = found.matches[0].range;
        edits.push({
          type: "replaceText",
          storyId: range.storyId,
          start: range.start,
          end: range.end,
          text: input.replace ?? input.value ?? "",
        });
      }
      const note = inputs.map((input) => input.note).filter(Boolean).join("; ") || null;
      await access.propose("runfold-agent", note, edits);
      const list = await applyProposals();
      return { ok: true, proposals: list };
    },
    [applyProposals],
  );

  /** L2：接受 / 拒绝 / 撤销提案 */
  const rpcDecision = useCallback(
    async (params: { action?: string; ids?: string[] } | undefined) => {
      const api = apiRef.current;
      const current = docRef.current;
      if (!api || !current) {
        throw new Error("编辑器尚未就绪");
      }
      const action = params?.action ?? "accept";
      if (!["accept", "reject", "withdraw"].includes(action)) {
        throw new Error(`不支持的提案操作：${action}`);
      }
      if (current.format === "docx") {
        const snapshot = await api.getProposals();
        const allIds = (snapshot.proposals ?? [])
          .filter((item: any) => item.state === "proposed")
          .map((item: any) => String(item.id));
        const targetIds =
          params?.ids && params.ids.length > 0
            ? params.ids.filter((id) => allIds.includes(id))
            : allIds;
        if (targetIds.length === 0) {
          return { ok: true, proposals: await applyProposals() };
        }
        const read = await api.readParagraphs({ view: "accepted" });
        if (!read?.ok) {
          throw new Error(read?.failure?.message ?? "读取文档版本失败");
        }
        const version = read.version;
        if (action === "withdraw") {
          const result = await api.withdrawProposals({
            expectVersion: version,
            expectPreviewVersion: snapshot.previewVersion,
            ids: targetIds,
          });
          if (!result?.ok) {
            throw new Error(result?.failure?.message ?? "撤销提案失败");
          }
        } else {
          const state = action === "accept" ? "accepted" : "rejected";
          const decision = await api.setProposalStates({
            expectVersion: version,
            expectPreviewVersion: snapshot.previewVersion,
            changes: targetIds.map((id: string) => ({ id, state })),
          });
          if (!decision?.ok) {
            throw new Error(decision?.failure?.message ?? "更新提案状态失败");
          }
          const settled = await api.withdrawProposals({
            expectVersion: version,
            expectPreviewVersion: decision.snapshot.previewVersion,
            ids: targetIds,
          });
          if (!settled?.ok) {
            throw new Error(settled?.failure?.message ?? "结算提案失败");
          }
        }
        try {
          await saveEditorBytes(api, `proposal-${action}`);
        } catch (e) {
          reportError(`保存文档失败：${errorMessage(e)}`);
        }
        const list = await applyProposals();
        return { ok: true, proposals: list };
      }
      if (current.format === "xlsx") {
        const raw = await api.readProposals();
        const allIds = (raw?.proposals ?? []).map((item: any) => String(item.id));
        const targetIds =
          params?.ids && params.ids.length > 0
            ? params.ids.filter((id) => allIds.includes(id))
            : allIds;
        for (const id of targetIds) {
          const commandId = action === "accept" ? "proposalAccept" : "proposalReject";
          const result = await api.commands.execute(commandId, { proposalId: id, force: false });
          if (result && result.ok === false) {
            throw new Error(result.failure?.message ?? `XLSX 提案操作失败：${commandId}`);
          }
        }
        if (action === "accept" && targetIds.length > 0) {
          try {
            await saveEditorBytes(api, `proposal-${action}`);
          } catch (e) {
            reportError(`保存工作簿失败：${errorMessage(e)}`);
          }
        }
        const list = await applyProposals();
        return { ok: true, proposals: list };
      }
      // pptx
      const access = await api.handleAsync();
      const raw = await access.listProposals();
      const allIds = (raw ?? []).map((item: any) => String(item.id));
      const targetIds =
        params?.ids && params.ids.length > 0
          ? params.ids.filter((id) => allIds.includes(id))
          : allIds;
      for (const id of targetIds) {
        if (action === "accept") {
          await access.acceptProposal(id, { force: false });
        } else {
          await access.rejectProposal(id);
        }
      }
      if (action === "accept" && targetIds.length > 0) {
        try {
          await saveEditorBytes(api, `proposal-${action}`);
        } catch (e) {
          reportError(`保存演示文稿失败：${errorMessage(e)}`);
        }
      }
      const list = await applyProposals();
      return { ok: true, proposals: list };
    },
    [applyProposals, reportError],
  );

  const rpcReadState = useCallback(async () => {
    const api = apiRef.current;
    const current = docRef.current;
    if (!api || !current) {
      throw new Error("编辑器尚未就绪");
    }
    const version = await readEditorVersion(api, current.format);
    const list = await applyProposals();
    return { version, proposals: list };
  }, [applyProposals]);

  useEffect(() => {
    const unsubscribe = onOfficePanelEvent((event: OfficePanelEvent) => {
      if (event.type === "office_open") {
        collabCleanupRef.current?.();
        collabCleanupRef.current = null;
        replicaRef.current = null;
        apiRef.current = null;
        setReadyApi(null);
        resetActiveSelection();
        setDocxHasSelection(false);
        pendingRevealRef.current = event.reveal ?? null;
        proposalPreviewRef.current = new Map();
        readyRef.current = false;
        dirtyRef.current = false;
        cleanVersionRef.current = null;
        suppressEditorSaveCountRef.current = 0;
        const next: OpenedDoc = {
          path: event.path,
          fileName: event.fileName,
          format: event.format,
          bytes: base64ToBytes(event.data),
          revision: event.revision,
          ...(event.collab ? { collab: event.collab } : {}),
        };
        docRef.current = next;
        setDoc(next);
        setProposals([]);
        setCollabConnected(false);
        setError(null);
        setStatus("正在加载…");
        postOfficeCommand({ type: "office_state", proposals: [], ready: false });
        return;
      }
      if (event.type === "office_rpc") {
        const { id, method, params } = event;
        void (async () => {
          try {
            let result: unknown;
            if (method === "save") {
              const api = apiRef.current;
              const current = docRef.current;
              const bytes = await serializeEditorBytes(api);
              if (!bytes) {
                throw new Error("编辑器未返回可保存内容");
              }
              const version = current ? await readEditorVersion(api, current.format) : undefined;
              dirtyRef.current = false;
              cleanVersionRef.current = version ?? null;
              result = { data: bytesToBase64(bytes) };
            } else if (method === "read_state") {
              result = await rpcReadState();
            } else if (method === "propose") {
              result = await rpcPropose(params as { proposals?: OfficeProposalInput[] });
            } else if (method === "proposal_decision") {
              result = await rpcDecision(params as { action?: string; ids?: string[] });
            } else {
              throw new Error(`不支持的 RPC 方法：${method}`);
            }
            postOfficeCommand({ type: "office_rpc_result", id, ok: true, result });
          } catch (e) {
            postOfficeCommand({
              type: "office_rpc_result",
              id,
              ok: false,
              error: errorMessage(e),
            });
          }
        })();
        return;
      }
      if (event.type === "office_collab") {
        void applyRemoteFrame(base64ToBytes(event.frame));
        return;
      }
      if (event.type === "office_collab_status") {
        setCollabConnected(event.connected);
        if (event.error) {
          reportError(event.error);
        }
        return;
      }
      if (event.type === "office_reveal") {
        const api = apiRef.current;
        const current = docRef.current;
        if (api && current && readyRef.current && current.format === event.target.format) {
          void applyOfficeReveal(api, event.target);
        } else {
          pendingRevealRef.current = event.target;
        }
      }
    });
    postOfficeCommand({ type: "office_ready" });
    return () => {
      unsubscribe();
      collabCleanupRef.current?.();
      collabCleanupRef.current = null;
    };
  }, [
    applyOfficeReveal,
    applyRemoteFrame,
    reportError,
    rpcDecision,
    rpcPropose,
    rpcReadState,
    serializeEditorBytes,
  ]);

  const manualSave = useCallback(async () => {
    const api = apiRef.current;
    if (!api) {
      return;
    }
    setBusy(true);
    try {
      const saved = await saveEditorBytes(api, "manual");
      if (saved) {
        setStatus("已保存到文件");
      }
    } catch (e) {
      reportError(`保存失败：${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  }, [reportError]);

  /** 把当前 Office 选区作为上下文引用发送到会话输入框 */
  const addSelectionToChat = useCallback(async () => {
    const api = apiRef.current;
    const current = docRef.current;
    if (!api || !current) {
      return;
    }
    try {
      let anchor: OfficeSelectionAnchor | null = null;
      if (current.format === "docx") {
        const info = await api.readSelectionInfo?.();
        const selectedText = typeof info?.selectedText === "string" ? info.selectedText.trim() : "";
        if (!info?.paraId || !selectedText) {
          setStatus("请先在文档中选中文本");
          return;
        }
        let paragraph: number | undefined;
        try {
          const read = await api.readParagraphs({ view: "accepted" });
          if (read?.ok) {
            const list = read.paragraphs as Array<{ paraId: string }>;
            const index = list.findIndex((item) => item.paraId === info.paraId);
            if (index >= 0) {
              paragraph = index + 1;
            }
          }
        } catch {
          // 段落序号仅用于展示，读取失败时退化为按 paraId 引用
        }
        anchor = {
          format: "docx",
          paraId: info.paraId,
          ...(paragraph ? { paragraph } : {}),
          quote: selectedText.slice(0, 500),
        };
      } else if (current.format === "xlsx") {
        const selection = getActiveSelection();
        if (!selection || selection.format !== "xlsx") {
          setStatus("请先选中单元格区域");
          return;
        }
        let sheet = `Sheet${selection.sheetIndex + 1}`;
        try {
          const catalog = await api.readCells({ ranges: [] });
          const sheets = (catalog?.sheets ?? []) as Array<{ sheetId?: string; name?: string }>;
          const found =
            sheets.find((item) => item.sheetId === selection.sheetId) ?? sheets[selection.sheetIndex];
          if (found?.name) {
            sheet = found.name;
          }
        } catch {
          // 读取工作表目录失败时使用回退名称
        }
        anchor = { format: "xlsx", sheet, range: selection.range };
      } else {
        const selection = getActiveSelection();
        if (!selection || selection.format !== "pptx") {
          setStatus("请先选中幻灯片元素");
          return;
        }
        let quote: string | undefined;
        if (
          selection.target === "text" &&
          selection.storyId &&
          selection.anchor !== undefined &&
          selection.focus !== undefined
        ) {
          try {
            const access = await api.handleAsync();
            const read = await access.readContent({ slideIds: [selection.slideId] });
            if (read?.ok) {
              const stories = (read.stories ?? []) as Array<{
                shapeId?: string;
                storyId?: string;
                text?: string;
              }>;
              const story =
                stories.find((item) => item.storyId === selection.storyId) ??
                stories.find((item) => item.shapeId === selection.shapeId);
              if (typeof story?.text === "string") {
                const start = Math.min(selection.anchor, selection.focus);
                const end = Math.max(selection.anchor, selection.focus);
                const text = story.text.slice(start, end).trim();
                if (text) {
                  quote = text.slice(0, 500);
                }
              }
            }
          } catch {
            // 文本摘录可选，读取失败时仅保留页码与形状锚点
          }
        }
        anchor = {
          format: "pptx",
          slide: selection.slide,
          target: selection.target,
          ...(selection.slideId ? { slideId: selection.slideId } : {}),
          ...(selection.shapeId ? { shapeId: selection.shapeId } : {}),
          ...(selection.storyId ? { storyId: selection.storyId } : {}),
          ...(selection.anchor !== undefined ? { anchor: selection.anchor } : {}),
          ...(selection.focus !== undefined ? { focus: selection.focus } : {}),
          ...(quote ? { quote } : {}),
        };
      }
      postOfficeCommand({ type: "office_add_context", anchor });
      setStatus("已将选区添加到对话");
    } catch (e) {
      reportError(`添加选区失败：${errorMessage(e)}`);
    }
  }, [reportError]);

  const decide = useCallback(
    async (action: "accept" | "reject" | "withdraw", ids?: string[]) => {
      setBusy(true);
      try {
        await rpcDecision({ action, ...(ids ? { ids } : {}) });
        setError(null);
        setStatus(
          action === "accept" ? "已接受并应用提案" : action === "reject" ? "已拒绝提案" : "已撤销提案",
        );
      } catch (e) {
        reportError(errorMessage(e));
      } finally {
        setBusy(false);
      }
    },
    [reportError, rpcDecision],
  );

  // 稳定引用：部分编辑器把 collaboration 对象作为副作用依赖，引用变化会导致副本反复重建
  const collabOptions = useMemo(() => {
    const collab = doc?.collab;
    if (!collab) {
      return undefined;
    }
    return {
      clientId: collab.clientId,
      // DOCX 的 worker 编辑器不接受 collaboration.initialUpdate，改为与 peer 各自从同一 DOCX 字节 seed（同源合并安全）
      ...(doc?.format === "docx"
        ? {}
        : { initialUpdate: base64ToBytes(collab.initialUpdate) }),
      onReplica: handleReplica,
    };
  }, [doc?.format, doc?.collab?.clientId, doc?.collab?.initialUpdate, handleReplica]);

  if (!doc) {
    return (
      <div className="office-root">
        <div className="office-placeholder">等待 Agent 打开 Office 文档…</div>
      </div>
    );
  }

  const collab = doc.collab;
  const editorKey = `${doc.path}:${doc.revision}`;
  const proposalList = proposals.filter((item) => item.state === "proposed");
  const canAddSelection =
    Boolean(readyApi) &&
    (doc.format === "docx" ? docxHasSelection : activeSelection?.format === doc.format);

  return (
    <div className="office-root">
      <div className="office-bar">
        {collab ? (
          <span className="office-badge collab">
            {collabConnected ? "实时协同已连接" : "实时协同连接中…"}
          </span>
        ) : null}
        <OfficeToolbar format={doc.format} api={readyApi} onError={reportError} />
        <span className={`office-status${error ? " error" : ""}`}>{error ?? status}</span>
        <span className="office-spacer" />
        <button
          type="button"
          className="office-tool office-add-context"
          title="添加选区到对话"
          aria-label="添加选区到对话"
          disabled={!canAddSelection}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void addSelectionToChat()}
        >
          <MessageSquarePlus size={14} />
        </button>
        <button
          type="button"
          className="office-tool office-save"
          title="保存"
          aria-label="保存"
          disabled={busy}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void manualSave()}
        >
          <Save size={14} />
        </button>
      </div>
      {proposalList.length > 0 ? (
        <div className="office-proposals">
          <div className="office-proposals-head">
            <strong>Agent 提案（{proposalList.length}）</strong>
            <span className="office-spacer" />
            <button className="office-button" disabled={busy} onClick={() => void decide("accept")}>
              接受全部
            </button>
            <button
              className="office-button secondary"
              disabled={busy}
              onClick={() => void decide("reject")}
            >
              拒绝全部
            </button>
            <button
              className="office-button danger"
              disabled={busy}
              onClick={() => void decide("withdraw")}
            >
              撤销全部
            </button>
          </div>
          {proposalList.map((item) => (
            <div className="office-proposal-item" key={item.id}>
              <span className="office-proposal-preview">{item.preview ?? item.id}</span>
              <button
                className="office-button"
                disabled={busy}
                onClick={() => void decide("accept", [item.id])}
              >
                接受
              </button>
              <button
                className="office-button secondary"
                disabled={busy}
                onClick={() => void decide("reject", [item.id])}
              >
                拒绝
              </button>
              <button
                className="office-button danger"
                disabled={busy}
                onClick={() => void decide("withdraw", [item.id])}
              >
                撤销
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <div className="office-editor">
        {doc.format === "docx" ? (
          <DocxEditor
            key={editorKey}
            documentBuffer={doc.bytes}
            documentName={doc.fileName}
            author="Runfold Agent"
            allowHostProposals
            showHostProposalsInSidebar
            showToolbar={false}
            showOutlineButton={false}
            downloadOnSave={false}
            collaboration={collabOptions as any}
            onReady={(api: any) => handleReady("docx", doc.revision, api)}
            onSelectionChange={handleDocxSelectionChange}
            onDocumentChange={handleDocumentChange}
            onSave={(buffer: ArrayBuffer) => {
              if (suppressEditorSaveCountRef.current > 0) {
                return;
              }
              handleEditorSave(new Uint8Array(buffer), "editor");
            }}
            onError={(err: Error) => reportError(`DOCX 错误：${err.message}`)}
          />
        ) : null}
        {doc.format === "xlsx" ? (
          <XlsxEditor
            key={editorKey}
            file={doc.bytes}
            fileName={doc.fileName}
            allowHostProposals
            showSheetHeaders
            toolbar={
              <div className="office-formulabar">
                <EditorToolbar.FormulaBar />
              </div>
            }
            collaboration={collabOptions as any}
            plugins={XLSX_SELECTION_PLUGINS}
            onReady={(api: any) => handleReady("xlsx", doc.revision, api)}
            onDocumentChange={handleDocumentChange}
            onSave={(bytes: Uint8Array) => {
              if (suppressEditorSaveCountRef.current > 0) {
                return;
              }
              handleEditorSave(bytes, "editor");
            }}
            onError={(err: Error) => reportError(`XLSX 错误：${err.message}`)}
          />
        ) : null}
        {doc.format === "pptx" ? (
          <PptxEditor
            key={editorKey}
            file={doc.bytes}
            fileName={doc.fileName}
            showToolbar={false}
            collaboration={collabOptions as any}
            plugins={PPTX_SELECTION_PLUGINS}
            onReady={(api: any) => handleReady("pptx", doc.revision, api)}
            onDocumentChange={handleDocumentChange}
            onSave={(bytes: Uint8Array) => {
              if (suppressEditorSaveCountRef.current > 0) {
                return;
              }
              handleEditorSave(bytes, "editor");
            }}
            onError={(err: Error) => reportError(`PPTX 错误：${err.message}`)}
          />
        ) : null}
      </div>
    </div>
  );
}
