import * as path from "node:path";
import { atomicWriteJson, readJsonWithRetry } from "./storage.ts";

const DEFAULT_FILE_MODE = 0o600;

/** 文档编解码端口：由领域调用方提供，存储层只透传原始 JSON 对象，不解释业务字段 */
export interface JsonDocumentCodec<T> {
  parse(raw: Record<string, unknown>): T;
  defaults(): T;
}

export interface JsonDocumentStoreOptions<T> {
  filePath: string;
  log: (line: string) => void;
  codec: JsonDocumentCodec<T>;
  readOnly?: boolean;
  readOnlyMessage?: string;
  mode?: number;
  /** 非只读首次加载：由调用方完成迁移与持久化后返回文档 */
  loadInitial?: () => Promise<T>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 内容无关的 JSON 文档存储机制：
 * 负责串行写队列、内存缓存、原子落盘、只读缓存与远端快照写入；
 * 文档结构、默认值与业务迁移全部由注入的 codec / loadInitial 负责。
 */
export class JsonDocumentStore<T> {
  private readonly filePath: string;
  private readonly fileName: string;
  private readonly log: (line: string) => void;
  private readonly codec: JsonDocumentCodec<T>;
  private readonly readOnly: boolean;
  private readonly readOnlyMessage: string;
  private readonly mode: number;
  private readonly loadInitial?: () => Promise<T>;
  private state?: T;
  private loading?: Promise<T>;
  private chain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(options: JsonDocumentStoreOptions<T>) {
    this.filePath = options.filePath;
    this.fileName = path.basename(options.filePath);
    this.log = options.log;
    this.codec = options.codec;
    this.readOnly = options.readOnly === true;
    this.readOnlyMessage =
      options.readOnlyMessage ?? "当前为只读模式，不允许修改本地配置文档";
    this.mode = options.mode ?? DEFAULT_FILE_MODE;
    this.loadInitial = options.loadInitial;
  }

  isReadOnly(): boolean {
    return this.readOnly;
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyChange(): void {
    for (const listener of this.listeners) {
      try {
        const result: unknown = listener();
        if (result && typeof (result as Promise<unknown>).catch === "function") {
          void (result as Promise<unknown>).catch((error) => {
            this.log(`[storage] 文档变更监听器异常：${formatError(error)}`);
          });
        }
      } catch (error) {
        this.log(`[storage] 文档变更监听器异常：${formatError(error)}`);
      }
    }
  }

  async read(): Promise<T> {
    return structuredClone(await this.ensureLoaded());
  }

  async update<R>(mutate: (draft: T) => R | Promise<R>): Promise<R> {
    if (this.readOnly) {
      throw new Error(this.readOnlyMessage);
    }
    const task = this.chain.then(async () => {
      const base = await this.ensureLoaded();
      const draft = structuredClone(base);
      const result = await mutate(draft);
      await this.persist(draft);
      this.state = draft;
      this.notifyChange();
      return result;
    });
    this.chain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /** 远端快照写入本地缓存文件（保持原始 JSON 结构）并刷新内存状态，不触发本地迁移 */
  async applyRemoteSnapshot(payload: Buffer | string): Promise<T> {
    const text = typeof payload === "string" ? payload : payload.toString("utf8");
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(`服务器返回的 ${this.fileName} 无法解析`);
    }
    if (!isRecord(raw)) {
      throw new Error(`服务器返回的 ${this.fileName} 结构非法`);
    }
    const doc = this.codec.parse(raw);
    await atomicWriteJson(this.filePath, raw, this.mode);
    this.state = doc;
    this.loading = undefined;
    this.notifyChange();
    return structuredClone(doc);
  }

  private ensureLoaded(): Promise<T> {
    if (this.state) {
      return Promise.resolve(this.state);
    }
    if (!this.loading) {
      const loader = this.readOnly
        ? this.loadCacheOnly()
        : this.loadInitial
          ? this.loadInitial()
          : this.loadPlain();
      this.loading = loader
        .then((state) => {
          this.state = state;
          return state;
        })
        .finally(() => {
          this.loading = undefined;
        });
    }
    return this.loading;
  }

  private async loadPlain(): Promise<T> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.filePath, this.log);
    if (result.status === "ok" && isRecord(result.value)) {
      return this.codec.parse(result.value);
    }
    return this.codec.defaults();
  }

  /** 只读缓存加载：不迁移、不写盘 */
  private async loadCacheOnly(): Promise<T> {
    const result = await readJsonWithRetry<Record<string, unknown>>(this.filePath, this.log);
    if (result.status === "ok" && isRecord(result.value)) {
      return this.codec.parse(result.value);
    }
    if (result.status === "error") {
      this.log(`[storage] 本地缓存 ${this.fileName} 无法解析，使用默认只读配置`);
    }
    return this.codec.defaults();
  }

  private async persist(doc: T): Promise<void> {
    await atomicWriteJson(this.filePath, doc, this.mode);
  }
}
