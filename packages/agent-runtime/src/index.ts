/**
 * 纯 Node Harness Runtime：会话生命周期、单轮执行、工具能力、MCP、技能、权限、浏览器引擎与模型/能力服务。
 * 不包含 vscode、WebviewPanel 或具体面板实现；宿主通过端口与回调注入界面和外部系统。
 */
export { PromptRunner, type PromptRunnerOptions, type PromptHostContext } from "./session/run/prompt-runner.ts";
export { TurnRecorder, type TurnRecorderOptions } from "./session/run/turn-recorder.ts";
export { SessionManager, type SessionManagerOptions } from "./session/runtime/session-manager.ts";
export { createSessionRuntime, readContextUsage, type SessionRuntime } from "./session/runtime/session-runtime.ts";
export type { SessionPanelHandle, SessionPanelPort, SessionViewSink } from "./session/runtime/ports.ts";
export { CapabilityToolkit, assembleCapabilities, type CapabilityAssemblyContext } from "./tools/registry.ts";
export { resolveCapabilities, type CapabilityResolutionContext } from "./tools/resolve.ts";
export { createCoreCapability } from "./tools/core/index.ts";
export { ConfigStore, toPublicConfig, type LoadedConfig } from "./config-store.ts";
export { CapabilityService } from "./services/capability-service.ts";
export { InstanceService } from "./services/instance-service.ts";
