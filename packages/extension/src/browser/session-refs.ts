import type { Locator, Page } from "playwright-core";
import type { TakenSnapshot } from "./snapshot";

/**
 * 页面 ref 注册表：会话快照后重建 eN → 可读标签映射，
 * 动作前校验 ref 格式与有效性，并在 DOM 中已失效时清理缓存。
 */
export class RefRegistry {
  private readonly refs = new Map<string, string>();

  replace(snapshot: TakenSnapshot): void {
    this.refs.clear();
    for (const item of snapshot.refs) {
      this.refs.set(item.ref, item.label);
    }
  }

  clear(): void {
    this.refs.clear();
  }

  async resolve(page: Page, ref: string): Promise<{ locator: Locator; label: string }> {
    const trimmed = String(ref ?? "").trim();
    if (!/^e\d+$/.test(trimmed)) {
      throw new Error(`ref 格式无效：${ref}。请使用 browser_snapshot 返回的 eN 形式。`);
    }
    if (!this.refs.has(trimmed)) {
      throw new Error(`ref ${trimmed} 已失效，请重新调用 browser_snapshot 获取最新 ref。`);
    }
    const locator = page.locator(`[data-native-agent-ref="${trimmed}"]`);
    if ((await locator.count()) === 0) {
      this.refs.delete(trimmed);
      throw new Error(`ref ${trimmed} 已失效，请重新调用 browser_snapshot 获取最新 ref。`);
    }
    return { locator: locator.first(), label: this.refs.get(trimmed) ?? "" };
  }
}
