import type {
  HealthResponse,
  IndexWriteResponse,
  MachineRegistration,
  MachineRegistrationRequest,
  ResourceManifestResponse,
  SessionAppendRequest,
  SessionAppendResponse,
  SkillManifestResponse,
} from "@runfold/protocol";

export type {
  MachineRegistration,
  ResourceFileInfo,
  SkillFileInfo,
} from "@runfold/protocol";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail: { etag?: string | null; size?: number } = {},
  ) {
    super(message);
    this.name = "ApiError";
  }

  get isEtagMismatch(): boolean {
    return this.status === 412 && this.code === "etag_mismatch";
  }

  get isOffsetMismatch(): boolean {
    return this.status === 409 && this.code === "offset_mismatch";
  }

  /** 网络错误 / 超时 / 服务端 5xx：写入结果不确定，需要按对账流程处理 */
  get isNetworkUncertain(): boolean {
    return this.status === 0 || this.status >= 500;
  }
}

export interface RunfoldApiClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

interface RequestOptions {
  body?: string | Buffer | Uint8Array;
  headers?: Record<string, string>;
  timeoutMs?: number;
  raw?: boolean;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function extractErrorMessage(payload: unknown, fallback: string): { code: string; message: string; etag?: string | null; size?: number } {
  if (typeof payload === "object" && payload !== null) {
    const record = payload as Record<string, unknown>;
    const error = record.error;
    if (typeof error === "object" && error !== null) {
      const inner = error as Record<string, unknown>;
      return {
        code: typeof inner.code === "string" ? inner.code : "request_failed",
        message: typeof inner.message === "string" ? inner.message : fallback,
        ...(record.etag !== undefined ? { etag: record.etag as string | null } : {}),
        ...(typeof record.size === "number" ? { size: record.size } : {}),
      };
    }
  }
  return { code: "request_failed", message: fallback };
}

/** 客户端模式 HTTP 客户端：统一注入 Bearer 令牌、超时与错误码映射 */
export class RunfoldApiClient {
  readonly baseUrl: string;
  private token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RunfoldApiClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  setToken(token: string): void {
    this.token = token;
  }

  private async request(
    method: string,
    relativePath: string,
    options: RequestOptions = {},
  ): Promise<Response> {
    if (!this.baseUrl) {
      throw new ApiError(0, "network_error", "未配置中心服务器地址");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? this.timeoutMs);
    let response: Response;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.token}`,
        ...(options.headers ?? {}),
      };
      response = await this.fetchImpl(`${this.baseUrl}${relativePath}`, {
        method,
        headers,
        ...(options.body !== undefined ? { body: options.body as BodyInit } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timeout);
      const abortError = error instanceof Error && error.name === "AbortError";
      throw new ApiError(
        0,
        abortError ? "timeout" : "network_error",
        abortError ? "请求中心服务器超时" : `无法连接中心服务器：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    clearTimeout(timeout);
    if (!response.ok) {
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        payload = undefined;
      }
      const parsed = extractErrorMessage(payload, `HTTP ${response.status}`);
      throw new ApiError(
        response.status,
        parsed.code,
        parsed.message,
        {
          ...(parsed.etag !== undefined ? { etag: parsed.etag } : {}),
          ...(parsed.size !== undefined ? { size: parsed.size } : {}),
        },
      );
    }
    return response;
  }

  private async requestBytes(
    method: string,
    relativePath: string,
    options: RequestOptions = {},
  ): Promise<{ bytes: Buffer; etag: string | null }> {
    const response = await this.request(method, relativePath, options);
    const bytes = Buffer.from(await response.arrayBuffer());
    return { bytes, etag: response.headers.get("etag") };
  }

  private async requestJson<T>(
    method: string,
    relativePath: string,
    options: RequestOptions = {},
  ): Promise<T> {
    const response = await this.request(method, relativePath, options);
    return (await response.json()) as T;
  }

  async health(): Promise<HealthResponse> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/v1/health`, {
      method: "GET",
    }).catch((error: unknown) => {
      throw new ApiError(
        0,
        "network_error",
        `无法连接中心服务器：${error instanceof Error ? error.message : String(error)}`,
      );
    });
    if (!response.ok) {
      throw new ApiError(response.status, "health_failed", `健康检查失败（HTTP ${response.status}）`);
    }
    return (await response.json()) as HealthResponse;
  }

  async getSettings(): Promise<{ bytes: Buffer; etag: string | null }> {
    return this.requestBytes("GET", "/api/v1/settings");
  }

  async getSkillsManifest(): Promise<SkillManifestResponse> {
    return this.requestJson<SkillManifestResponse>("GET", "/api/v1/skills/manifest");
  }

  async getSkillFile(relativePath: string): Promise<{ bytes: Buffer; etag: string | null }> {
    const query = new URLSearchParams({ path: relativePath }).toString();
    return this.requestBytes("GET", `/api/v1/skills/file?${query}`);
  }

  async putMachine(
    machineKey: string,
    body: MachineRegistrationRequest,
  ): Promise<MachineRegistration> {
    return this.requestJson<MachineRegistration>(
      "PUT",
      `/api/v1/machines/${encodeURIComponent(machineKey)}`,
      {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  }

  async getIndex(
    machineKey: string,
    workspaceKey: string,
  ): Promise<{ bytes: Buffer; etag: string | null } | null> {
    try {
      return await this.requestBytes(
        "GET",
        `/api/v1/workspaces/${encodeURIComponent(machineKey)}/${encodeURIComponent(workspaceKey)}/index`,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async putIndex(
    machineKey: string,
    workspaceKey: string,
    body: string,
    etag: string | null,
  ): Promise<IndexWriteResponse> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (etag === null) {
      headers["If-None-Match"] = "*";
    } else {
      headers["If-Match"] = etag;
    }
    const result = await this.requestJson<IndexWriteResponse>(
      "PUT",
      `/api/v1/workspaces/${encodeURIComponent(machineKey)}/${encodeURIComponent(workspaceKey)}/index`,
      { headers, body },
    );
    return { etag: result.etag ?? "" };
  }

  async getSession(
    machineKey: string,
    workspaceKey: string,
    sessionId: string,
  ): Promise<{ bytes: Buffer; etag: string | null } | null> {
    try {
      return await this.requestBytes(
        "GET",
        `/api/v1/workspaces/${encodeURIComponent(machineKey)}/${encodeURIComponent(workspaceKey)}/sessions/${encodeURIComponent(sessionId)}`,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async appendSession(
    machineKey: string,
    workspaceKey: string,
    sessionId: string,
    offset: number,
    data: string,
  ): Promise<SessionAppendResponse> {
    const result = await this.requestJson<SessionAppendResponse>(
      "POST",
      `/api/v1/workspaces/${encodeURIComponent(machineKey)}/${encodeURIComponent(workspaceKey)}/sessions/${encodeURIComponent(sessionId)}/append`,
      {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ offset, data } satisfies SessionAppendRequest),
        timeoutMs: 60_000,
      },
    );
    if (typeof result.size !== "number") {
      throw new ApiError(500, "invalid_response", "服务器返回的追加结果缺失 size");
    }
    return { size: result.size };
  }

  async deleteSession(machineKey: string, workspaceKey: string, sessionId: string): Promise<void> {
    await this.request(
      "DELETE",
      `/api/v1/workspaces/${encodeURIComponent(machineKey)}/${encodeURIComponent(workspaceKey)}/sessions/${encodeURIComponent(sessionId)}`,
    );
  }

  async putAsset(
    machineKey: string,
    workspaceKey: string,
    sessionId: string,
    asset: string,
    bytes: Buffer,
  ): Promise<void> {
    await this.request(
      "PUT",
      `/api/v1/workspaces/${encodeURIComponent(machineKey)}/${encodeURIComponent(workspaceKey)}/sessions/${encodeURIComponent(sessionId)}/assets/${encodeURIComponent(asset)}`,
      { headers: { "Content-Type": "application/octet-stream" }, body: bytes, timeoutMs: 60_000 },
    );
  }

  async getAsset(
    machineKey: string,
    workspaceKey: string,
    sessionId: string,
    asset: string,
  ): Promise<Buffer | null> {
    try {
      const { bytes } = await this.requestBytes(
        "GET",
        `/api/v1/workspaces/${encodeURIComponent(machineKey)}/${encodeURIComponent(workspaceKey)}/sessions/${encodeURIComponent(sessionId)}/assets/${encodeURIComponent(asset)}`,
      );
      return bytes;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async getResourcesManifest(): Promise<ResourceManifestResponse> {
    return this.requestJson<ResourceManifestResponse>("GET", "/api/v1/resources/manifest");
  }

  async fetchResource(relativePath: string): Promise<Response> {
    const query = new URLSearchParams({ path: relativePath }).toString();
    return this.request("GET", `/api/v1/resources/file?${query}`, { timeoutMs: 120_000 });
  }
}
