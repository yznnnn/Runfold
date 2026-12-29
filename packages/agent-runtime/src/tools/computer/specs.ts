import type { ToolPermissionMeta, ToolSpec } from "@runfold/agent-core";

export type ComputerTarget =
  | { kind: "window"; pid: number; window_id?: number }
  | { kind: "desktop"; display_id?: string };

const READ_PERMISSION: ToolPermissionMeta = { risk: "read", kind: "other" };
const ACTION_PERMISSION: ToolPermissionMeta = { risk: "ask", kind: "other" };

const targetSchema = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: ["window", "desktop"],
      description: "window 指定进程窗口；desktop 指定物理屏幕桌面。",
    },
    pid: { type: "integer", description: "目标进程 ID（kind 为 window 时必填）。" },
    window_id: {
      type: "integer",
      description: "目标窗口 ID（computer_window_state 必填；其他窗口动作可选）",
    },
    display_id: { type: "string", description: "显示器标识，桌面默认 primary。" },
  },
  required: ["kind"],
  additionalProperties: false,
};

const desktopTargetDescription =
  '目标对象。桌面级坐标动作用 {"kind":"desktop","display_id":"primary"}（x/y 以最近一次 computer_screenshot 图像像素为准，可配合 capture_id）；窗口级坐标动作用 {"kind":"window","pid":...,"window_id":...}；元素 token 操作通常可省略 target。';

const modifiersSchema = {
  type: "array",
  items: { type: "string" },
  description: '修饰键数组，如 ["ctrl","shift","alt"]。',
};

const deliveryModeSchema = {
  type: "string",
  enum: ["background", "foreground"],
  description:
    '投递方式。默认优先 background；仅在 background_unavailable 或确认动作无效后重试 foreground（会切前台并尝试还原焦点）。需要持续展示操作时先调用 computer_bring_to_front。',
};

export const computerListAppsSpec: ToolSpec = {
  name: "computer_list_apps",
  description: "列出当前 Windows 桌面上运行或可见的应用程序，供后续 computer_list_windows 或启动应用参考。",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

export const computerListWindowsSpec: ToolSpec = {
  name: "computer_list_windows",
  description: "列出桌面窗口（默认仅屏幕可见窗口），可按应用名称子串或进程 pid 过滤，返回 pid 与 window_id。",
  parameters: {
    type: "object",
    properties: {
      app: { type: "string", description: "应用名称子串过滤。" },
      pid: { type: "integer", description: "按进程 ID 过滤。" },
      on_screen_only: { type: "boolean", description: "仅返回屏幕上的可见窗口，默认 true。" },
    },
    additionalProperties: false,
  },
};

export const computerScreenshotSpec: ToolSpec = {
  name: "computer_screenshot",
  description:
    "截取当前物理桌面 PNG 截图（默认长边 1366，返回 capture_id 供后续桌面坐标动作使用）。操作前优先调用以确认目标位置。",
  parameters: {
    type: "object",
    properties: {
      max_image_dimension: {
        type: "integer",
        description: "截图长边像素上限（等比缩放），默认 1366；传 0 表示原尺寸。",
      },
      region: {
        type: "object",
        properties: {
          x: { type: "number" },
          y: { type: "number" },
          width: { type: "number" },
          height: { type: "number" },
        },
        required: ["x", "y", "width", "height"],
        additionalProperties: false,
        description: "可选屏幕裁剪区域（像素坐标）。",
      },
    },
    additionalProperties: false,
  },
};

export const computerWindowStateSpec: ToolSpec = {
  name: "computer_window_state",
  description:
    "读取指定窗口的 UIA 无障碍树（含 element_token）与可选 PNG 截图。优先用 element_token 执行后续动作；token 过期时重新调用本工具。",
  parameters: {
    type: "object",
    properties: {
      target: {
        ...targetSchema,
        description: '窗口目标，必须为 {"kind":"window","pid":...,"window_id":...}。',
      },
      query: { type: "string", description: "控件名称/类型关键词过滤，缩小树规模。" },
      max_depth: { type: "integer", description: "UIA 最大深度，默认 12。" },
      max_elements: { type: "integer", description: "最大元素数（默认 200，上限 500）。" },
      include_screenshot: { type: "boolean", description: "是否附带窗口截图，默认 true。" },
      include_accessibility_tree: { type: "boolean", description: "是否返回无障碍树，默认 true。" },
      since: {
        type: "string",
        description: '增量读取基准 snapshot_id 或 "latest"，用于获取窗口结构变化 diff。',
      },
    },
    required: ["target"],
    additionalProperties: false,
  },
};

export const computerLaunchAppSpec: ToolSpec = {
  name: "computer_launch_app",
  description:
    "启动桌面应用（name / path / aumid 至少填一个）。普通程序名或显示名用 name，exe 绝对路径用 path，商店应用用 aumid。能用命令行或 winget 完成的任务优先用命令行。",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "应用显示名或普通程序名。" },
      path: { type: "string", description: "可执行文件绝对路径。" },
      aumid: { type: "string", description: "商店应用 AUMID。" },
      start_minimized: { type: "boolean", description: "是否最小化启动，默认 false。" },
    },
    additionalProperties: false,
  },
};

export const computerBringToFrontSpec: ToolSpec = {
  name: "computer_bring_to_front",
  description:
    "把指定窗口切到前台并保持在前台。需要在屏幕上连续点击前，先调用本工具再调用 computer_screenshot 获取最新坐标。",
  parameters: {
    type: "object",
    properties: {
      target: {
        ...targetSchema,
        description: '窗口目标 {"kind":"window","pid":...}（window_id 可选）。',
      },
    },
    required: ["target"],
    additionalProperties: false,
  },
};

export const computerClickSpec: ToolSpec = {
  name: "computer_click",
  description:
    "点击元素或坐标。优先用 computer_window_state 返回的 element_token；坐标点击用 x、y（默认桌面屏幕坐标空间，可带 capture_id）。动作前确保目标窗口已在前台且未被遮挡。",
  parameters: {
    type: "object",
    properties: {
      element_token: { type: "string", description: "窗口状态返回的元素 token（与 x/y 二选一）。" },
      target: { ...targetSchema, description: desktopTargetDescription },
      x: { type: "number", description: "点击横坐标（与 y 成对提供）。" },
      y: { type: "number", description: "点击纵坐标（与 x 成对提供）。" },
      button: { type: "string", enum: ["left", "right", "middle"], description: "鼠标按键，默认 left。" },
      count: { type: "integer", description: "点击次数 1–3，默认 1。" },
      modifiers: modifiersSchema,
      capture_id: { type: "string", description: "computer_screenshot 返回的 capture_id。" },
      coordinate_space: {
        type: "object",
        properties: { width: { type: "integer" }, height: { type: "integer" } },
        required: ["width", "height"],
        additionalProperties: false,
        description: "坐标所在截图的像素宽高（模型读数图像被缩放时传入）。",
      },
      delivery_mode: deliveryModeSchema,
    },
    additionalProperties: false,
  },
};

export const computerTypeTextSpec: ToolSpec = {
  name: "computer_type_text",
  description:
    "输入文本（支持中文与 Unicode，默认 literal=true 原样输入）。可传 element_token 定向元素，或传 target / x,y 先定位再输入；省略 target 时输入到当前焦点窗口。",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "要输入的文本。" },
      element_token: { type: "string", description: "可选目标元素 token。" },
      target: { ...targetSchema, description: desktopTargetDescription },
      x: { type: "number", description: "可选：先点击的横坐标（需同时给 y）。" },
      y: { type: "number", description: "可选：先点击的纵坐标（需同时给 x）。" },
      literal: { type: "boolean", description: "原样输入文本，默认 true。" },
      delivery_mode: deliveryModeSchema,
    },
    required: ["text"],
    additionalProperties: false,
  },
};

export const computerPressKeySpec: ToolSpec = {
  name: "computer_press_key",
  description:
    '按下单个按键或组合键（如 key="enter"、"tab"、"escape"、"a"，配合 modifiers=["ctrl"]）。默认作用于当前焦点窗口，也可传 element_token 或 target。',
  parameters: {
    type: "object",
    properties: {
      key: { type: "string", description: "键名，如 return/enter、tab、escape、backspace、up、space、f1、a 等。" },
      modifiers: modifiersSchema,
      element_token: { type: "string", description: "可选目标元素 token。" },
      target: { ...targetSchema, description: desktopTargetDescription },
      delivery_mode: deliveryModeSchema,
    },
    required: ["key"],
    additionalProperties: false,
  },
};

export const computerSetValueSpec: ToolSpec = {
  name: "computer_set_value",
  description: "通过 UIA ValuePattern 直接设置输入框的值（需 computer_window_state 返回的 element_token），比逐字键入更稳定。",
  parameters: {
    type: "object",
    properties: {
      element_token: { type: "string", description: "目标输入元素 token（必填）。" },
      value: { type: "string", description: "要设置的文本值。" },
    },
    required: ["element_token", "value"],
    additionalProperties: false,
  },
};

export const computerScrollSpec: ToolSpec = {
  name: "computer_scroll",
  description: "滚动窗口或桌面（direction 为 up/down/left/right），可指定 element_token 或 target（加可选 x、y 位置）。",
  parameters: {
    type: "object",
    properties: {
      direction: { type: "string", enum: ["up", "down", "left", "right"], description: "滚动方向。" },
      amount: { type: "integer", description: "滚动刻度数量，默认 3。" },
      by: { type: "string", enum: ["line", "page"], description: "滚动粒度，默认 line。" },
      element_token: { type: "string", description: "目标元素 token（与 target 至少提供一个）。" },
      target: { ...targetSchema, description: desktopTargetDescription },
      x: { type: "number", description: "可选滚动位置横坐标。" },
      y: { type: "number", description: "可选滚动位置纵坐标。" },
      delivery_mode: deliveryModeSchema,
    },
    required: ["direction"],
    additionalProperties: false,
  },
};

export const computerDragSpec: ToolSpec = {
  name: "computer_drag",
  description: "在屏幕上按住并拖拽（from_x/from_y 到 to_x/to_y），默认使用桌面屏幕坐标空间。",
  parameters: {
    type: "object",
    properties: {
      from_x: { type: "number", description: "起点横坐标（必填）。" },
      from_y: { type: "number", description: "起点纵坐标（必填）。" },
      to_x: { type: "number", description: "终点横坐标（必填）。" },
      to_y: { type: "number", description: "终点纵坐标（必填）。" },
      target: { ...targetSchema, description: desktopTargetDescription },
      duration_ms: { type: "integer", description: "拖拽持续毫秒数，默认 500。" },
      modifiers: modifiersSchema,
    },
    required: ["from_x", "from_y", "to_x", "to_y"],
    additionalProperties: false,
  },
};

export const computerRunStepsSpec: ToolSpec = {
  name: "computer_run_steps",
  description:
    "顺序执行 1–8 个已知且确定的桌面动作（click / hover / set_value / type_text / press_key / scroll / drag），批次在首个失败步停止，最后默认附带一次窗口观察结果。对尚未显示的控件不要预先编排猜测坐标，应先观察。",
  parameters: {
    type: "object",
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        description: "1–8 个 { tool, args } 动作步骤。",
        items: {
          type: "object",
          properties: {
            tool: {
              type: "string",
              enum: ["click", "hover", "set_value", "type_text", "press_key", "scroll", "drag"],
            },
            args: { type: "object" },
          },
          required: ["tool", "args"],
          additionalProperties: false,
        },
      },
      include_screenshot: {
        type: "boolean",
        description: "批次结束后是否返回最终观察截图（默认 true；只看文本 diff 可传 false）。",
      },
    },
    required: ["steps"],
    additionalProperties: false,
  },
};

export const computerToolSpecs: readonly ToolSpec[] = [
  computerListAppsSpec,
  computerListWindowsSpec,
  computerScreenshotSpec,
  computerWindowStateSpec,
  computerLaunchAppSpec,
  computerBringToFrontSpec,
  computerClickSpec,
  computerTypeTextSpec,
  computerPressKeySpec,
  computerSetValueSpec,
  computerScrollSpec,
  computerDragSpec,
  computerRunStepsSpec,
];

const OBSERVATION_SET = new Set([
  computerListAppsSpec.name,
  computerListWindowsSpec.name,
  computerScreenshotSpec.name,
  computerWindowStateSpec.name,
]);

export function isComputerObservationSpecName(name: string): boolean {
  return OBSERVATION_SET.has(name);
}

export function getComputerToolPermission(name: string): ToolPermissionMeta {
  return OBSERVATION_SET.has(name) ? READ_PERMISSION : ACTION_PERMISSION;
}
