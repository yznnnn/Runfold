import type {
  OfficeProposalInput,
  OfficeProposalSummary,
  OfficeSelectionAnchor,
} from "@runfold/protocol";
import { revealXlsxSelection } from "../office-selection";
import { joinNotes, parseA1, readVersionValue } from "./shared";
import type { OfficeEngineAdapter, ProposalAction, ProposalDecisionOutcome, RevealStatus } from "./types";

export const xlsxEngineAdapter: OfficeEngineAdapter = {
  format: "xlsx",
  saveErrorLabel: "保存工作簿失败",

  readVersion: readVersionValue,

  async collectProposals(
    api: any,
    _previews: Map<string, string>,
  ): Promise<OfficeProposalSummary[]> {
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
  },

  async submitProposals(api: any, inputs: OfficeProposalInput[]): Promise<void> {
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
      const sheetIndex = input.sheet ? sheets.findIndex((sheet) => sheet.name === input.sheet) : 0;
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
    const note = joinNotes(inputs.map((input) => input.note));
    const result = await api.proposeChanges({ agentId: "runfold-agent", note, edits });
    if (!result?.ok) {
      throw new Error(result?.failure?.message ?? "XLSX 提案提交失败");
    }
  },

  async decideProposals(
    api: any,
    action: ProposalAction,
    ids: string[] | undefined,
  ): Promise<ProposalDecisionOutcome> {
    const raw = await api.readProposals();
    const allIds = (raw?.proposals ?? []).map((item: any) => String(item.id));
    const targetIds = ids && ids.length > 0 ? ids.filter((id) => allIds.includes(id)) : allIds;
    for (const id of targetIds) {
      const commandId = action === "accept" ? "proposalAccept" : "proposalReject";
      const result = await api.commands.execute(commandId, { proposalId: id, force: false });
      if (result && result.ok === false) {
        throw new Error(result.failure?.message ?? `XLSX 提案操作失败：${commandId}`);
      }
    }
    return action === "accept" && targetIds.length > 0
      ? { saveReason: `proposal-${action}` }
      : {};
  },

  async applyReveal(api: any, target: OfficeSelectionAnchor, status: RevealStatus): Promise<void> {
    if (target.format !== "xlsx") {
      return;
    }
    let sheetId: string | undefined;
    try {
      const catalog = await api.readCells({ ranges: [] });
      const sheets = (catalog?.sheets ?? []) as Array<{ sheetId?: string; name?: string }>;
      sheetId = sheets.find((item) => item.name === target.sheet)?.sheetId;
    } catch {
      // 读取工作表目录失败时按未找到处理
    }
    const located = sheetId ? await revealXlsxSelection(api, sheetId, target.range) : false;
    status.setStatus(located ? "已定位到原选区" : "未找到原选区（工作表或区域可能已变更）");
  },
};
