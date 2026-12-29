/** 会话级电脑动作工具名（仅此集合内的工具享受会话授权短路，绝不波及其他工具） */
export const COMPUTER_ACTION_TOOL_NAMES: readonly string[] = [
  "computer_launch_app",
  "computer_bring_to_front",
  "computer_click",
  "computer_type_text",
  "computer_press_key",
  "computer_set_value",
  "computer_scroll",
  "computer_drag",
  "computer_run_steps",
];

export const COMPUTER_OBSERVATION_TOOL_NAMES: readonly string[] = [
  "computer_list_apps",
  "computer_list_windows",
  "computer_screenshot",
  "computer_window_state",
];

const ACTION_SET = new Set<string>(COMPUTER_ACTION_TOOL_NAMES);

export function isComputerActionTool(toolName: string): boolean {
  return ACTION_SET.has(toolName);
}

interface GrantRecord {
  grantedAt: number;
  lastActiveAt: number;
}

/** 会话级电脑控制授权：内存态，随撤销、会话删除或停用清理 */
export class ComputerGrant {
  private readonly records = new Map<string, GrantRecord>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  isGranted(sessionId: string): boolean {
    return this.records.has(sessionId);
  }

  grant(sessionId: string): void {
    const now = this.now();
    const existing = this.records.get(sessionId);
    this.records.set(sessionId, { grantedAt: existing?.grantedAt ?? now, lastActiveAt: now });
  }

  touch(sessionId: string): void {
    const existing = this.records.get(sessionId);
    if (existing) {
      existing.lastActiveAt = this.now();
    }
  }

  revoke(sessionId: string): void {
    this.records.delete(sessionId);
  }

  clearSession(sessionId: string): void {
    this.records.delete(sessionId);
  }

  clear(): void {
    this.records.clear();
  }

  listGrantedSessions(): string[] {
    return [...this.records.keys()];
  }
}
