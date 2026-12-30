/** 会话级权限挡位：保守（逐次确认）、AI 判断（由评审模型决定是否询问）、自由（全部放行） */
export type PermissionMode = "conservative" | "ai" | "free";

export type PermissionDecision = "allow" | "ask" | "deny";

/** 权限判定来源：只读放行、挡位直接决定、AI 评审、失败回退或规则 */
export type PermissionSource = "readonly" | "mode" | "judge" | "fallback" | "rule";

export type ToolRiskLevel = "read" | "ask";

export type ToolEffectKind =
  | "read"
  | "write"
  | "exec"
  | "network"
  | "browser"
  | "office"
  | "mcp"
  | "other";

/** 工具的风险分级元数据：扩展侧权限模块据此决定是否进入询问/评审 */
export interface ToolPermissionMeta {
  risk: ToolRiskLevel;
  kind: ToolEffectKind;
}

/** 宿主在工具执行前收到的权限判定请求 */
export interface PermissionRequest {
  id: string;
  toolName: string;
  arguments: Record<string, unknown>;
  summary: string;
  preview?: string;
}

export interface PermissionResolution {
  decision: PermissionDecision;
  source: PermissionSource;
  reason?: string;
  /** AI 评审的耗时与 token 用量，用于日志与成本观察 */
  meta?: {
    elapsedMs?: number;
    promptTokens?: number;
    completionTokens?: number;
  };
}

export interface ApprovalRequest extends PermissionRequest {
  /** 触发本次询问的原因（如 AI 判断依据或回退说明） */
  reason?: string;
}

/** 权限窄端口：工具执行管道只依赖判定与询问，不关心权限策略与界面 */
export interface PermissionGate {
  /** 执行前的权限判定；由运行层根据权限挡位、工具风险与 AI 评审给出 allow / ask / deny */
  authorize(
    request: PermissionRequest,
    options?: { signal?: AbortSignal },
  ): Promise<PermissionResolution>;
  approve(request: ApprovalRequest): Promise<boolean>;
}
