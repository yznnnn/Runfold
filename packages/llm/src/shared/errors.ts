export function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

export function formatHttpError(status: number, detail: string): Error {
  return new Error(`模型请求失败（HTTP ${status}）：${detail.slice(0, 500) || "未知错误"}`);
}

export function formatRequestError(message: string): Error {
  return new Error(`模型请求失败：${message}`);
}

/** SDK 错误 message 通常带有 `${status} ` 前缀，提取状态码后的正文 */
export function stripStatusPrefix(message: string, status: number | undefined): string {
  if (status === undefined) {
    return message;
  }
  const prefix = `${status} `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : message;
}
