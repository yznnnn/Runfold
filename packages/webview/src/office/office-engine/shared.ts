export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function readSavedBytes(result: any): Promise<Uint8Array | null> {
  if (result instanceof ArrayBuffer) {
    return new Uint8Array(result);
  }
  if (result instanceof Uint8Array) {
    return result;
  }
  if (ArrayBuffer.isView(result)) {
    return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
  }
  if (result && typeof result.arrayBuffer === "function") {
    return new Uint8Array(await result.arrayBuffer());
  }
  return null;
}

/** 序列化编辑器当前字节；屏蔽 onSave 回调由调用方控制，这里只负责兼容各格式引擎的 save 接口 */
export async function serializeEngineBytes(api: any): Promise<Uint8Array | null> {
  try {
    if (typeof api.flushPendingInput === "function") {
      await api.flushPendingInput();
    }
  } catch {
    // XLSX 默认异步 API 在读取/调用 flushPendingInput 时会直接抛错，save() 自身会提交待输入内容
  }
  return readSavedBytes(await api.save());
}

export async function readVersionValue(api: any): Promise<string | undefined> {
  try {
    if (typeof api.version === "function") {
      const value = await api.version();
      return typeof value === "string" ? value : undefined;
    }
  } catch {
    // 版本读取失败不影响编辑与保存
  }
  return undefined;
}

export function parseA1(cell: string): { row: number; col: number } {
  const match = /^([A-Za-z]+)(\d+)$/.exec(cell.trim());
  if (!match) {
    throw new Error(`无法解析单元格地址：${cell}`);
  }
  let col = 0;
  for (const ch of match[1].toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { row: Number(match[2]) - 1, col: col - 1 };
}

export function joinNotes(notes: Array<string | undefined>): string | null {
  return notes.filter(Boolean).join("; ") || null;
}
