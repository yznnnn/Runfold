import type { ToolSpec } from "@runfold/agent-core";

function stringProp(description: string) {
  return { type: "string", description };
}

export const readFileSpec: ToolSpec = {
  name: "read_file",
  description:
    "读取文本文件。返回内容统一按 LF 换行（edit_file 会自动兼容原文件的 CRLF，直接按读到的文本编辑即可）。用 startLine / endLine 指定 1-based 行范围；省略 endLine 时从 startLine 起最多返回 500 行。truncated 表示请求范围因行数上限未读全；hasMore / nextStartLine 表示该段之后是否还有未读行。大文件（>512KB）需显式指定 startLine / endLine 分段读取。也可以读取图片文件（PNG/JPEG/WebP/GIF），会把图片作为视觉内容附在工具结果之后（需要当前模型支持图片输入）。",
  parameters: {
    type: "object",
    properties: {
      path: stringProp("文件路径（支持绝对路径；相对路径基于工作区根目录解析）"),
      startLine: { type: "number", description: "起始行（1-based，可选）" },
      endLine: { type: "number", description: "结束行（1-based，包含；可选）" },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

export const writeFileSpec: ToolSpec = {
  name: "write_file",
  description:
    "创建新文件或整体覆盖文件，必须提供完整文件内容。修改已有文件的局部内容请优先使用 edit_file，避免全文覆盖引入意外差异。此操作可能按当前权限挡位需要用户确认。",
  parameters: {
    type: "object",
    properties: {
      path: stringProp("文件路径（支持绝对路径；相对路径基于工作区根目录解析）"),
      content: { type: "string", description: "完整的文件内容" },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
};

export const editFileSpec: ToolSpec = {
  name: "edit_file",
  description:
    "对文件做精确文本替换（自动兼容原文件的 CRLF 换行，oldText 直接按 read_file 读到的文本填写即可）。oldText 必须在文件中恰好匹配一次；未匹配或多处匹配都会报错且不做修改，报错会给出候选行号或最相近片段。成功后返回替换后的行范围与预览。修改已有文件优先使用本工具，不要用临时脚本做正则批量替换。此操作可能按当前权限挡位需要用户确认。",
  parameters: {
    type: "object",
    properties: {
      path: stringProp("文件路径（支持绝对路径；相对路径基于工作区根目录解析）"),
      oldText: { type: "string", description: "要被替换的原文，必须在文件中唯一匹配（无需包含 \\r）" },
      newText: { type: "string", description: "替换后的新文本" },
    },
    required: ["path", "oldText", "newText"],
    additionalProperties: false,
  },
};

export const runCommandSpec: ToolSpec = {
  name: "run_command",
  description:
    "在工作区根目录执行 shell 命令并返回退出码与输出（Windows 为 cmd.exe，其他平台为 bash，具体见系统提示词的运行环境）。Windows 的 cmd 串联命令请用 &&，不要用 ;；管道命令（如 findstr）无匹配时退出码可能为 1，需结合输出判断。此操作可能按当前权限挡位需要用户确认。",
  parameters: {
    type: "object",
    properties: {
      command: stringProp("要执行的命令"),
      timeoutMs: { type: "number", description: "超时时间（毫秒），默认 60000" },
    },
    required: ["command"],
    additionalProperties: false,
  },
};

export const searchFilesSpec: ToolSpec = {
  name: "search_files",
  description:
    "在工作区内按文件名或文件内容检索代码（只读，无需审批）。用 glob 匹配文件路径（支持 *、?、**、{a,b}；不含 / 时匹配文件名，如 *.ts）；用 pattern 按 JavaScript 正则逐行匹配内容，返回 `路径:行号: 内容`；只传 glob 时返回匹配的文件列表。至少提供 glob 或 pattern 之一，自动跳过 node_modules、.git 与二进制文件。",
  parameters: {
    type: "object",
    properties: {
      pattern: stringProp("逐行匹配的内容正则（JavaScript 正则语法）；与 glob 至少提供一个。按文件名/扩展名查找请用 glob，不要把 *.ts 传给 pattern"),
      glob: stringProp("匹配文件路径的 glob，如 **/*.ts、src/**/*.{ts,tsx}、*.json；与 pattern 至少提供一个"),
      path: stringProp("搜索起始目录或文件（支持绝对路径，相对路径基于工作区根目录解析；可选，默认整个工作区）"),
      caseSensitive: { type: "boolean", description: "内容匹配是否区分大小写，默认 false" },
      maxResults: { type: "number", description: "最多返回的文件数或匹配条数（默认 100，上限 500）" },
    },
    additionalProperties: false,
  },
};

export const askUserSpec: ToolSpec = {
  name: "ask_user",
  description:
    "向用户提出一组选择题，用于澄清需求或让用户拍板某个决策。仅在无法从工作区或上下文推断、且不同选择会实质影响实现方向时使用。一次调用可包含 1-4 个相关问题，每题提供 2-4 个选项（推荐项放第一位），用户可以直接点选、输入自定义回答或跳过。用户的选择会作为工具结果返回。",
  parameters: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        description: "要询问用户的问题列表（1-4 个）",
        items: {
          type: "object",
          properties: {
            header: {
              type: "string",
              description: "简短的分类标签（可选，建议不超过 12 个字符）",
            },
            question: { type: "string", description: "完整的问题文本" },
            options: {
              type: "array",
              description: "候选选项（2-4 个），推荐项放在第一位",
              items: {
                type: "object",
                properties: {
                  label: { type: "string", description: "选项名称（简短）" },
                  description: { type: "string", description: "选项说明或取舍（可选）" },
                },
                required: ["label"],
                additionalProperties: false,
              },
            },
            multiSelect: {
              type: "boolean",
              description: "是否允许多选，默认 false",
            },
            allowCustom: {
              type: "boolean",
              description: "是否允许自由输入自定义回答，默认 true",
            },
          },
          required: ["question", "options"],
          additionalProperties: false,
        },
      },
    },
    required: ["questions"],
    additionalProperties: false,
  },
};
