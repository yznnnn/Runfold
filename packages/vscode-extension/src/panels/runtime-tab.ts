import * as vscode from "vscode";

export interface RuntimeTabCreateOptions {
  viewType: string;
  title: string;
  viewColumn?: vscode.ViewColumn;
  preserveFocus?: boolean;
}

/**
 * 运行时标签页宿主：统一 createWebviewPanel 的公共选项、聚焦与安全销毁，
 * 供会话、浏览器等以运行时 ID 标识的 Webview 标签页复用。
 */
export class RuntimeTabHost {
  constructor(private readonly extensionUri: vscode.Uri) {}

  create(options: RuntimeTabCreateOptions): vscode.WebviewPanel {
    return vscode.window.createWebviewPanel(
      options.viewType,
      options.title,
      {
        viewColumn: options.viewColumn ?? vscode.ViewColumn.Active,
        preserveFocus: options.preserveFocus ?? false,
      },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist")],
      },
    );
  }

  /** 聚焦已有标签页；不传列时留在原编辑器组 */
  reveal(panel: vscode.WebviewPanel, viewColumn?: vscode.ViewColumn, preserveFocus = false): void {
    panel.reveal(viewColumn ?? panel.viewColumn, preserveFocus);
  }

  /** 安全销毁面板，忽略 VS Code 已提前关闭的情况 */
  dispose(panel: vscode.WebviewPanel): void {
    try {
      panel.dispose();
    } catch {
      // 面板可能已被 VS Code 关闭
    }
  }
}

/** 注册运行时标签页的序列化恢复：解析并校验资源 ID 后交给 revive 重新挂载 */
export function registerRuntimeTabSerializer(
  viewType: string,
  resolveId: (state: unknown) => string | undefined,
  revive: (panel: vscode.WebviewPanel, id: string) => void | Promise<void>,
): vscode.Disposable {
  return vscode.window.registerWebviewPanelSerializer(viewType, {
    deserializeWebviewPanel: async (panel, state) => {
      const id = resolveId(state);
      if (!id) {
        panel.dispose();
        return;
      }
      await revive(panel, id);
    },
  });
}
