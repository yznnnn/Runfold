/**
 * `/api/v1` HTTP API 跨网络 JSON 契约：纯数据请求 / 响应 DTO，
 * 不包含客户端、路由、错误类等运行时实现，也不依赖 Node / Buffer 类型。
 */

/** GET /api/v1/health 响应 */
export interface HealthResponse {
  ok: boolean;
  apiVersion: number;
}

/** 技能 / 资源清单中的文件条目 */
export interface ManifestFileInfo {
  path: string;
  size: number;
  sha256: string;
}

export type SkillFileInfo = ManifestFileInfo;

export type ResourceFileInfo = ManifestFileInfo;

/** GET /api/v1/skills/manifest 响应 */
export interface SkillManifestResponse {
  files: SkillFileInfo[];
}

/** GET /api/v1/resources/manifest 响应 */
export interface ResourceManifestResponse {
  files: ResourceFileInfo[];
}

/** PUT /api/v1/machines/:machineKey 请求体 */
export interface MachineRegistrationRequest {
  name: string;
  platform: string;
}

/** PUT /api/v1/machines/:machineKey 响应（同时是归档列表中的机器条目结构） */
export interface MachineRegistration {
  machineKey: string;
  name: string;
  platform: string;
  lastSeenAt: number;
}

/** PUT /api/v1/workspaces/:machineKey/:workspaceKey/index 响应 */
export interface IndexWriteResponse {
  etag: string;
}

/** POST /api/v1/workspaces/:machineKey/:workspaceKey/sessions/:sessionId/append 请求体 */
export interface SessionAppendRequest {
  offset: number;
  data: string;
}

/** POST /api/v1/workspaces/:machineKey/:workspaceKey/sessions/:sessionId/append 成功响应 */
export interface SessionAppendResponse {
  size: number;
}

/** GET /api/v1/resources/speech-model/status 与 POST .../download 响应 */
export interface ServerSpeechStatus {
  installed: boolean;
  ready: boolean;
  downloading: boolean;
  receivedBytes?: number;
  totalBytes?: number;
  error?: string;
}

export type ArchiveMachineInfo = MachineRegistration;

export interface ArchiveSessionSummary {
  machineKey: string;
  workspaceKey: string;
  workspaceRoot: string;
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model: string;
  stepCount: number;
}

/** GET /api/v1/archive/sessions 响应（与 scanArchive 汇总结构一致） */
export interface ArchiveScanResult {
  machines: ArchiveMachineInfo[];
  sessions: ArchiveSessionSummary[];
}
