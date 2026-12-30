/** 运行层只需要的日志接收接口，兼容 vscode.OutputChannel 与 CLI logger。 */
export interface LogSink {
  appendLine(line: string): void;
}

/** 运行层实例令牌存取所需的最小密钥接口。 */
export interface SecretStorageLike {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}
