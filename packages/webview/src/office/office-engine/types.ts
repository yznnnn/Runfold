import type {
  OfficeCollabConfig,
  OfficeFormat,
  OfficeProposalInput,
  OfficeProposalSummary,
  OfficeSelectionAnchor,
} from "@runfold/protocol";

export interface OpenedDoc {
  path: string;
  fileName: string;
  format: OfficeFormat;
  bytes: Uint8Array;
  revision: number;
  collab?: OfficeCollabConfig;
}

export type ProposalAction = "accept" | "reject" | "withdraw";

export interface RevealStatus {
  setStatus: (message: string) => void;
}

export interface ProposalDecisionOutcome {
  /** 非空时表示文档内容已变化，需要按该原因序列化并写回文件 */
  saveReason?: string;
}

/**
 * 各格式引擎适配层：隔离 BetterOffice 的 API 差异、命令 id 与提案/定位流程，
 * UI 与 hooks 只通过该统一接口访问编辑器。
 */
export interface OfficeEngineAdapter {
  format: OfficeFormat;
  /** 保存失败时的提示前缀，例如“保存工作簿失败” */
  saveErrorLabel: string;
  readVersion(api: any): Promise<string | undefined>;
  collectProposals(
    api: any,
    previews: Map<string, string>,
  ): Promise<OfficeProposalSummary[]>;
  submitProposals(
    api: any,
    inputs: OfficeProposalInput[],
    previews: Map<string, string>,
  ): Promise<void>;
  decideProposals(
    api: any,
    action: ProposalAction,
    ids: string[] | undefined,
  ): Promise<ProposalDecisionOutcome>;
  applyReveal(api: any, target: OfficeSelectionAnchor, status: RevealStatus): Promise<void>;
}
