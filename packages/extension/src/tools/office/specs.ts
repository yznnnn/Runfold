import type { ToolSpec } from "@runfold/agent-core";

const pathProp = {
  type: "string",
  description: "Office 文件路径（工作区相对路径或绝对路径，支持 .docx / .xlsx / .pptx）",
};

const editItemProps = {
  find: { type: "string", description: "docx/pptx：要查找的原文；docx 留空表示在段落末尾追加" },
  replace: { type: "string", description: "docx/pptx：替换后的文本" },
  paragraphIndex: { type: "number", description: "docx：限定段落序号（0 开始，可选）" },
  occurrence: {
    type: "string",
    description: "docx：first（默认）/ all / 数字字符串（第几次出现，从 1 开始）",
  },
  cell: { type: "string", description: "xlsx：单元格地址，如 B2" },
  sheet: { type: "string", description: "xlsx：工作表名称，缺省第一个工作表" },
  value: { type: "string", description: "xlsx：写入单元格的文本值" },
  note: { type: "string", description: "提案说明（可选）" },
};

export const officeOpenSpec: ToolSpec = {
  name: "office_open",
  description:
    "在编辑器的 Office 面板中打开并渲染 docx / xlsx / pptx 文件，用户可同步观看文档内容。collab=true 时同时开启 Agent headless peer 与面板编辑器的实时协同（L3）。",
  parameters: {
    type: "object",
    properties: {
      path: pathProp,
      collab: { type: "boolean", description: "是否开启实时协同（L3），默认 false" },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

export const officeReadSpec: ToolSpec = {
  name: "office_read",
  description:
    "读取 docx / xlsx / pptx 文件内容（只读）：docx 返回段落文本与索引；xlsx 返回工作表目录与指定范围单元格；pptx 返回幻灯片与文本 story。修改文件前先读取。",
  parameters: {
    type: "object",
    properties: {
      path: pathProp,
      sheet: { type: "string", description: "xlsx：工作表名称，缺省第一个工作表" },
      range: { type: "string", description: "xlsx：A1 范围，例如 A1:D20，默认 A1:H40" },
      limit: { type: "number", description: "docx：最多返回段落数（可选）" },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

export const officeEditSpec: ToolSpec = {
  name: "office_edit",
  description:
    "直接编辑 docx / xlsx / pptx 并保存文件：docx 用 find/replace（可指定 paragraphIndex 或 occurrence），xlsx 用 cell/sheet/value，pptx 用 find/replace。非协同模式下保存后 Office 面板自动重载显示最新结果（L1）；已开启实时协同时修改会通过 CRDT 实时同步到面板编辑器（L3）。",
  parameters: {
    type: "object",
    properties: {
      path: pathProp,
      edits: {
        type: "array",
        description: "编辑列表",
        items: {
          type: "object",
          properties: editItemProps,
          additionalProperties: false,
        },
      },
    },
    required: ["path", "edits"],
    additionalProperties: false,
  },
  requiresApproval: true,
};

export const officeProposeSpec: ToolSpec = {
  name: "office_propose",
  description:
    "向 Office 面板中实时运行的编辑器提交修订提案（tracked changes / 变更预览，L2），用户能同步看到变更并可接受、拒绝或撤销。docx 用 find/replace；xlsx 用 cell/sheet/value；pptx 用 find/replace。提案在用户接受前不会写入磁盘。",
  parameters: {
    type: "object",
    properties: {
      path: pathProp,
      proposals: {
        type: "array",
        description: "提案列表",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "提案 id（可选，自动生成）" },
            ...editItemProps,
          },
          additionalProperties: false,
        },
      },
    },
    required: ["path", "proposals"],
    additionalProperties: false,
  },
};

export const officeProposalsSpec: ToolSpec = {
  name: "office_proposals",
  description:
    "查看或处理 Office 面板中的 Agent 提案：action=list 列出当前提案；accept / reject / withdraw 接受、拒绝或撤销提案（ids 缺省表示全部）。接受后会应用到文档并保存。",
  parameters: {
    type: "object",
    properties: {
      path: pathProp,
      action: {
        type: "string",
        enum: ["list", "accept", "reject", "withdraw"],
        description: "操作类型",
      },
      ids: {
        type: "array",
        items: { type: "string" },
        description: "提案 id 列表，缺省表示全部提案",
      },
    },
    required: ["path", "action"],
    additionalProperties: false,
  },
};

export const officeCollabSpec: ToolSpec = {
  name: "office_collab",
  description:
    "控制 Office 实时协同（L3）：start 让扩展宿主 headless peer 与面板编辑器通过 Yrs CRDT 共享文档，之后 office_edit 的修改会实时出现在用户编辑器中；stop 停止协同并回到普通模式；status 查看协同状态。",
  parameters: {
    type: "object",
    properties: {
      path: pathProp,
      action: {
        type: "string",
        enum: ["start", "stop", "status"],
        description: "协同操作",
      },
    },
    required: ["path", "action"],
    additionalProperties: false,
  },
};

export const officeCloseSpec: ToolSpec = {
  name: "office_close",
  description: "关闭 Office 面板并释放对应文档的 headless 会话。",
  parameters: {
    type: "object",
    properties: {
      path: pathProp,
    },
    required: ["path"],
    additionalProperties: false,
  },
};

/** Office 能力全部工具规格（顺序与工具注册顺序一致） */
export const officeToolSpecs: readonly ToolSpec[] = [
  officeOpenSpec,
  officeReadSpec,
  officeEditSpec,
  officeProposeSpec,
  officeProposalsSpec,
  officeCollabSpec,
  officeCloseSpec,
];
