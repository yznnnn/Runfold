import { useCallback, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import type {
  OfficePanelCommand,
  OfficeProposalInput,
  OfficeProposalSummary,
} from "@runfold/protocol";
import { errorMessage, getOfficeEngineAdapter } from "../office-engine";
import type { OpenedDoc, ProposalAction } from "../office-engine";

interface Params {
  apiRef: MutableRefObject<any>;
  docRef: MutableRefObject<OpenedDoc | null>;
  postOfficeCommand: (command: OfficePanelCommand) => void;
  saveEditorBytes: (api: any, reason: string) => Promise<boolean>;
  reportError: (message: string) => void;
  setError: (value: string | null) => void;
  setStatus: (value: string) => void;
}

/** Agent 提案的提交、列表采集与接受/拒绝/撤销流程 */
export function useOfficeProposals({
  apiRef,
  docRef,
  postOfficeCommand,
  saveEditorBytes,
  reportError,
  setError,
  setStatus,
}: Params) {
  const [proposals, setProposals] = useState<OfficeProposalSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const proposalPreviewRef = useRef<Map<string, string>>(new Map());
  const proposalsRef = useRef<OfficeProposalSummary[]>(proposals);
  proposalsRef.current = proposals;

  const postState = useCallback(
    (nextProposals: OfficeProposalSummary[], extra?: { ready?: boolean; version?: string }) => {
      postOfficeCommand({
        type: "office_state",
        proposals: nextProposals,
        ...(extra?.ready !== undefined ? { ready: extra.ready } : {}),
        ...(extra?.version ? { version: extra.version } : {}),
      });
    },
    [postOfficeCommand],
  );

  const collectProposals = useCallback(async (): Promise<OfficeProposalSummary[]> => {
    const api = apiRef.current;
    const current = docRef.current;
    if (!api || !current) {
      return [];
    }
    return getOfficeEngineAdapter(current.format).collectProposals(api, proposalPreviewRef.current);
  }, [apiRef, docRef]);

  const applyProposals = useCallback(
    async (next?: OfficeProposalSummary[]) => {
      const list = next ?? (await collectProposals());
      setProposals(list);
      postState(list);
      return list;
    },
    [collectProposals, postState],
  );

  const resetProposals = useCallback(() => {
    proposalPreviewRef.current = new Map();
    setProposals([]);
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
      const adapter = getOfficeEngineAdapter(current.format);
      await adapter.submitProposals(api, inputs, proposalPreviewRef.current);
      const list = await applyProposals();
      return { ok: true, proposals: list };
    },
    [apiRef, applyProposals, docRef],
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
      const adapter = getOfficeEngineAdapter(current.format);
      const outcome = await adapter.decideProposals(api, action as ProposalAction, params?.ids);
      if (outcome.saveReason) {
        try {
          await saveEditorBytes(api, outcome.saveReason);
        } catch (e) {
          reportError(`${adapter.saveErrorLabel}：${errorMessage(e)}`);
        }
      }
      const list = await applyProposals();
      return { ok: true, proposals: list };
    },
    [apiRef, applyProposals, docRef, reportError, saveEditorBytes],
  );

  const rpcReadState = useCallback(async () => {
    const api = apiRef.current;
    const current = docRef.current;
    if (!api || !current) {
      throw new Error("编辑器尚未就绪");
    }
    const version = await getOfficeEngineAdapter(current.format).readVersion(api);
    const list = await applyProposals();
    return { version, proposals: list };
  }, [apiRef, applyProposals, docRef]);

  const decide = useCallback(
    async (action: ProposalAction, ids?: string[]) => {
      setBusy(true);
      try {
        await rpcDecision({ action, ...(ids ? { ids } : {}) });
        setError(null);
        setStatus(
          action === "accept"
            ? "已接受并应用提案"
            : action === "reject"
              ? "已拒绝提案"
              : "已撤销提案",
        );
      } catch (e) {
        reportError(errorMessage(e));
      } finally {
        setBusy(false);
      }
    },
    [reportError, rpcDecision, setError, setStatus],
  );

  return {
    proposals,
    proposalsRef,
    busy,
    setBusy,
    postState,
    applyProposals,
    resetProposals,
    rpcPropose,
    rpcDecision,
    rpcReadState,
    decide,
  };
}
