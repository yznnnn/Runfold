/**
 * 宿主侧会话管理模块对外门面：
 * runtime 负责会话运行时与等待交互，run 负责单轮运行与事件记录，store 负责持久化与回放。
 */
export {
  SessionManager,
  SESSION_VIEW_TYPE,
  type SessionRuntime,
} from "@runfold/agent-runtime/session/runtime/session-manager";
export { SessionInteractions } from "@runfold/agent-runtime/session/runtime/interactions";
export {
  SessionStore,
  buildModelHistory,
  type AppendUserInput,
  type LoadedSession,
} from "@runfold/storage";
export { PromptRunner, type PromptRunnerOptions } from "@runfold/agent-runtime/session/run/prompt-runner";
export { TurnRecorder } from "@runfold/agent-runtime/session/run/turn-recorder";
export { TitleGenerator } from "@runfold/agent-runtime/session/run/title-generator";
export { expandSkillCommand } from "@runfold/agent-runtime/session/run/skill-command";
