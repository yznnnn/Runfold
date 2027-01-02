---
name: visual
description: 在回答中绘制流程图、时序图、状态机、DOT 依赖图、分子结构、关系网络、数据图表、函数图像、平面几何、向量矩阵变换或 3D 场景时使用。通过 runfoldViz-* 代码块输出图形，由会话界面自动渲染为可交互图形。
metadata:
  prompt-hook: 回答遵循“一图胜千言”：当内容涉及流程、层级、依赖、人物/实体关系、数据对比或趋势、几何与空间结构、分子结构等关系密集型信息时，优先用图形承载核心信息，先调用 load_skill("visual")，再按其中的路由表输出 runfoldViz-* 代码块；文字只补充结论和关键解释，不要用大段文字复述图中已有内容。简单观点、论证或短结论保持文字回答，不要为了画图而强行配图；不要手写 SVG。
---

# 会话内图形绘制

一图胜千言：能用图形表达清楚的结构、关系和趋势，不要用大段文字让用户自行脑补；但图形只用于关系密集型内容，不为简单结论强行配图，文字也不要重复图中已有信息。

会话界面会把带有 `runfoldViz-` 前缀的 Markdown 代码块渲染成图形卡片；普通代码块（如 ` ```svg `、` ```mermaid `、` ```dot `）仍只作为源码展示，不要混用。

## 选型路由表

| 场景 | 语言标签 | 写法 |
| --- | --- | --- |
| 流程图、时序图、状态机、ER 图、类图、甘特图、思维导图 | `runfoldViz-mermaid` | 原生 Mermaid DSL |
| 代码模块依赖、调用关系、成环与分簇结构 | `runfoldViz-dot` | 原生 Graphviz DOT |
| 化学分子结构、药物/有机物分子式展示 | `runfoldViz-smiles` | 原生 SMILES 字符串（一个代码块一个分子） |
| 历史人物、实体关系、组织架构等关系网络 | `runfoldViz-cytoscape` | 原生 JS，操作已注入的 `cy` |
| 柱状图、折线图、饼图、散点图等统计数据图表 | `runfoldViz-echarts` | 原生 JS，调用已注入的 `chart.setOption(...)` |
| 平面函数/几何/向量/矩阵变换、参数滑块联动 | `runfoldViz-jsxgraph` | 原生 `board.create(...)` JS |
| 三维几何、空间向量、立体场景与旋转观察 | `runfoldViz-three` | 原生 Three.js JS，向 `scene` 添加对象 |

需要更完整的语法、元素参数或示例时，调用 `load_skill("visual", file: "references/<类型>.md")` 读取对应参考（`mermaid.md`、`dot.md`、`smiles.md`、`cytoscape.md`、`echarts.md`、`jsxgraph.md`、`three.md`）。

## 通用规则

1. **代码块标签干净**：第一行反引号后直接写对应 `runfoldViz-*` 标签，不要附加参数；围栏内第一行即可写代码或头部注释。
2. **不要写初始化样板**：
   - Mermaid 不要写 `%%{init: ...}%%` 或固定背景；DOT 不要写固定 `bgcolor` 与默认黑白配色，宿主会注入主题默认样式；SMILES 只写 SMILES 字符串与 `//` 注释，不要写颜色或字体配置；
   - JSXGraph 不要调用 `JXG.JSXGraph.initBoard`，也不要重复创建坐标轴；画板 `board`、`JXG`、`PALETTE` 已注入；
   - Cytoscape 不要重新 `cytoscape({...})`，直接使用注入的 `cy`；ECharts 不要调用 `echarts.init`，直接使用 `chart.setOption(...)`；Three.js 不要新建 `WebGLRenderer`，直接向 `scene` 添加对象并使用注入的 `camera` / `controls`。
3. **配色跟随主题**：
   - 所有 visual 类型共用宿主统一派生的色板：JS 沙箱引擎使用注入的 `PALETTE`，可用 `PALETTE.primary`（主强调色）、`PALETTE.text`（主文字）、`PALETTE.muted`（次级文字）、`PALETTE.background`（画布底色）、`PALETTE.surface`（表面底色）、`PALETTE.line`（连线色）、`PALETTE.nodeFill` / `PALETTE.nodeBorder`（节点默认填充/描边）、`PALETTE.border`（细网格线）、`PALETTE.success` / `PALETTE.warning` / `PALETTE.danger`、`PALETTE.series`（8 色分类色数组）；不要硬编码黑白背景或文字色；
   - Graphviz DOT 可在带引号的属性值中写上述 `PALETTE.*` 占位符（如 `color="PALETTE.line"`、`fillcolor="PALETTE.nodeFill"`），宿主渲染前会替换为当前主题实际色值；未写的默认节点底色/描边/连线/字号也会自动适配主题。
4. **安全红线**：禁止 `import` / `require` / `fetch` / `XMLHttpRequest` / `WebSocket` / 外链脚本或图片 URL；禁止访问 `parent` / `top`；禁止无界 `while` 循环，迭代一律用有限次数 `for`。
5. **篇幅简洁**：单个图形建议控制在 60 行以内，聚焦表达核心关系，不要堆叠无关元素。
6. **可选头部注释**（写在代码最前面，不写则用默认值）：
   - `// @bbox [左, 上, 右, 下]`：仅 JSXGraph 使用，默认 `[-5, 5, 5, -5]`；
   - `// @height 360`：JS 沙箱引擎（JSXGraph、Cytoscape、ECharts、Three.js）与 SMILES 的画布高度，默认 `360`，会被限制在 `120`–`720`；宽度始终自适应容器；DOT 与 Mermaid 高度自适应图形内容。

## 最小正例

流程图：

```runfoldViz-mermaid
flowchart LR
  A[用户输入] --> B{类型判断}
  B --> C[渲染器 A]
  B --> D[渲染器 B]
```

依赖图：

```runfoldViz-dot
digraph deps {
  rankdir=LR;
  node [shape=box, style=rounded, color="PALETTE.primary"];
  app [label="App"];
  api [label="API"];
  db [label="DB", shape=cylinder];
  app -> api [label="HTTP"];
  api -> db [label="SQL"];
}
```

分子结构：

```runfoldViz-smiles
// @height 340
CC(=O)Oc1ccccc1C(=O)O // 阿司匹林
```

关系网络：

```runfoldViz-cytoscape
// @height 360
cy.add([
  { data: { id: 'core', label: '核心', color: PALETTE.primary } },
  { data: { id: 'a', label: '模块 A', color: PALETTE.series[0] } },
  { data: { id: 'b', label: '模块 B', color: PALETTE.series[1] } },
  { data: { id: 'e1', source: 'core', target: 'a', label: '调用' } },
  { data: { id: 'e2', source: 'core', target: 'b', label: '依赖' } }
]);
```

数据图表：

```runfoldViz-echarts
// @height 360
chart.setOption({
  tooltip: { trigger: 'axis' },
  xAxis: { type: 'category', data: ['Q1', 'Q2', 'Q3', 'Q4'] },
  yAxis: { type: 'value' },
  series: [{ type: 'bar', data: [120, 156, 140, 188], itemStyle: { color: PALETTE.series[0] }, barMaxWidth: 28 }]
});
```

滑块联动数形结合：

```runfoldViz-jsxgraph
// @bbox [-5, 4, 5, -4]
const a = board.create('slider', [[-4, 3.2], [-1, 3.2], [0, 1, 3]], { name: 'a', snapWidth: 0.1 });
board.create('arrow', [[0, 0], [2, 1]], { strokeColor: PALETTE.muted, strokeWidth: 2 });
board.create('arrow', [[0, 0], [() => a.Value() * 2, () => a.Value() * 1]], { strokeColor: PALETTE.primary, strokeWidth: 3 });
board.create('text', [-1, -2.5, () => '变换后长度 = ' + (a.Value() * Math.sqrt(5)).toFixed(2)], { fontSize: 14, strokeColor: PALETTE.text });
```

三维场景：

```runfoldViz-three
// @height 400
scene.add(new THREE.GridHelper(10, 10, PALETTE.muted, PALETTE.muted));
scene.add(new THREE.AxesHelper(2.5));
const cube = new THREE.Mesh(
  new THREE.BoxGeometry(2, 2, 2),
  new THREE.MeshStandardMaterial({ color: PALETTE.primary, roughness: 0.35 })
);
scene.add(cube);
camera.position.set(5, 4, 6);
controls.target.set(0, 0, 0);
```

需要更多元素或复杂写法时，先读取对应 `references/` 参考文档再输出。
