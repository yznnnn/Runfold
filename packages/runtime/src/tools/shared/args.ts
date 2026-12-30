/** 工具参数校验与序列化辅助 */
export function asString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`参数 ${name} 必须是非空字符串`);
  }
  return value;
}

export function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
