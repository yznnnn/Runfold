/**
 * 宿主侧会话管理模块对外门面：
 * runtime 负责会话运行时与等待交互，run 负责单轮运行与事件记录，store 负责持久化与回放。
 */
export {
  SessionManager,
  SESSION_VIEW_TYPE,
  type SessionRuntime,
} from "./runtime/session-manager";
export { SessionInteractions } from "./runtime/interactions";
export {
  SessionStore,
  buildModelHistory,
  type AppendUserInput,
  type LoadedSession,
} from "./store/session-store";
export { PromptRunner, type PromptRunnerOptions } from "./run/prompt-runner";
export { TurnRecorder } from "./run/turn-recorder";
export { TitleGenerator } from "./run/title-generator";
export { expandSkillCommand } from "./run/skill-command";
