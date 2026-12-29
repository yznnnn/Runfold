---
name: visual
description: 在回答中绘制流程图、时序图、状态机、思维导图、函数图像、平面几何与向量矩阵变换等图形，或需要参数滑块联动演示时使用。通过 runfoldViz-* 代码块输出图形，由会话界面自动渲染为可交互图形。
metadata:
  prompt-hook: 当用户要求画流程图/结构图/关系图，或需要用图形讲解函数、几何、向量与矩阵变换时，先调用 load_skill("visual")，再按其中的路由表输出 runfoldViz-* 代码块；不要手写 SVG。
---

# 会话内图形绘制

用图形代替大段文字解释抽象关系。会话界面会把带有 `runfoldViz-` 前缀的 Markdown 代码块渲染成图形卡片；普通代码块（如 ` ```svg `、` ```mermaid `）仍只作为源码展示，不要混用。

## 选型路由表

| 场景 | 语言标签 | 写法 |
| --- | --- | --- |
| 流程图、时序图、状态机、ER 图、类图、甘特图、思维导图 | `runfoldViz-mermaid` | 原生 Mermaid DSL |
| 平面函数/几何/向量/矩阵变换、参数滑块联动演示 | `runfoldViz-jsxgraph` | 原生 `board.create(...)` JS |

需要更完整的语法、元素参数或示例时，调用 `load_skill("visual", file: "references/mermaid.md")` 或 `load_skill("visual", file: "references/jsxgraph.md")` 读取对应参考。

## 通用规则

1. **代码块标签干净**：第一行反引号后直接写 `runfoldViz-mermaid` 或 `runfoldViz-jsxgraph`，不要附加参数；围栏内第一行即可写代码或头部注释。
2. **不要写主题初始化**：
   - Mermaid 不要写 `%%{init: ...}%%` 或固定深色/浅色背景，宿主会按当前 VS Code 主题初始化；
   - JSXGraph 不要调用 `JXG.JSXGraph.initBoard`，画板 `board`、命名空间 `JXG` 与主题色板 `PALETTE` 已注入脚本。
3. **配色用 `PALETTE`**：`PALETTE.primary`、`PALETTE.text`、`PALETTE.muted`、`PALETTE.success`、`PALETTE.warning`、`PALETTE.danger`，多条曲线/向量从 `PALETTE.series` 数组取色；不要硬编码黑白背景，保证深色/浅色主题下可读。
4. **安全红线**：禁止 `import` / `require` / `fetch` / `XMLHttpRequest` / `WebSocket` / 外链脚本或图片 URL；禁止访问 `parent` / `top`；禁止无界 `while` 循环，迭代一律用有限次数 `for`。
5. **篇幅简洁**：单个图形建议控制在 60 行以内，聚焦表达核心关系，不要堆叠无关元素。
6. **JSXGraph 可选头部注释**：
   - `// @bbox [左, 上, 右, 下]`：数学坐标系范围，默认 `[-5, 5, 5, -5]`；
   - `// @height 360`：画布像素高度，默认 `360`，范围会被限制在 `120`–`720`；宽度始终自适应容器。

## 最小正例

流程图：

```runfoldViz-mermaid
flowchart LR
  A[用户输入] --> B{类型判断}
  B --> C[渲染器 A]
  B --> D[渲染器 B]
```

滑块联动数形结合：

```runfoldViz-jsxgraph
// @bbox [-5, 4, 5, -4]
const a = board.create('slider', [[-4, 3.2], [-1, 3.2], [0, 1, 3]], { name: 'a', snapWidth: 0.1 });
board.create('arrow', [[0, 0], [2, 1]], { strokeColor: PALETTE.muted, strokeWidth: 2 });
board.create('arrow', [[0, 0], [() => a.Value() * 2, () => a.Value() * 1]], { strokeColor: PALETTE.primary, strokeWidth: 3 });
board.create('text', [-1, -2.5, () => '变换后长度 = ' + (a.Value() * Math.sqrt(5)).toFixed(2)], { fontSize: 14, strokeColor: PALETTE.text });
```

需要更多元素或复杂写法时，先读取对应 `references/` 参考文档再输出。
