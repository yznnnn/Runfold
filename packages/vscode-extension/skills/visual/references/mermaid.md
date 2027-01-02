# Mermaid 图形参考

使用语言标签 `runfoldViz-mermaid`，围栏内直接写原生 Mermaid DSL。宿主以 `securityLevel: "strict"`、`startOnLoad: false` 渲染，并通过 `theme: "base"` 注入与会话主题一致的节点、连线、箭头与标签配色；不需要也不应写 `%%{init: ...}%%`、`%%{theme}%%`、自定义背景色或逐节点覆盖配色。

## 常用图类型与语法

### 流程图 `flowchart`

- 方向：`flowchart LR`（从左到右）、`flowchart TD`（从上到下）、`TB`、`RL`、`BT`；
- 节点：`A[矩形]`、`B{菱形判断}`、`C((圆形))`、`D[/平行四边形/]`；
- 连线：`A --> B`、`A --- B`、`A -.-> B`、`A ==> B`、`A -->|标签| B`；
- 子图：`subgraph 标题 ... end`。

```runfoldViz-mermaid
flowchart TD
  A[收到问题] --> B{是否需要图形}
  B -->|是| C[调用 visual 技能]
  B -->|否| D[直接文字回答]
  C --> E[输出 runfoldViz 代码块]
  E --> F[会话界面渲染]
```

### 时序图 `sequenceDiagram`

- 参与者：`participant U as 用户`、`actor S as 服务端`；
- 消息：`U->>S: 请求`、`S-->>U: 响应`、`U->S: 同步`、`S-->U: 虚线`；
- 控制块：`alt 条件 ... else ... end`、`loop 循环 ... end`、`Note over U,S: 说明`。

```runfoldViz-mermaid
sequenceDiagram
  participant U as 用户
  participant W as Webview
  participant S as 沙箱 iframe
  U->>W: 输入问题
  W->>S: postMessage 渲染代码
  S-->>W: 返回 SVG 快照
  W-->>U: 展示交互图形
```

### 状态图 `stateDiagram-v2`

```runfoldViz-mermaid
stateDiagram-v2
  [*] --> 绘制中
  绘制中 --> 渲染成功: 输出完成
  绘制中 --> 渲染失败: 语法或运行错误
  渲染失败 --> 绘制中: 点击重试
  渲染成功 --> [*]
```

### 类图 `classDiagram`

- 类：`class 名称 { +方法() }`；关系：`A <|-- B`、`A *-- B`、`A --> B`。

### ER 图 `erDiagram`

- 实体与基数：`USER ||--o{ ORDER : 创建`。

### 其他可用类型

`mindmap`、`gantt`、`pie`、`journey` 等原生 Mermaid 图均可使用，语法与官方 Mermaid 一致；复杂图形优先拆成聚焦的节点与分组，避免单图节点过多。

## 规则摘要

- 只用 `runfoldViz-mermaid` 标签，不要使用普通 `mermaid` 标签；
- 不写 `click` 外链跳转、不引入外部样式或图片；
- 节点文案保持简短，换行使用 `<br/>`；
- 图形应让用户一眼看清主流程，节点数量建议控制在 15 个以内。
