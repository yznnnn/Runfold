import type { PermissionMode, ToolPermissionMeta } from "@runfold/agent-core";

/** 新会话默认权限挡位 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = "conservative";

export const PERMISSION_MODES: readonly PermissionMode[] = ["conservative", "ai", "free"];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "conservative" || value === "ai" || value === "free";
}

const READ_FILE: ToolPermissionMeta = { risk: "read", kind: "read" };
const WRITE_FILE: ToolPermissionMeta = { risk: "ask", kind: "write" };
const RUN_COMMAND: ToolPermissionMeta = { risk: "ask", kind: "exec" };
const WEB_READ: ToolPermissionMeta = { risk: "read", kind: "network" };
const BROWSER_READ: ToolPermissionMeta = { risk: "read", kind: "browser" };
const BROWSER_INTERACT: ToolPermissionMeta = { risk: "ask", kind: "browser" };
const OFFICE_READ: ToolPermissionMeta = { risk: "read", kind: "office" };
const OFFICE_WRITE: ToolPermissionMeta = { risk: "ask", kind: "office" };
const UNKNOWN: ToolPermissionMeta = { risk: "ask", kind: "other" };

/**
 * 内置工具的风险分级表：只读工具自动放行，其余进入询问 / AI 判断集合。
 * 未登记的工具（包括未声明元数据的 MCP 工具）一律按 unknown 保守处理。
 */
const BUILTIN_TOOL_PERMISSIONS: Record<string, ToolPermissionMeta> = {
  read_file: READ_FILE,
  search_files: READ_FILE,
  load_skill: READ_FILE,
  ask_user: { risk: "read", kind: "other" },
  write_file: WRITE_FILE,
  edit_file: WRITE_FILE,
  run_command: RUN_COMMAND,
  web_search: WEB_READ,
  web_fetch: WEB_READ,
  browser_snapshot: BROWSER_READ,
  browser_wait_for: BROWSER_READ,
  browser_take_screenshot: BROWSER_READ,
  browser_find: BROWSER_READ,
  browser_console_messages: BROWSER_READ,
  browser_network_requests: BROWSER_READ,
  browser_navigate: BROWSER_INTERACT,
  browser_click: BROWSER_INTERACT,
  browser_type: BROWSER_INTERACT,
  browser_select_option: BROWSER_INTERACT,
  browser_press_key: BROWSER_INTERACT,
  browser_back: BROWSER_INTERACT,
  browser_tabs: BROWSER_INTERACT,
  browser_handle_dialog: BROWSER_INTERACT,
  office_open: OFFICE_READ,
  office_read: OFFICE_READ,
  office_close: OFFICE_READ,
  office_edit: OFFICE_WRITE,
  office_propose: OFFICE_WRITE,
  office_proposals: OFFICE_WRITE,
  office_collab: OFFICE_WRITE,
  computer_list_apps: { risk: "read", kind: "other" },
  computer_list_windows: { risk: "read", kind: "other" },
  computer_screenshot: { risk: "read", kind: "other" },
  computer_window_state: { risk: "read", kind: "other" },
  computer_launch_app: { risk: "ask", kind: "other" },
  computer_bring_to_front: { risk: "ask", kind: "other" },
  computer_click: { risk: "ask", kind: "other" },
  computer_type_text: { risk: "ask", kind: "other" },
  computer_press_key: { risk: "ask", kind: "other" },
  computer_set_value: { risk: "ask", kind: "other" },
  computer_scroll: { risk: "ask", kind: "other" },
  computer_drag: { risk: "ask", kind: "other" },
  computer_run_steps: { risk: "ask", kind: "other" },
};

/** 解析单次工具调用的风险分级：工具定义自带元数据优先，其次按内置表与动作参数细化 */
export function resolveToolPermission(
  toolName: string,
  args?: Record<string, unknown>,
  definitionPermission?: ToolPermissionMeta,
): ToolPermissionMeta {
  if (definitionPermission) {
    return definitionPermission;
  }
  // 同一工具内存在纯查看动作时按动作细化，避免误询问
  if (toolName === "browser_tabs" && args?.action === "list") {
    return BROWSER_READ;
  }
  if (toolName === "office_proposals" && args?.action === "list") {
    return OFFICE_READ;
  }
  return BUILTIN_TOOL_PERMISSIONS[toolName] ?? UNKNOWN;
}
