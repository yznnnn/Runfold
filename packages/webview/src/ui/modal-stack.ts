export interface ModalStackEntry {
  id: symbol;
  closeOnEscape: boolean;
  onEscape: () => void;
}

/** 模态栈：叠放时 Esc 只作用于最顶层弹层（纯 TS，可独立单测） */
export class ModalStack {
  private readonly entries: ModalStackEntry[] = [];

  push(entry: ModalStackEntry): () => void {
    this.entries.push(entry);
    return () => {
      const index = this.entries.findIndex((item) => item.id === entry.id);
      if (index !== -1) {
        this.entries.splice(index, 1);
      }
    };
  }

  size(): number {
    return this.entries.length;
  }

  top(): ModalStackEntry | undefined {
    return this.entries[this.entries.length - 1];
  }

  handleEscape(): boolean {
    const top = this.top();
    if (!top) {
      return false;
    }
    if (top.closeOnEscape) {
      top.onEscape();
    }
    return true;
  }
}
