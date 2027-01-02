export type VisualTheme = "dark" | "light";

/** 统一视觉色板：所有 visual 渲染器与沙箱 PALETTE 共用同一组语义色令牌 */
export type VisualPalette = {
  /** 主强调色（链接/高亮色） */
  primary: string;
  /** 主文字色（fg） */
  text: string;
  /** 次级文字/弱化标签色 */
  muted: string;
  /** 会话画布背景色（bg） */
  background: string;
  /** 编辑器控件表面底色 */
  surface: string;
  /** 连线/边线色（含箭头） */
  line: string;
  /** 默认节点填充色 */
  nodeFill: string;
  /** 默认节点描边色 */
  nodeBorder: string;
  /** 网格/细分割线色 */
  border: string;
  /** 分组/子图底色 */
  clusterBkg: string;
  /** 分组/子图边框色 */
  clusterBorder: string;
  /** 连线标签底色 */
  edgeLabelBkg: string;
  success: string;
  warning: string;
  danger: string;
  /** 分类色序列（8 色） */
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
