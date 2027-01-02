# Graphviz DOT 图形参考

使用语言标签 `runfoldViz-dot`，围栏内直接写原生 Graphviz DOT 文本。宿主用内置 WASM Graphviz 离线渲染为 SVG，并自动清理脚本、外链图片与事件属性。

## 主题与配色

- 不要在 DOT 中写固定背景（如 `bgcolor="white"`）或默认黑白文字/线条色；宿主会在图定义开头注入 `graph` / `node` / `edge` 的主题默认色，未显式设置的字体、边框、连线和文字自动跟随当前明暗主题。
- 需要强调色时，在带引号的属性值中写 `PALETTE` 占位符，宿主渲染前替换为当前主题实际色值：

```dot
node [color="PALETTE.primary", shape=box];
hub [style=filled, fillcolor="PALETTE.series[1]", fontcolor="PALETTE.text"];
```

可用占位符：统一色板的全部字段 `PALETTE.primary`、`PALETTE.text`、`PALETTE.muted`、`PALETTE.background`、`PALETTE.surface`、`PALETTE.line`、`PALETTE.nodeFill`、`PALETTE.nodeBorder`、`PALETTE.border`、`PALETTE.success`、`PALETTE.warning`、`PALETTE.danger` 以及 `PALETTE.series[0]`–`PALETTE.series[7]`。实心强调节点若使用亮色 `fillcolor`（如 `PALETTE.series[1]`），建议同时写 `fontcolor` 保证文字对比度。

## 常用语法

- 图声明：`digraph G { ... }`（有向）、`graph G { ... }`（无向）、`strict digraph`；方向 `rankdir=LR|RL|TB|BT`；
- 节点：`a [label="名称", shape=box|circle|ellipse|diamond|cylinder|note, style="rounded,filled"];`；
- 连线：`a -> b [label="调用", style=dashed|dotted|bold];`、`a -- b`（无向）；
- 子图与分簇：`subgraph cluster_api { label="API 层"; ... }`；
- 布局提示：`rank=same { ... }`、`{ rankdir=TB; }`、`splines=ortho|polyline|spline`；
- 默认属性：`node [...]`、`edge [...]`、`graph [...]` 写在图开头可统一风格。

## 示例一：模块依赖与分层

```runfoldViz-dot
digraph architecture {
  rankdir=LR;
  graph [fontname="Helvetica", splines=ortho];
  node [shape=box, style="rounded", color="PALETTE.primary", penwidth=1.4];
  edge [color="PALETTE.muted", fontcolor="PALETTE.muted"];

  subgraph cluster_core {
    label="核心运行时";
    color="PALETTE.series[0]";
    core [label="core"];
    runtime [label="runtime"];
  }

  protocol [label="protocol", style="rounded,filled", fillcolor="PALETTE.series[1]", fontcolor="PALETTE.text"];
  storage [label="storage", color="PALETTE.series[2]"];
  webview [label="webview", color="PALETTE.series[3]"];
  ext [label="vscode-extension", color="PALETTE.warning"];

  core -> runtime [label="会话循环"];
  core -> protocol;
  runtime -> protocol;
  runtime -> storage [label="持久化"];
  ext -> runtime;
  webview -> protocol;
}
```

## 示例二：调用关系与环路

```runfoldViz-dot
digraph calls {
  rankdir=TB;
  node [shape=box, style="rounded", color="PALETTE.primary"];
  edge [color="PALETTE.muted", fontcolor="PALETTE.muted"];

  ui [label="界面"];
  api [label="API 层"];
  svc [label="服务层"];
  db [label="数据库", shape=cylinder, color="PALETTE.series[2]"];

  ui -> api [label="请求"];
  api -> svc [label="调度"];
  svc -> db [label="读写"];
  svc -> api [label="回调", style=dashed];
}
```

## 规则摘要

- 不要使用 `image=` / 外部图片 URL、`URL=` / `href=` 跳转链接；
- 节点文案保持简短，必要时用 `\n` 换行；
- 节点数量建议不超过 25 个，平均出度过高时用子图分簇表达层次。
