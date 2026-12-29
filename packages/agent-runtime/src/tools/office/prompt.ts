import type { CapabilityPrompt } from "@runfold/agent-core";

/** Office 能力提供给系统提示词的片段 */
export const OFFICE_CAPABILITY_PROMPT: CapabilityPrompt = {
  toolLines: [
    "- office_open：在 Office 面板中打开并渲染 docx / xlsx / pptx 文件，用户可同步观看；collab=true 开启实时协同。",
    "- office_read：读取 docx / xlsx / pptx 内容（段落 / 单元格 / 幻灯片文本）。",
    "- office_edit：直接编辑并保存 docx / xlsx / pptx，面板自动重载显示结果（可能按权限挡位需要确认）；实时协同模式下修改会直接同步到编辑器。",
    "- office_propose：向面板中实时运行的编辑器提交修订提案（tracked changes / 变更预览），用户同步看到并可接受或拒绝。",
    "- office_proposals：列出、接受、拒绝或撤销当前文档的提案。",
    "- office_collab：启动 / 停止 / 查看 Office 实时协同（headless peer 与面板编辑器通过 Yrs CRDT 同步）。",
    "- office_close：关闭 Office 面板并释放会话。",
  ],
  rules: [
    `Office 文档使用规则：
- 处理 docx / xlsx / pptx 时优先使用 office_* 工具，不要用 read_file / edit_file 处理二进制 Office 文件。
- 修改前先用 office_read 读取内容；需要用户实时观看结果时先 office_open。
- 希望用户审阅修改过程（修订模式 / 变更预览）时使用 office_propose，让用户在编辑器里接受或拒绝；需要直接落盘修改时使用 office_edit。
- 用户要求实时协同或连续多次编辑需要同步可见时，可先用 office_collab(action=start) 或 office_open(collab=true) 开启实时协同，再用 office_edit 编辑。
- 提案被拒绝后不要重复提交相同修改；office_edit 被用户拒绝时说明情况。`,
  ],
};
