# JSXGraph 图形参考

使用语言标签 `runfoldViz-jsxgraph`，围栏内写原生 JSXGraph `board.create(...)` 代码。脚本在断网沙箱 iframe 中执行，宿主已预先初始化画板并注入以下局部变量：

| 变量 | 说明 |
| --- | --- |
| `board` | 已创建好的二维坐标系画板，直接调用 `board.create(...)` |
| `JXG` | JSXGraph 命名空间（一般不需要直接使用） |
| `PALETTE` | 当前统一色板：`primary`、`text`、`muted`、`background`、`surface`、`line`、`nodeFill`、`nodeBorder`、`border`、`success`、`warning`、`danger`、`series`（8 色数组） |

不要调用 `JXG.JSXGraph.initBoard`、不要创建新的全局 `board`，也不要写 `window`/`document`/`fetch`/`setInterval` 等宿主或网络操作。坐标轴已经由宿主默认创建，**不要再用 `board.create('axis', ...)` 重复创建**（若模型代码手动创建了 axis，宿主会自动关闭默认轴以避免双坐标轴，但直接使用宿主坐标轴更简洁）。

## 可选头部注释

写在代码最前面，可只写其中一个：

```js
// @bbox [-5, 4, 5, -4]   // 数学坐标范围：[左, 上, 右, 下]，默认 [-5, 5, 5, -5]
// @height 360            // 画布像素高度，默认 360（限制在 120–720）
```

画布宽度始终自适应容器，不要指定像素宽度。

## 常用元素速查

| 元素 | 写法示例 |
| --- | --- |
| 点 | `board.create('point', [2, 1], { name: 'A', size: 4, strokeColor: PALETTE.primary, fillColor: PALETTE.primary })` |
| 箭头/向量 | `board.create('arrow', [[0, 0], [2, 1]], { strokeColor: PALETTE.primary, strokeWidth: 3 })` |
| 线段 | `board.create('segment', [A, B], { strokeColor: PALETTE.muted, dash: 2 })` |
| 直线 | `board.create('line', [A, B], { strokeColor: PALETTE.muted })` |
| 圆 | `board.create('circle', [O, 2], { strokeColor: PALETTE.series[0], strokeWidth: 2, fillOpacity: 0 })` |
| 多边形 | `board.create('polygon', [A, B, C], { fillColor: PALETTE.series[1], fillOpacity: 0.18, strokeColor: PALETTE.series[1] })` |
| 函数曲线 | `board.create('functiongraph', [x => x * x - 1], { strokeColor: PALETTE.series[0], strokeWidth: 2 })`（第一个参数建议写 `x => ...` 的 JS 箭头函数，范围可选如 `[f, -4, 4]`） |
| 参数滑块 | `const a = board.create('slider', [[-4, 3.2], [-1, 3.2], [0, 1, 3]], { name: 'a', snapWidth: 0.1 })` |
| 文本 | `board.create('text', [-3.6, 3.2, '说明'], { fontSize: 14, strokeColor: PALETTE.text })` |
| 中点 | `board.create('midpoint', [A, B], { name: 'M', size: 3 })` |
| 交点 | `board.create('intersection', [line1, line2, 0], { name: 'P' })` |
| 垂线/平行线 | `board.create('perpendicular', [line1, P], { strokeColor: PALETTE.muted })` / `board.create('parallel', [line1, P], { strokeColor: PALETTE.muted })` |
| 角度 | `board.create('angle', [A, B, C], { radius: 0.6, fillColor: PALETTE.warning, fillOpacity: 0.25 })` |

动态坐标使用函数式写法：`[() => a.Value() * 2, () => a.Value() * 1]`，滑块拖动时由 JSXGraph 自动重算，无需自己写事件监听或定时器。

注意：**没有 `dashedline` 元素类型**，虚线/虚线段一律用 `'line'` / `'segment'` 并在属性里写 `{ dash: 2 }`（如 `board.create('line', [[1, 5.5], [1, -3.6]], { dash: 2, strokeColor: PALETTE.muted })`；宿主也会把 `dashedline` 自动兼容为带 `dash: 2` 的 `'line'`）。

## 示例一：静态函数与几何关系

```runfoldViz-jsxgraph
// @bbox [-4, 4, 4, -4]
// @height 340
const O = board.create('point', [0, 0], { name: 'O', fixed: true, visible: false });
const A = board.create('point', [2, 1], { name: 'A', size: 4, strokeColor: PALETTE.primary, fillColor: PALETTE.primary });
const B = board.create('point', [-1.5, -2], { name: 'B', size: 4, strokeColor: PALETTE.series[2], fillColor: PALETTE.series[2] });
board.create('circle', [O, 2], { strokeColor: PALETTE.series[0], strokeWidth: 2, fillOpacity: 0 });
board.create('functiongraph', [x => 0.5 * x * x - 1], { strokeColor: PALETTE.series[1], strokeWidth: 2 });
board.create('segment', [A, B], { strokeColor: PALETTE.muted, strokeWidth: 1.5, dash: 2 });
board.create('midpoint', [A, B], { name: 'M', size: 3, strokeColor: PALETTE.series[3], fillColor: PALETTE.series[3] });
board.create('text', [-3.6, 3.2, '圆、抛物线与线段中点'], { fontSize: 14, strokeColor: PALETTE.text });
```

## 示例二：参数滑块联动向量缩放

```runfoldViz-jsxgraph
// @bbox [-5, 4, 5, -4]
// @height 360
const a = board.create('slider', [[-4, 3.2], [-1, 3.2], [0, 1, 3]], { name: '缩放系数 a', snapWidth: 0.1 });
const O = board.create('point', [0, 0], { name: 'O', fixed: true, visible: false });
board.create('arrow', [[0, 0], [2, 1]], { strokeColor: PALETTE.muted, strokeWidth: 2 });
const tip = board.create('point', [() => a.Value() * 2, () => a.Value() * 1], { name: 'a·v', size: 4, strokeColor: PALETTE.primary, fillColor: PALETTE.primary });
board.create('arrow', [[0, 0], tip], { strokeColor: PALETTE.primary, strokeWidth: 3 });
board.create('text', [-4, -2.8, () => '变换后长度 = ' + (a.Value() * Math.sqrt(5)).toFixed(2)], { fontSize: 14, strokeColor: PALETTE.text });
```

## 编写建议

- 优先用几何关系构造（中点、交点、垂线、函数表达式），减少手写死坐标；
- 坐标系范围按内容留出边距，避免图形或文字被裁切；
- 只设置前景色与线宽，背景保持透明；文字使用 `PALETTE.text`；
- 迭代、分形使用有限次 `for` 循环，禁止无界 `while`；
- 单段代码建议不超过 60 行，滑块演示突出 1–2 个关键参数即可。
