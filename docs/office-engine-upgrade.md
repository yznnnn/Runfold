# Office 引擎升级检查清单

当前使用 BetterOffice 0.7.1 离线 WASM 引擎。升级 `@betteroffice/*` 版本时按本清单逐项回归。

## 自动化回归

```bash
pnpm run test:office
```

测试位于 `packages/webview/test/office/`，使用 Playwright + 本地静态宿主直接加载 `packages/vscode-extension/dist/office`，覆盖：

- 三种格式打开、zh-CN 语言包加载、无失败请求/控制台错误
- 自绘工具栏按格式渲染命令
- DOCX / XLSX / PPTX 提案提交、拒绝、接受、保存与版本变化
- 选区锚点与「添加到对话」
- 自绘右键菜单：菜单项、禁用态、键盘导航、子菜单、命令执行、官方菜单不再弹出
- 右键高级项：DOCX 批注/表格子菜单（`table.docx` fixture）、XLSX 行列插入删除/数字格式、PPTX 层级子菜单
- 暗色/亮色主题跟随

## 官方 props / 组合 API

| 能力 | 用法 | 位置 |
| --- | --- | --- |
| 引擎中文文案 | `i18n={docxZhCN/xlsxZhCN/pptxZhCN}` | `OfficeView.tsx` |
| DOCX 暗/亮主题 | `colorMode={colorMode}`（跟随 Webview `vscode-dark/light`） | `OfficeView.tsx` / `office-theme.ts` |
| 隐藏引擎工具栏 | `showToolbar={false}` | `OfficeView.tsx` |
| 自定义工具栏命令 | `api.commands.getState/subscribe/execute` | `OfficeToolbar.tsx` |
| XLSX 公式栏 | `EditorToolbar.FormulaBar` 放入 `toolbar` slot | `OfficeView.tsx` |
| 选区/导航插件 | `plugins={XLSX_SELECTION_PLUGINS / PPTX_SELECTION_PLUGINS}` | `office-selection.ts` |
| 右键命中定位 | 插件 `geometry.getPositionAtPoint` / 导航 `selectCells/selectShape/selectText`；DOCX 命中后用合成指针序列定位光标 | `office-selection.ts` / `office-point-selection.ts` / `OfficeContextMenu.tsx` |
| 右键高级项 | `insertComment` / `tableAction` / `insertRows` / `insertColumns` / `deleteRows` / `deleteColumns` / `numberFormat` / `zOrder` / `tableInsert` / `tableDelete` | `OfficeContextMenu.tsx` |
| DOCX 编辑与提案 | `readParagraphs / proposeChanges / setProposalStates / withdrawProposals / insertComment / tableAction` | `office-engine` 适配层 |
| XLSX 编辑与提案 | `readCells / proposeChanges / commands.execute(proposalAccept...)` | `office-engine` 适配层 |
| PPTX 编辑与提案 | `handleAsync()` 下的 `propose / acceptProposal / rejectProposal / listProposals` | `office-engine` 适配层 |

## 仍依赖引擎内部细节的覆盖（升级后必须跑 `test:office`）

- `XLSX` 公式栏内部样式：`.office-formulabar` 下 `data-testid="xlsx-name-box"`、`data-testid="xlsx-formula-input"`、`span[aria-hidden]` 的布局/高度覆盖，集中在 `office-engine-overrides.css`。
- `PPTX` 备注区与缩略图 chrome 隐藏：`[data-testid="pptx-notes"]`、`aside[aria-label="备注"]`、`.office-editor [data-testid="pptx-slide-canvas"]` 的 `:has` 规则，集中在 `office-engine-overrides.css`。
- 引擎命令 id：`OfficeToolbar.tsx` 的 `FORMAT_COMMANDS`、`office-engine` 适配层中的提案/表格/数字格式/层级命令、`OfficeContextMenu.tsx` 中的命令表。
- 自绘右键菜单的命中与选区定位：`office-selection.ts` 插件命令 + `office-point-selection.ts`（PPTX 首次右键需在 mousedown 阶段激活画布几何命中；DOCX 合成指针序列；XLSX 异步 API 代理限制），不依赖引擎原生菜单 DOM。
- DOCX 选区锚点：字符偏移换算依赖 `readSelectionInfo` + `readParagraphs` 的返回结构。

## 已知限制

- XLSX / PPTX 引擎当前未提供 `colorMode` prop，文档画布仍由引擎自身主题控制；宿主外框跟随 VS Code 主题变量。
- 自绘右键菜单未提供专属操作的场景：DOCX 图片右键（显示通用文本菜单）、XLSX 工作表标签右键（保留引擎菜单）、PPTX 幻灯片缩略图/备注与各格式输入框（保留引擎或浏览器菜单）、PPTX 空白处右键（不弹菜单）。
