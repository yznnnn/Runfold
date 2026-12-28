import type { RunfoldApiClient } from "./http-client.ts";

/** 客户端模式会话读写的远端传输接口：由 SyncService 侧用 HTTP 客户端实现 */
export interface RemoteSessionTransport {
  isOnline(): boolean;
  getIndex(): Promise<{ text: string; etag: string | null } | null>;
  putIndex(body: string, etag: string | null): Promise<{ etag: string }>;
  getSession(sessionId: string): Promise<{ bytes: Buffer } | null>;
  appendSession(sessionId: string, offset: number, data: string): Promise<{ size: number }>;
  deleteSession(sessionId: string): Promise<void>;
  getAsset(sessionId: string, asset: string): Promise<Buffer | null>;
  putAsset(sessionId: string, asset: string, bytes: Buffer): Promise<void>;
}

export class OfflineSessionError extends Error {
  constructor(message = "当前离线，无法写入会话；写入会话需要连接中心服务器") {
    super(message);
    this.name = "OfflineSessionError";
  }
}

export const OFFLINE_SESSION_READ_MESSAGE = "当前离线，且该会话未缓存，无法查看";

export function createRemoteSessionTransport(options: {
  client: RunfoldApiClient;
  machineKey: string;
  workspaceKey: string;
  isOnline: () => boolean;
}): RemoteSessionTransport {
  const { client, machineKey, workspaceKey, isOnline } = options;
  const requireOnline = (): void => {
    if (!isOnline()) {
      throw new OfflineSessionError();
    }
  };
  return {
    isOnline,
    async getIndex() {
      const result = await client.getIndex(machineKey, workspaceKey);
      if (!result) {
        return null;
      }
      return { text: result.bytes.toString("utf8"), etag: result.etag };
    },
    async putIndex(body, etag) {
      requireOnline();
      return client.putIndex(machineKey, workspaceKey, body, etag);
    },
    async getSession(sessionId) {
      const result = await client.getSession(machineKey, workspaceKey, sessionId);
      return result ? { bytes: result.bytes } : null;
    },
    async appendSession(sessionId, offset, data) {
      requireOnline();
      return client.appendSession(machineKey, workspaceKey, sessionId, offset, data);
    },
    async deleteSession(sessionId) {
      requireOnline();
      await client.deleteSession(machineKey, workspaceKey, sessionId);
    },
    async getAsset(sessionId, asset) {
      return client.getAsset(machineKey, workspaceKey, sessionId, asset);
    },
    async putAsset(sessionId, asset, bytes) {
      requireOnline();
      await client.putAsset(machineKey, workspaceKey, sessionId, asset, bytes);
    },
  };
}
