export interface ComputerLockOptions {
  /** 空闲超时自动释放锁，默认 3 分钟 */
  idleTimeoutMs?: number;
  now?: () => number;
}

/** 桌面动作执行互斥锁：同一时刻只允许一个会话持有，不排队抢占 */
export class ComputerLock {
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private ownerId: string | undefined;
  private lastActiveAt = 0;

  constructor(options: ComputerLockOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 3 * 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  tryAcquire(sessionId: string): boolean {
    this.expireIdle();
    if (this.ownerId && this.ownerId !== sessionId) {
      return false;
    }
    this.ownerId = sessionId;
    this.lastActiveAt = this.now();
    return true;
  }

  touch(sessionId: string): void {
    if (this.ownerId === sessionId) {
      this.lastActiveAt = this.now();
    }
  }

  release(sessionId: string): void {
    if (this.ownerId === sessionId) {
      this.ownerId = undefined;
    }
  }

  releaseAll(): void {
    this.ownerId = undefined;
  }

  getOwner(): string | undefined {
    this.expireIdle();
    return this.ownerId;
  }

  private expireIdle(): void {
    if (this.ownerId && this.now() - this.lastActiveAt > this.idleTimeoutMs) {
      this.ownerId = undefined;
    }
  }
}

export interface ComputerBudgetOptions {
  maxActionCalls?: number;
  maxAtomicActions?: number;
  maxDurationMs?: number;
  now?: () => number;
}

interface BudgetEntry {
  turnKey: object | string;
  actionCalls: number;
  atomicActions: number;
  startedAt: number;
}

export type BudgetCheckResult = { ok: true } | { ok: false; reason: string };

/** 单会话单回合电脑动作预算：按回合标识（通常为本轮 AbortSignal）隔离计数 */
export class ComputerBudget {
  private readonly maxActionCalls: number;
  private readonly maxAtomicActions: number;
  private readonly maxDurationMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, BudgetEntry>();

  constructor(options: ComputerBudgetOptions = {}) {
    this.maxActionCalls = options.maxActionCalls ?? 40;
    this.maxAtomicActions = options.maxAtomicActions ?? 80;
    this.maxDurationMs = options.maxDurationMs ?? 10 * 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  consume(sessionId: string, turnKey: object | string, atomicUnits = 1): BudgetCheckResult {
    const now = this.now();
    let entry = this.entries.get(sessionId);
    if (!entry || entry.turnKey !== turnKey) {
      entry = { turnKey, actionCalls: 0, atomicActions: 0, startedAt: now };
      this.entries.set(sessionId, entry);
    }
    if (now - entry.startedAt > this.maxDurationMs) {
      return {
        ok: false,
        reason: `本轮电脑控制累计时长超过 ${Math.round(this.maxDurationMs / 60_000)} 分钟上限，请向用户汇报当前进度并等待下一步指示。`,
      };
    }
    if (entry.actionCalls + 1 > this.maxActionCalls) {
      return {
        ok: false,
        reason: `本轮电脑动作工具调用次数超过 ${this.maxActionCalls} 次预算上限，已拒绝继续执行。请向用户汇报已完成部分与卡点，不要继续循环尝试。`,
      };
    }
    if (entry.atomicActions + atomicUnits > this.maxAtomicActions) {
      return {
        ok: false,
        reason: `本轮电脑原子动作数量超过 ${this.maxAtomicActions} 步预算上限，已拒绝继续执行。请向用户汇报已完成部分并停止批量操作。`,
      };
    }
    entry.actionCalls += 1;
    entry.atomicActions += atomicUnits;
    return { ok: true };
  }

  clearSession(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  clear(): void {
    this.entries.clear();
  }
}
