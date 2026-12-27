import type {
  OfficeProposalInput,
  OfficeProposalSummary,
  OfficeSelectionAnchor,
} from "@runfold/protocol";
import type { OfficeEngineAdapter, ProposalAction, ProposalDecisionOutcome, RevealStatus } from "./types";

async function readAcceptedParagraphs(api: any): Promise<any> {
  const read = await api.readParagraphs({ view: "accepted" });
  if (!read?.ok) {
    throw new Error(read?.failure?.message ?? "读取文档段落失败");
  }
  return read;
}

export const docxEngineAdapter: OfficeEngineAdapter = {
  format: "docx",
  saveErrorLabel: "保存文档失败",

  async readVersion(api: any): Promise<string | undefined> {
    try {
      const read = await api.readParagraphs({ view: "accepted" });
      return read?.ok ? read.version : undefined;
    } catch {
      return undefined;
    }
  },

  async collectProposals(
    api: any,
    previews: Map<string, string>,
  ): Promise<OfficeProposalSummary[]> {
    const snapshot = await api.getProposals();
    return (snapshot.proposals ?? []).map((item: any) => ({
      id: String(item.id),
      state: item.state ?? "proposed",
      preview: previews.get(item.id) ?? String(item.id),
    }));
  },

  async submitProposals(
    api: any,
    inputs: OfficeProposalInput[],
    previews: Map<string, string>,
  ): Promise<void> {
    const read = await readAcceptedParagraphs(api);
    const identities = await api.getParagraphIdentities();
    const sessionId = String(identities?.sessionId ?? "");
    if (!sessionId) {
      throw new Error("无法获取文档会话标识");
    }
    const paragraphs = read.paragraphs as Array<{ story: string; paraId: string; text: string }>;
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
      previews.set(id, find ? `「${find}」→「${replaceText}」` : `追加「${replaceText}」`);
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
  },

  async decideProposals(
    api: any,
    action: ProposalAction,
    ids: string[] | undefined,
  ): Promise<ProposalDecisionOutcome> {
    const snapshot = await api.getProposals();
    const allIds = (snapshot.proposals ?? [])
      .filter((item: any) => item.state === "proposed")
      .map((item: any) => String(item.id));
    const targetIds =
      ids && ids.length > 0 ? ids.filter((id) => allIds.includes(id)) : allIds;
    if (targetIds.length === 0) {
      return {};
    }
    const read = await readAcceptedParagraphs(api);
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
    return { saveReason: `proposal-${action}` };
  },

  async applyReveal(api: any, target: OfficeSelectionAnchor, status: RevealStatus): Promise<void> {
    if (target.format !== "docx") {
      return;
    }
    const story = target.story ?? "body";
    let mode: "full" | "partial" | false = false;
    let validated = false;
    const tryRange = async (
      rangeStory: string,
      startParaId: string,
      startOffset: number,
      endParaId: string,
      endOffset: number,
    ): Promise<boolean> => {
      try {
        return Boolean(
          await api.scrollToRange?.({
            story: rangeStory,
            start: { paraId: startParaId, offset: startOffset },
            end: { paraId: endParaId, offset: endOffset },
            view: "accepted",
          }),
        );
      } catch {
        return false;
      }
    };
    // 先按当前文档内容校验锚点：文本可能在添加上下文后被 Agent 编辑过，
    // 直接用旧偏移会选错位置，因此优先按摘录重新定位。
    try {
      const read = await api.readParagraphs({ view: "accepted" });
      if (read?.ok) {
        const list = read.paragraphs as Array<{
          story?: string;
          paraId: string;
          text?: string;
        }>;
        const startIdx = list.findIndex(
          (item) =>
            item.paraId === target.paraId &&
            (!target.story || !item.story || item.story === target.story),
        );
        const startParagraph = startIdx >= 0 ? list[startIdx] : undefined;
        const quote = typeof target.quote === "string" ? target.quote.trim() : "";
        if (startParagraph && quote) {
          validated = true;
          const rangeStory = startParagraph.story || story;
          const startText =
            typeof startParagraph.text === "string" ? startParagraph.text : "";
          // 单段内完整命中（含段内换行）
          const fullIndex = startText.indexOf(quote);
          if (fullIndex >= 0) {
            if (
              await tryRange(
                rangeStory,
                target.paraId,
                fullIndex,
                target.paraId,
                fullIndex + quote.length,
              )
            ) {
              mode = "full";
            }
          }
          if (!mode) {
            const lines = quote.split(/\r?\n/);
            const firstLine = lines[0] ?? "";
            const lastLine = lines[lines.length - 1] ?? "";
            const isMulti =
              lines.length > 1 || Boolean(target.endParaId) || Boolean(target.paragraphEnd);
            let startOffset = -1;
            if (firstLine) {
              if (
                target.charStart !== undefined &&
                startText.startsWith(firstLine, target.charStart)
              ) {
                startOffset = target.charStart;
              } else {
                startOffset = startText.indexOf(firstLine);
              }
            }
            if (isMulti && firstLine && lastLine) {
              let endParaId: string | undefined;
              let endText = "";
              if (target.endParaId) {
                const candidate = list.find((item) => item.paraId === target.endParaId);
                if (
                  candidate &&
                  typeof candidate.text === "string" &&
                  candidate.text.includes(lastLine)
                ) {
                  endParaId = candidate.paraId;
                  endText = candidate.text;
                }
              }
              if (!endParaId) {
                for (let i = startIdx + 1; i < list.length; i++) {
                  const item = list[i];
                  if (typeof item.text === "string" && item.text.includes(lastLine)) {
                    endParaId = item.paraId;
                    endText = item.text;
                    break;
                  }
                }
              }
              if (endParaId && endText && startOffset >= 0) {
                const lastIdx = endText.indexOf(lastLine);
                if (lastIdx >= 0) {
                  if (
                    await tryRange(
                      story,
                      target.paraId,
                      startOffset,
                      endParaId,
                      lastIdx + lastLine.length,
                    )
                  ) {
                    mode = "full";
                  }
                }
              }
              if (!mode && startOffset >= 0) {
                // 结束片段已被改写：选中仍存在的起始片段，保证有明确选区反馈
                const partialEnd = startOffset + firstLine.length;
                if (
                  partialEnd > startOffset &&
                  (await tryRange(
                    rangeStory,
                    target.paraId,
                    startOffset,
                    target.paraId,
                    partialEnd,
                  ))
                ) {
                  mode = "partial";
                }
              }
            } else if (!isMulti && firstLine && startOffset >= 0) {
              const endOffset = startOffset + firstLine.length;
              if (
                await tryRange(
                  rangeStory,
                  target.paraId,
                  startOffset,
                  target.paraId,
                  endOffset,
                )
              ) {
                mode = "full";
              }
            }
          }
        }
      }
    } catch {
      // 读取失败时继续走已保存偏移与段落兜底
    }
    if (mode === false && !validated) {
      if (
        target.charStart !== undefined &&
        target.charEnd !== undefined &&
        target.charEnd > target.charStart
      ) {
        if (
          await tryRange(
            story,
            target.paraId,
            target.charStart,
            target.endParaId ?? target.paraId,
            target.charEnd,
          )
        ) {
          mode = "partial";
        }
      }
    }
    if (mode !== false) {
      status.setStatus(
        mode === "partial" ? "原选区部分内容已变更，已定位到可用片段" : "已定位到原选区",
      );
      return;
    }
    const located = Boolean(await api.scrollToParagraph?.(target.paraId));
    if (located && target.quote) {
      const firstLine =
        target.quote.split(/\r?\n/).find((line) => line.trim()) ?? target.quote;
      try {
        // 兜底：段落定位后按选中摘录高亮匹配文本
        await api.search?.(firstLine.trim());
      } catch {
        // 精确子串高亮失败不影响段落定位
      }
    }
    status.setStatus(
      located
        ? target.quote
          ? "原选区内容已变更，已定位到所在段落"
          : "已定位到原选区"
        : "未找到原选区（内容可能已变更）",
    );
  },
};
