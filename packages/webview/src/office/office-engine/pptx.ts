import type {
  OfficeProposalInput,
  OfficeProposalSummary,
  OfficeSelectionAnchor,
} from "@runfold/protocol";
import { findPptxShapeByName, type PptxShapeNode } from "../office-anchors";
import { revealPptxSelection } from "../office-selection";
import { joinNotes, readVersionValue } from "./shared";
import type { OfficeEngineAdapter, ProposalAction, ProposalDecisionOutcome, RevealStatus } from "./types";

export const pptxEngineAdapter: OfficeEngineAdapter = {
  format: "pptx",
  saveErrorLabel: "保存演示文稿失败",

  readVersion: readVersionValue,

  async collectProposals(
    api: any,
    _previews: Map<string, string>,
  ): Promise<OfficeProposalSummary[]> {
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
  },

  async submitProposals(api: any, inputs: OfficeProposalInput[]): Promise<void> {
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
    const note = joinNotes(inputs.map((input) => input.note));
    await access.propose("runfold-agent", note, edits);
  },

  async decideProposals(
    api: any,
    action: ProposalAction,
    ids: string[] | undefined,
  ): Promise<ProposalDecisionOutcome> {
    const access = await api.handleAsync();
    const raw = await access.listProposals();
    const allIds = (raw ?? []).map((item: any) => String(item.id));
    const targetIds = ids && ids.length > 0 ? ids.filter((id) => allIds.includes(id)) : allIds;
    for (const id of targetIds) {
      if (action === "accept") {
        await access.acceptProposal(id, { force: false });
      } else {
        await access.rejectProposal(id);
      }
    }
    return action === "accept" && targetIds.length > 0
      ? { saveReason: `proposal-${action}` }
      : {};
  },

  async applyReveal(api: any, target: OfficeSelectionAnchor, status: RevealStatus): Promise<void> {
    if (target.format !== "pptx") {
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
    if (!located && target.quote) {
      // 会话内 ID 可能随文件重开失效：用摘录反查当前会话的 slideId / shapeId / storyId
      try {
        const found = await api.findText?.({ text: target.quote, limit: 1 });
        if (found?.ok && found.matches?.length) {
          const range = found.matches[0]?.range as
            | {
                slideId?: string;
                shapeId?: string;
                storyId?: string;
                start?: number;
                end?: number;
              }
            | undefined;
          if (
            range?.slideId &&
            range.shapeId &&
            range.storyId &&
            typeof range.start === "number" &&
            typeof range.end === "number"
          ) {
            located = await revealPptxSelection(api, {
              slide: target.slide,
              target: "text",
              slideId: range.slideId,
              shapeId: range.shapeId,
              storyId: range.storyId,
              anchor: range.start,
              focus: range.end,
            });
          }
        }
      } catch {
        located = false;
      }
    }
    if (!located && target.target === "shape" && target.shapeName) {
      // 按页码 + 形状名称重新解析当前会话的形状 ID
      try {
        const access = await api.handleAsync();
        const read = await access.readContent({});
        if (read?.ok) {
          const slides = (read.slides ?? []) as Array<{
            id?: string;
            shapes?: PptxShapeNode[];
          }>;
          const slide = slides[target.slide - 1];
          const shape = slide && findPptxShapeByName(slide.shapes ?? [], target.shapeName);
          if (slide?.id && shape?.id) {
            located = await revealPptxSelection(api, {
              slide: target.slide,
              target: "shape",
              slideId: slide.id,
              shapeId: shape.id,
            });
          }
        }
      } catch {
        located = false;
      }
    }
    if (!located) {
      try {
        located = Boolean(api.goToSlide?.(target.slide));
      } catch {
        located = false;
      }
    }
    status.setStatus(located ? "已定位到原选区" : "未找到原选区（幻灯片可能已变更）");
  },
};
