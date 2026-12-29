export type VisualTheme = "dark" | "light";

export type VisualPalette = {
  primary: string;
  text: string;
  muted: string;
  success: string;
  warning: string;
  danger: string;
  series: string[];
  [key: string]: string | string[];
};

export interface RenderContext {
  theme: VisualTheme;
  /** 组件卸载或重新渲染时取消过期异步 */
  signal: AbortSignal;
  /** 当前主题色板，供 JS 沙箱或引擎配色使用 */
  palette: VisualPalette;
}

export interface MountResult {
  /** 释放引擎实例、WebGL 上下文、定时器与沙箱 iframe */
  cleanup: () => void;
  /** 返回当前静态快照（供导出 HTML 使用） */
  getSnapshotHtml?: () => string | null;
}

export interface VisualRenderer {
  /** 完整语言标签（小写归一后），如 "runfoldviz-jsxgraph" */
  readonly language: string;
  /** 卡片头部展示名，如 "JSXGraph"、"Mermaid" */
  readonly label: string;
  /** 全屏弹窗内是否以更大尺寸重新挂载交互实例（默认使用静态快照） */
  readonly supportsInteractiveZoom?: boolean;
  /** 源码视图语法高亮语言标识（传给 highlight.js，如 javascript、mermaid、dot） */
  readonly codeLanguage?: string;
  mount(container: HTMLElement, code: string, ctx: RenderContext): Promise<MountResult>;
}
