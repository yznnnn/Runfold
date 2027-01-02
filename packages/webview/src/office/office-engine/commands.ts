export interface CommandStateLike {
  enabled?: boolean;
  active?: boolean | "mixed";
  value?: unknown;
  disabledReason?: { message?: string };
}

export interface CommandStore {
  getState(id: string, args?: unknown): CommandStateLike | undefined;
  execute(id: string, args: unknown): Promise<unknown>;
  subscribe(listener: () => void): () => void;
}

/** 从编辑器 API 中安全提取命令 Store，非 BetterOffice 实例返回 null */
export function commandStoreOf(api: unknown): CommandStore | null {
  const store = (api as { commands?: CommandStore } | null | undefined)?.commands;
  return store && typeof store.getState === "function" && typeof store.execute === "function"
    ? store
    : null;
}

/** 安全读取单条命令状态：引擎未注册命令或读取抛错时返回 undefined */
export function readCommandState(
  store: CommandStore | null | undefined,
  id: string,
  args?: unknown,
): CommandStateLike | undefined {
  if (!store) {
    return undefined;
  }
  try {
    return store.getState(id, args);
  } catch {
    return undefined;
  }
}

/** 批量读取命令状态（逐条隔离异常） */
export function readCommandStates(
  store: CommandStore,
  ids: readonly string[],
): Record<string, CommandStateLike | undefined> {
  const states: Record<string, CommandStateLike | undefined> = {};
  for (const id of ids) {
    states[id] = readCommandState(store, id);
  }
  return states;
}

/** 提取引擎命令或 Promise 异常的错误信息，无错误时返回 null */
export function commandErrorMessage(result: unknown, error?: unknown): string | null {
  if (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (result && typeof result === "object" && (result as { ok?: boolean }).ok === false) {
    const failure = (result as { failure?: { message?: string } }).failure;
    return failure?.message ?? null;
  }
  return null;
}

/** 执行引擎命令并归一化错误消息（供工具栏/右键菜单共用），无 store 时不执行 */
export async function runEngineCommand(
  store: CommandStore | null,
  id: string,
  args: unknown,
): Promise<string | null> {
  if (!store) {
    return null;
  }
  try {
    const result = await store.execute(id, args);
    return commandErrorMessage(result);
  } catch (error) {
    return commandErrorMessage(undefined, error);
  }
}
