import type {
  AgentConfig,
  PermissionMode,
  PermissionResolution,
  PermissionRequest,
  ToolPermissionMeta,
} from "@runfold/agent-core";
import {
  evaluateWithJudge,
  type JudgeEvaluator,
  type JudgeInput,
  type JudgeOutcome,
} from "./judge.ts";

export interface EvaluatePermissionContext {
  sessionId?: string;
  mode: PermissionMode;
  request: PermissionRequest;
  permission: ToolPermissionMeta;
  /** 用户本轮最新请求，作为评审时的唯一授权依据 */
  userRequest: string;
  workspaceRoot: string;
  config: AgentConfig;
  apiKey?: string;
  siwcTokenProvider?: () => Promise<string>;
  modelFetch?: typeof fetch;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** 测试注入：替换默认的模型评审实现 */
  judge?: JudgeEvaluator;
}

function formatLogLine(
  ctx: EvaluatePermissionContext,
  resolution: PermissionResolution,
): string {
  const parts = [
    `[permission] session=${ctx.sessionId ?? "-"}`,
    `mode=${ctx.mode}`,
    `tool=${ctx.request.toolName}`,
    `kind=${ctx.permission.kind}`,
    `decision=${resolution.decision}`,
    `source=${resolution.source}`,
  ];
  if (resolution.meta?.elapsedMs !== undefined) {
    parts.push(`elapsedMs=${resolution.meta.elapsedMs}`);
  }
  if (resolution.meta?.promptTokens !== undefined || resolution.meta?.completionTokens !== undefined) {
    parts.push(
      `tokens=${resolution.meta.promptTokens ?? 0}/${resolution.meta.completionTokens ?? 0}`,
    );
  }
  if (resolution.reason) {
    parts.push(`reason=${JSON.stringify(resolution.reason)}`);
  }
  return parts.join(" ");
}

function fallbackJudgeOutcome(error: unknown): JudgeOutcome {
  const message = error instanceof Error ? error.message : String(error);
  return {
    decision: "ask",
    reason: "AI 判断不可用，已转为人工确认",
    fallback: true,
    error: message,
    elapsedMs: 0,
  };
}

/**
 * 单次工具调用的权限判定入口：
 * 只读工具直接放行；保守挡位直接询问；自由挡位全部放行；
 * AI 判断挡位调用独立评审模型，失败、超时或输出无效一律回退到人工确认。
 */
export async function evaluatePermission(
  ctx: EvaluatePermissionContext,
): Promise<PermissionResolution> {
  const { mode, permission } = ctx;

  const finish = (resolution: PermissionResolution): PermissionResolution => {
    ctx.log?.(formatLogLine(ctx, resolution));
    return resolution;
  };

  if (permission.risk === "read") {
    return finish({ decision: "allow", source: "readonly" });
  }

  if (mode === "free") {
    return finish({ decision: "allow", source: "mode" });
  }

  if (mode === "conservative") {
    return finish({ decision: "ask", source: "mode" });
  }

  const input: JudgeInput = {
    toolName: ctx.request.toolName,
    kind: permission.kind,
    arguments: ctx.request.arguments,
    ...(ctx.request.summary ? { summary: ctx.request.summary } : {}),
    userRequest: ctx.userRequest,
    workspaceRoot: ctx.workspaceRoot,
  };
  const judge = ctx.judge ?? evaluateWithJudge;
  let outcome: JudgeOutcome;
  try {
    outcome = await judge(input, {
      config: ctx.config,
      ...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
      ...(ctx.siwcTokenProvider ? { siwcTokenProvider: ctx.siwcTokenProvider } : {}),
      ...(ctx.modelFetch ? { modelFetch: ctx.modelFetch } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
  } catch (error) {
    outcome = fallbackJudgeOutcome(error);
  }

  const meta = {
    ...(outcome.elapsedMs !== undefined ? { elapsedMs: outcome.elapsedMs } : {}),
    ...(outcome.promptTokens !== undefined ? { promptTokens: outcome.promptTokens } : {}),
    ...(outcome.completionTokens !== undefined
      ? { completionTokens: outcome.completionTokens }
      : {}),
  };
  if (outcome.fallback && outcome.error) {
    ctx.log?.(
      `[permission] session=${ctx.sessionId ?? "-"} mode=${mode} tool=${ctx.request.toolName} judge fallback: ${outcome.error}`,
    );
  }
  if (outcome.decision === "allow") {
    return finish({
      decision: "allow",
      source: "judge",
      reason: outcome.reason,
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    });
  }
  return finish({
    decision: "ask",
    source: outcome.fallback ? "fallback" : "judge",
    reason: outcome.reason,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  });
}
