import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Save } from "lucide-react";
import { DocxEditor } from "@betteroffice/docx-react";
import { EditorToolbar, XlsxEditor } from "@betteroffice/xlsx-react";
import { PptxEditor } from "@betteroffice/pptx-react";
import docxZhCN from "@betteroffice/docx-i18n/zh-CN";
import xlsxZhCN from "@betteroffice/xlsx-i18n/zh-CN";
import pptxZhCN from "@betteroffice/pptx-i18n/zh-CN";
import type {
  OfficePanelEvent,
  OfficeProposalInput,
} from "@runfold/protocol";
import {
  base64ToBytes,
  bytesToBase64,
  onOfficePanelEvent,
  postOfficeCommand,
} from "./officeApi";
import { OfficeToolbar } from "./OfficeToolbar";
import { OfficeContextMenu } from "./OfficeContextMenu";
import { OfficeAddContextButton } from "./OfficeSelectionControls";
import { useOfficeColorMode } from "./office-theme";
import {
  extractSelectionAnchor,
  type DocxSelectionSnapshot,
} from "./office-anchors";
import {
  getActiveSelection,
  PPTX_SELECTION_PLUGINS,
  resetActiveSelection,
  XLSX_SELECTION_PLUGINS,
} from "./office-selection";
import { errorMessage, getOfficeEngineAdapter, type OpenedDoc } from "./office-engine";
import { useOfficePersistence } from "./office-hooks/useOfficePersistence";
import { useOfficeReveal } from "./office-hooks/useOfficeReveal";
import { useOfficeProposals } from "./office-hooks/useOfficeProposals";
import { useOfficeCollab } from "./office-hooks/useOfficeCollab";

export function OfficeView() {
  const [doc, setDoc] = useState<OpenedDoc | null>(null);
  const [status, setStatus] = useState("等待文档…");
  const [error, setError] = useState<string | null>(null);
  /** DOCX 是否有非空选区（由编辑器 onSelectionChange 同步） */
  const [docxHasSelection, setDocxHasSelection] = useState(false);
  const colorMode = useOfficeColorMode();
  /** 最近一次 DOCX 选区状态，用于获取跨段范围与段落序号 */
  const docxSelectionStateRef = useRef<DocxSelectionSnapshot | null>(null);
  const handleDocxSelectionChange = useCallback((state: DocxSelectionSnapshot | null) => {
    docxSelectionStateRef.current = state;
    setDocxHasSelection(Boolean(state?.hasSelection));
  }, []);

  const docRef = useRef<OpenedDoc | null>(null);
  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const apiRef = useRef<any>(null);

  const reportError = useCallback((message: string) => {
    setError(message);
    setStatus(message);
  }, []);

  const {
    readyApi,
    readyRef,
    handleDocumentChange,
    serializeEditorBytes,
    saveEditorBytes,
    handleDocxSave,
    handleBytesSave,
    beginOpen,
    prepareReady,
    markClean,
  } = useOfficePersistence({ docRef, apiRef, postOfficeCommand, setStatus });

  const {
    proposals,
    proposalsRef,
    busy,
    setBusy,
    postState,
    resetProposals,
    rpcPropose,
    rpcDecision,
    rpcReadState,
    decide,
  } = useOfficeProposals({
    apiRef,
    docRef,
    postOfficeCommand,
    saveEditorBytes,
    reportError,
    setError,
    setStatus,
  });

  const { applyOfficeReveal, queueReveal, flushPendingReveal } = useOfficeReveal({
    setStatus,
    reportError,
  });

  const { collabConnected, setCollabConnected, handleReplica, applyRemoteFrame, resetCollab, cleanupCollab } =
    useOfficeCollab({ postOfficeCommand, reportError });

  const handleReady = useCallback(
    (format: Parameters<typeof prepareReady>[0], revision: number, api: any) => {
      void (async () => {
        const prepared = await prepareReady(format, revision, api);
        if (!prepared) {
          return;
        }
        setStatus("就绪");
        postState(proposalsRef.current, {
          ready: true,
          ...(prepared.version ? { version: prepared.version } : {}),
        });
        flushPendingReveal(api);
      })();
    },
    [flushPendingReveal, postState, prepareReady, proposalsRef],
  );

  useEffect(() => {
    const unsubscribe = onOfficePanelEvent((event: OfficePanelEvent) => {
      if (event.type === "office_open") {
        resetCollab();
        beginOpen();
        resetActiveSelection();
        setDocxHasSelection(false);
        docxSelectionStateRef.current = null;
        queueReveal(event.reveal ?? null);
        resetProposals();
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
              const version = current
                ? await getOfficeEngineAdapter(current.format).readVersion(api)
                : undefined;
              markClean(version);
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
          queueReveal(event.target);
        }
      }
    });
    postOfficeCommand({ type: "office_ready" });
    return () => {
      unsubscribe();
      cleanupCollab();
    };
  }, [
    applyOfficeReveal,
    applyRemoteFrame,
    beginOpen,
    cleanupCollab,
    markClean,
    queueReveal,
    reportError,
    resetCollab,
    resetProposals,
    rpcDecision,
    rpcPropose,
    rpcReadState,
    serializeEditorBytes,
    setCollabConnected,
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
  }, [reportError, saveEditorBytes, setBusy, setStatus]);

  /** 把当前 Office 选区作为上下文引用发送到会话输入框 */
  const addSelectionToChat = useCallback(async () => {
    const api = apiRef.current;
    const current = docRef.current;
    if (!api || !current) {
      return;
    }
    try {
      const { anchor, emptyMessage } = await extractSelectionAnchor({
        format: current.format,
        api,
        docxSelection: docxSelectionStateRef.current,
        activeSelection: getActiveSelection(),
      });
      if (!anchor) {
        if (emptyMessage) {
          setStatus(emptyMessage);
        }
        return;
      }
      postOfficeCommand({ type: "office_add_context", anchor });
      setStatus("已将选区添加到对话");
    } catch (e) {
      reportError(`添加选区失败：${errorMessage(e)}`);
    }
  }, [reportError]);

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
        <OfficeAddContextButton
          format={doc.format}
          docxHasSelection={docxHasSelection}
          enabled={Boolean(readyApi)}
          onAddSelection={() => void addSelectionToChat()}
        />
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
      <div className="office-editor" ref={editorContainerRef}>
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
            colorMode={colorMode}
            i18n={docxZhCN as never}
            collaboration={collabOptions as any}
            onReady={(api: any) => handleReady("docx", doc.revision, api)}
            onSelectionChange={handleDocxSelectionChange}
            onDocumentChange={handleDocumentChange}
            onSave={handleDocxSave}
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
            i18n={xlsxZhCN as never}
            toolbar={
              <div className="office-formulabar">
                <EditorToolbar.FormulaBar />
              </div>
            }
            collaboration={collabOptions as any}
            plugins={XLSX_SELECTION_PLUGINS}
            onReady={(api: any) => handleReady("xlsx", doc.revision, api)}
            onDocumentChange={handleDocumentChange}
            onSave={handleBytesSave}
            onError={(err: Error) => reportError(`XLSX 错误：${err.message}`)}
          />
        ) : null}
        {doc.format === "pptx" ? (
          <PptxEditor
            key={editorKey}
            file={doc.bytes}
            fileName={doc.fileName}
            showToolbar={false}
            i18n={pptxZhCN as never}
            collaboration={collabOptions as any}
            plugins={PPTX_SELECTION_PLUGINS}
            onReady={(api: any) => handleReady("pptx", doc.revision, api)}
            onDocumentChange={handleDocumentChange}
            onSave={handleBytesSave}
            onError={(err: Error) => reportError(`PPTX 错误：${err.message}`)}
          />
        ) : null}
      </div>
      <OfficeContextMenu
        containerRef={editorContainerRef}
        format={doc.format}
        docKey={editorKey}
        api={readyApi}
        enabled={Boolean(readyApi)}
        docxHasSelection={docxHasSelection}
        onAddSelection={addSelectionToChat}
        onError={reportError}
      />
    </div>
  );
}
