import type { Page } from "playwright-core";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface InputDispatcherOptions {
  id: string;
  getPage(): Page;
  isClosed(): boolean;
  log?(line: string): void;
}

/** 人工接管输入注入：把鼠标、滚轮、键盘事件串行排队投递到当前页面 */
export class InputDispatcher {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: InputDispatcherOptions) {}

  /** 鼠标按下/抬起/移动（坐标相对页面视口 CSS 像素） */
  mouse(
    action: "move" | "down" | "up",
    x: number,
    y: number,
    button: "left" | "middle" | "right" = "left",
    clickCount = 1,
  ): void {
    if (this.options.isClosed() || !Number.isFinite(x) || !Number.isFinite(y)) {
      return;
    }
    const px = x;
    const py = y;
    const count = Math.min(3, Math.max(1, Math.floor(clickCount)));
    this.enqueue(async (page) => {
      await page.mouse.move(px, py);
      if (action === "down") {
        await page.mouse.down({ button, clickCount: count });
      } else if (action === "up") {
        await page.mouse.up({ button, clickCount: count });
      }
    });
  }

  wheel(deltaX: number, deltaY: number, x: number, y: number): void {
    if (
      this.options.isClosed() ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(deltaX) ||
      !Number.isFinite(deltaY)
    ) {
      return;
    }
    const px = x;
    const py = y;
    const dx = Math.max(-2000, Math.min(2000, deltaX));
    const dy = Math.max(-2000, Math.min(2000, deltaY));
    this.enqueue(async (page) => {
      await page.mouse.move(px, py);
      await page.mouse.wheel(dx, dy);
    });
  }

  key(key: string, modifiers: string[] = []): void {
    if (this.options.isClosed() || !key || key.length > 40) {
      return;
    }
    const allowed = new Set(["Alt", "Control", "Meta", "Shift"]);
    const combo = [...modifiers.filter((item) => allowed.has(item)).slice(0, 3), key].join("+");
    this.enqueue(async (page) => {
      await page.keyboard.press(combo);
    });
  }

  text(text: string): void {
    if (this.options.isClosed() || !text) {
      return;
    }
    this.enqueue(async (page) => {
      await page.keyboard.insertText(text);
    });
  }

  private enqueue(task: (page: Page) => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.options.isClosed()) {
        return;
      }
      try {
        await task(this.options.getPage());
      } catch (error) {
        this.options.log?.(
          `[browser:${this.options.id}] 人工输入注入失败：${errorMessage(error)}`,
        );
      }
    });
  }
}
