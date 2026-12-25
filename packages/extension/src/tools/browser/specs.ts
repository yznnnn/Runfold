import type { ToolSpec } from "@native-agent/agent-core";

function stringProp(description: string) {
  return { type: "string", description };
}

export const navigateSpec: ToolSpec = {
  name: "browser_navigate",
  description:
    "在无头浏览器中打开 http/https 网页，返回页面标题、URL 与带 [ref=eN] 的页面结构快照。用户在编辑器“浏览器”标签页中可以看到操作过程。需要 JavaScript 渲染、点击交互、填写表单或截图验证时使用。",
  parameters: {
    type: "object",
    properties: {
      url: stringProp("要打开的 http/https 网页地址"),
    },
    required: ["url"],
    additionalProperties: false,
  },
};

export const snapshotSpec: ToolSpec = {
  name: "browser_snapshot",
  description:
    "读取当前浏览器页面的 URL、标题与带 [ref=eN] 的无障碍风格结构快照。每次快照都会重建 ref；导航或页面变化后旧 ref 会失效，需要重新调用。",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

export const clickSpec: ToolSpec = {
  name: "browser_click",
  description:
    "点击当前页面中 ref 对应的元素。ref 必须来自最近一次 browser_snapshot 或 browser_navigate 的结果。",
  parameters: {
    type: "object",
    properties: {
      ref: stringProp("目标元素的 ref，如 e5"),
    },
    required: ["ref"],
    additionalProperties: false,
  },
};

export const typeSpec: ToolSpec = {
  name: "browser_type",
  description:
    "在 ref 对应的输入框 / 文本域中填入文本（会覆盖原有内容）；submit=true 时输入后按回车提交。",
  parameters: {
    type: "object",
    properties: {
      ref: stringProp("输入元素的 ref，如 e3"),
      text: stringProp("要输入的文本"),
      submit: { type: "boolean", description: "输入后是否按回车提交，默认 false" },
    },
    required: ["ref", "text"],
    additionalProperties: false,
  },
};

export const selectOptionSpec: ToolSpec = {
  name: "browser_select_option",
  description: "在 ref 对应的下拉选择框中选择一个或多个选项（按选项值或可见文本匹配）。",
  parameters: {
    type: "object",
    properties: {
      ref: stringProp("下拉框元素的 ref"),
      values: {
        type: "array",
        items: { type: "string" },
        description: "要选择的选项值或可见文本列表",
      },
    },
    required: ["ref", "values"],
    additionalProperties: false,
  },
};

export const pressKeySpec: ToolSpec = {
  name: "browser_press_key",
  description: "向当前页面发送键盘按键，例如 Enter、Escape、Tab、ArrowDown、Control+A。",
  parameters: {
    type: "object",
    properties: {
      key: stringProp("按键名称，如 Enter 或 Escape"),
    },
    required: ["key"],
    additionalProperties: false,
  },
};

export const waitForSpec: ToolSpec = {
  name: "browser_wait_for",
  description: "等待页面出现指定文本或指定 ref 的元素可见；text 与 ref 至少提供一个。",
  parameters: {
    type: "object",
    properties: {
      text: stringProp("等待出现的文本（可选）"),
      ref: stringProp("等待可见的元素 ref（可选）"),
      timeoutMs: { type: "number", description: "超时毫秒数，默认 5000，最大 30000" },
    },
    additionalProperties: false,
  },
};

export const screenshotSpec: ToolSpec = {
  name: "browser_take_screenshot",
  description:
    "截取当前页面截图并作为图片返回，用于视觉确认布局或操作结果；fullPage=true 时截取整页。",
  parameters: {
    type: "object",
    properties: {
      fullPage: { type: "boolean", description: "是否截取整页，默认 false" },
    },
    additionalProperties: false,
  },
};

export const backSpec: ToolSpec = {
  name: "browser_back",
  description: "返回浏览器上一页。",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

export const findSpec: ToolSpec = {
  name: "browser_find",
  description:
    "在当前页面结构中按关键词或正则查找匹配的节点与文本行，返回带 [ref=eN] 的匹配结果，适合大页面缩小范围后再操作。调用后会重建 ref。",
  parameters: {
    type: "object",
    properties: {
      text: stringProp("查找关键词或正则表达式"),
      regex: { type: "boolean", description: "是否把 text 当作 JavaScript 正则，默认 false" },
      maxResults: { type: "number", description: "最多返回匹配数（1-50，默认 20）" },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

export const tabsSpec: ToolSpec = {
  name: "browser_tabs",
  description:
    "管理浏览器标签页：list 列出全部标签页；new 新建空白标签页并切换；select 切换到指定序号（从 1 开始）；close 关闭指定标签页（不传 index 时关闭当前标签页）。切换标签页后需要重新调用 browser_snapshot。",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "new", "select", "close"],
        description: "要执行的标签页操作",
      },
      index: {
        type: "number",
        description: "标签页序号（从 1 开始）；select 必填，close 可选",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export const consoleSpec: ToolSpec = {
  name: "browser_console_messages",
  description: "读取当前页面最近的控制台消息与未捕获页面错误，用于排查前端报错。",
  parameters: {
    type: "object",
    properties: {
      level: {
        type: "string",
        enum: ["all", "error", "warning"],
        description: "过滤级别：all 全部、error 仅错误、warning 警告及以上，默认 all",
      },
      limit: { type: "number", description: "最多返回条数（1-100，默认 30）" },
    },
    additionalProperties: false,
  },
};

export const networkSpec: ToolSpec = {
  name: "browser_network_requests",
  description:
    "读取当前页面最近的网络请求列表（方法、URL、资源类型、状态码与失败原因），用于排查接口请求问题。",
  parameters: {
    type: "object",
    properties: {
      filter: stringProp("按 URL 子串过滤（可选，不区分大小写）"),
      onlyFailed: { type: "boolean", description: "只返回失败或 4xx/5xx 的请求，默认 false" },
      limit: { type: "number", description: "最多返回条数（1-100，默认 30）" },
    },
    additionalProperties: false,
  },
};

export const handleDialogSpec: ToolSpec = {
  name: "browser_handle_dialog",
  description:
    "处理当前页面弹出的 alert / confirm / prompt 对话框：action=accept 接受（prompt 可附带 promptText），action=dismiss 关闭。出现未处理对话框时其他页面操作会被阻塞，并提示先调用本工具。",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["accept", "dismiss"],
        description: "接受或关闭对话框",
      },
      promptText: stringProp("prompt 对话框接受时输入的文本（可选）"),
    },
    required: ["action"],
    additionalProperties: false,
  },
};

/** 浏览器能力全部工具规格，供工具清单展示使用（顺序与工具注册顺序一致） */
export const browserToolSpecs: readonly ToolSpec[] = [
  navigateSpec,
  snapshotSpec,
  clickSpec,
  typeSpec,
  selectOptionSpec,
  pressKeySpec,
  waitForSpec,
  screenshotSpec,
  backSpec,
  findSpec,
  tabsSpec,
  consoleSpec,
  networkSpec,
  handleDialogSpec,
];
