export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** 中止信号触发时抛出；由调用方统一按 aborted 收尾 */
export function abortError(): Error {
  const error = new Error("已中止");
  error.name = "AbortError";
  return error;
}

/** 中止检查：统一收口，避免每个等待点各写一份回滚 + 事件发射 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw abortError();
  }
}
