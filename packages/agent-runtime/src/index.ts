/**
 * 纯 Node Harness Runtime 公共入口：会话生命周期、单轮执行、工具能力、MCP、技能、权限、浏览器引擎与模型/能力服务。
 * 不包含 vscode、WebviewPanel 或具体面板实现；宿主通过端口与回调注入界面和外部系统。
 */
export {
  PromptRunner,
  type PromptRunnerOptions,
  type PromptHostContext,
  type PromptRejection,
} from "./session/run/prompt-runner.ts";
export { TurnRecorder, type TurnRecorderOptions } from "./session/run/turn-recorder.ts";
export { TitleGenerator, type TitleGeneratorOptions } from "./session/run/title-generator.ts";
export { expandSkillCommand, type SkillCommandSource } from "./session/run/skill-command.ts";
export { SessionManager, type SessionManagerOptions } from "./session/runtime/session-manager.ts";
export {
  SESSION_VIEW_TYPE,
  createSessionRuntime,
  readContextUsage,
  type SessionRuntime,
} from "./session/runtime/session-runtime.ts";
export { SessionInteractions } from "./session/runtime/interactions.ts";
export { SessionMediaController } from "./session/runtime/media-controller.ts";
export type {
  SessionPanelHandle,
  SessionPanelPort,
  SessionViewSink,
} from "./session/runtime/ports.ts";
export { CapabilityToolkit, assembleCapabilities, type CapabilityAssemblyContext } from "./tools/registry.ts";
export { resolveCapabilities, type CapabilityResolutionContext } from "./tools/resolve.ts";
export { createCoreCapability } from "./tools/core/index.ts";
export { ConfigStore, toPublicConfig, type LoadedConfig } from "./config-store.ts";
export { StorageManager, type StorageManagerOptions } from "./storage/manager.ts";
export { isSafeFileId } from "@runfold/storage";
export {
  applyTextEdit,
  computeLineWindow,
  MAX_IMAGE_DIMENSION,
  normalizeContextItem,
  readImageDimensions,
  sliceTextLines,
  sniffImageMime,
} from "@runfold/agent-core";
export type {
  AgentConfig,
  AgentHost,
  ApprovalRequest,
  ChatContextItem,
  CommandResult,
  EditFileResult,
  ImageAttachment,
  PermissionRequest,
  PermissionResolution,
  ReadFileResult,
  ReadImageResult,
  SearchFileMatch,
  SearchFilesOptions,
  SearchFilesResult,
  SessionSummary,
  UserQuestionRequest,
  UserQuestionResponse,
} from "@runfold/agent-core";
export {
  createModelFetch,
  describeProxyUrl,
  resolveNetworkProxy,
} from "./network-proxy.ts";
export {
  SiwcAuthService,
  type SiwcAuthServiceOptions,
} from "./services/siwc-auth-service.ts";
export { BrowserManager } from "./browser/manager.ts";
export { BrowserSettingsStore } from "./browser/settings.ts";
export { ComputerSettingsStore } from "./computer/settings.ts";
export { ComputerDriverManager } from "./computer/driver-manager.ts";
export type {
  ComputerDriverManagerOptions,
  ComputerRuntimeStatus,
} from "./computer/driver-manager.ts";
export { ComputerGrant } from "./computer/grant.ts";
export { ComputerLock, ComputerBudget } from "./computer/lock.ts";
export {
  ensureDriverInstalled,
  getDriverInstallInfo,
} from "./computer/release-store.ts";
export type {
  DriverInstallProgress,
  EnsureDriverInstalledOptions,
} from "./computer/release-store.ts";
export {
  CUA_DRIVER_VERSION,
  CUA_DRIVER_ASSET_NAME,
  CUA_DRIVER_DOWNLOAD_URL,
  CUA_DRIVER_ZIP_SHA256,
} from "./computer/release.ts";
export { createComputerTools, mapComputerToolArgs } from "./tools/computer/tools.ts";
export { computerToolSpecs } from "./tools/computer/specs.ts";
export { McpManager } from "./mcp/manager.ts";
export { SkillManager } from "./skills/manager.ts";
export { SpeechService } from "./speech/speech-service.ts";
export { MediaCaptureService } from "./media/capture-service.ts";
export { CapabilityService } from "./services/capability-service.ts";
export { InstanceService } from "./services/instance-service.ts";
export { ModelCatalogService } from "./services/model-catalog-service.ts";
export { ModelSourceService } from "./services/model-source-service.ts";
export { QuotaService } from "./services/quota-service.ts";
export { SiwcService } from "./services/siwc-service.ts";
