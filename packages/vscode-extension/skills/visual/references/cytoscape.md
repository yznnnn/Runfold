# Cytoscape 关系网络参考

使用语言标签 `runfoldViz-cytoscape`，围栏内写原生 JavaScript。宿主在断网沙箱中预先创建了交互画布并注入以下变量：

| 变量 | 说明 |
| --- | --- |
| `cy` | 已初始化、带主题默认样式的 Cytoscape 实例，直接 `cy.add(...)`、`cy.layout(...).run()` |
| `cytoscape` | Cytoscape 库函数（一般不需要重新初始化） |
| `PALETTE` | 当前统一色板：`primary`、`text`、`muted`、`background`、`surface`、`line`、`nodeFill`、`nodeBorder`、`border`、`success`、`warning`、`danger`、`series`（8 色数组） |
| `container` | 画布容器 DOM（一般不需要直接操作） |

不要调用 `cytoscape({ ... })` 新建实例；高度用头部注释 `// @height 380` 指定，默认 `360`。

## 默认样式与数据字段

- 节点：圆角矩形，默认背景 `PALETTE.nodeFill`、描边 `PALETTE.nodeBorder`、文字 `PALETTE.text`（与 Mermaid/DOT 节点风格一致）；**必须提供 `label`**（`data.label`）；
- 节点数据支持可选字段：`color`（实心背景色，标签文字自动按底色亮度取黑/白）、`textColor`（手动覆盖文字色）、`shape`（如 `ellipse`、`diamond`、`hexagon`）；仅在需要按类别着色时给节点设置 `color`；
- 边：默认带箭头、颜色 `PALETTE.line`、标签色 `PALETTE.muted`，数据支持 `label`、`color`、`textColor`；
- 内置样式类：`.highlight`（高亮边框与连线）、`.dimmed`（半透明弱化）；
- 宿主默认布局：模型未显式布局时自动使用 `breadthfirst`；也可以自己调用布局：

```js
cy.layout({ name: 'cose', animate: false, padding: 36, nodeDimensionsIncludeLabels: true }).run();
```

可选布局：`cose`（力导向）、`breadthfirst`（层级）、`concentric`（同心圆）、`circle`、`grid`、`preset`。

## 示例一：人物关系网络与点击高亮

```runfoldViz-cytoscape
// @height 380
cy.add([
  { data: { id: 'liu', label: '刘备', color: PALETTE.primary } },
  { data: { id: 'guan', label: '关羽', color: PALETTE.series[1] } },
  { data: { id: 'zhang', label: '张飞', color: PALETTE.series[1] } },
  { data: { id: 'zhuge', label: '诸葛亮', color: PALETTE.series[0] } },
  { data: { id: 'cao', label: '曹操', color: PALETTE.series[3] } },
  { data: { id: 'e1', source: 'liu', target: 'guan', label: '结义' } },
  { data: { id: 'e2', source: 'liu', target: 'zhang', label: '结义' } },
  { data: { id: 'e3', source: 'liu', target: 'zhuge', label: '三顾茅庐' } },
  { data: { id: 'e4', source: 'liu', target: 'cao', label: '对手' } }
]);

cy.layout({
  name: 'concentric',
  animate: false,
  padding: 36,
  minNodeSpacing: 48,
  concentric: (node) => node.degree(),
  levelWidth: () => 1
}).run();

cy.on('tap', 'node', (event) => {
  const node = event.target;
  cy.elements().removeClass('highlight dimmed');
  const neighborhood = node.closedNeighborhood();
  cy.elements().difference(neighborhood).addClass('dimmed');
  neighborhood.addClass('highlight');
});
```

## 示例二：组织架构（层级布局）

```runfoldViz-cytoscape
// @height 360
cy.add([
  { data: { id: 'ceo', label: 'CEO', color: PALETTE.primary } },
  { data: { id: 'cto', label: 'CTO', color: PALETTE.series[0] } },
  { data: { id: 'cfo', label: 'CFO', color: PALETTE.series[2] } },
  { data: { id: 'fe', label: '前端组', shape: 'diamond', color: PALETTE.series[1] } },
  { data: { id: 'be', label: '后端组', shape: 'diamond', color: PALETTE.series[1] } },
  { data: { id: 'fin', label: '财务组', shape: 'diamond', color: PALETTE.series[3] } },
  { data: { id: 'e1', source: 'ceo', target: 'cto' } },
  { data: { id: 'e2', source: 'ceo', target: 'cfo' } },
  { data: { id: 'e3', source: 'cto', target: 'fe' } },
  { data: { id: 'e4', source: 'cto', target: 'be' } },
  { data: { id: 'e5', source: 'cfo', target: 'fin' } }
]);

cy.layout({ name: 'breadthfirst', directed: true, animate: false, padding: 36, spacingFactor: 1.2 }).run();
```

## 编写建议

- 节点总数建议不超过 40 个、边不超过 80 条，避免视觉拥挤；
- 通过 `data.color` 按阵营/类别区分节点，使用 `PALETTE.series[n]`；
- 点击高亮时先 `cy.elements().removeClass('highlight dimmed')` 再添加样式类；
- 只使用有限次数循环构造批量节点，禁止无界 `while`；
- 不要访问 `window` / `document` / `parent` / `fetch` 等宿主或网络接口。
