# 会话内图形渲染封装设计

本文记录会话界面引入图形表现形式的讨论结论与设计方案：通过统一的图形渲染封装集成多种成熟渲染引擎（Mermaid、JSXGraph 等），模型按场景自主选择渲染类型并输出对应语法的代码，前端负责布局承载、交互、主题适配与安全隔离。

## 本质概括

一句话本质：**引导大模型写出符合我们渲染规范的代码，然后在 Webview 层按照规范进行对应的渲染。**

两者之间流转的就是最普通的 Markdown 文本，没有引入任何“新消息类型”，消息协议、持久化与历史恢复一概不动。所有复杂度只隔离在两个地方：

1. **模型侧的引导（Skill 层，改提示词不改模型）**
   - 载体是 Markdown 代码块：语言标签 `runfoldViz-<类型>` + 代码正文（原生 DSL 或原生 `board.create(...)`）；
   - “规范”很轻：原生语法之外只有两条薄约定——配色用宿主注入的 `PALETTE`（Mermaid 用宿主主题配置）、JSXGraph 可选头部注释 `@bbox` / `@height`；
   - 由内置 `visual` Skill（`SKILL.md` 选型路由表 + `references/` 各引擎详细参考）通过现有 `load_skill` 工具按需教给模型。
2. **Webview 按规范渲染（渲染封装层，改 `packages/webview` 展示层）**
   - 外壳 `VisualBlock` 按 `runfoldViz-xxx` 标签查注册表，把代码正文交给对应的渲染器适配器；
   - 除了“画出来”，外壳统一负责画前画后的配套工作：流式期间只显示绘制动画占位、准备执行环境（主 DOM 直渲或断网沙箱 iframe）并注入 `board`/`PALETTE`、卸载时清理资源、失败时降级为源码视图、导出 HTML 时替换为静态矢量快照。

由此直接得到一个好处：后续增加或删除一种渲染引擎时，只需改动这两个地方的局部文件（前端加一个适配器并注册 + Skill 补一行路由表和一份 reference 文档），不牵动协议与运行时全局。

## 一、目标与第一性原理

### 1.1 要解决的问题

在会话中增加图形表现形式，提升用户的认知效率（人脑对图形的接受能力优于纯文本墙）。核心诉求：

- **表现丰富**：支持静态与动态、2D 与 3D 的多种图形形态；
- **省 token、强规范**：避免让大模型手算像素坐标、手搓 SVG 路径（费 token、易错、易文字溢出或元素重叠）；
- **多用成熟框架，不重复造轮子**：布局排版、坐标计算、交互控制交给成熟引擎，宿主不重复实现布局算法；
- **可插拔扩展**：后续按新场景增加或删除渲染方案时改动局部、不影响全局，模型根据场景自行选择渲染方式。

### 1.2 典型使用场景

1. **数学与线性代数（数形结合）**：函数曲线、向量与矩阵变换、参数滑块实时联动、2D/3D 几何演示；
2. **代码结构与模块依赖**：包/模块间依赖关系图，多节点、多对多甚至成环时的清晰排布与上下游聚焦；
3. **历史人物 / 实体关系**：人物关系网络图，自动布局、按阵营/亲疏分层、点击探索关系链。

### 1.3 核心设计原则

> **模型负责输出“领域语义与参数（代码）”，成熟框架负责“坐标与渲染”，宿主负责“容器、交互、主题与安全”。**

- **模型接口即 Markdown 代码块**：语言标签 = 渲染类型，代码正文 = 该引擎约定语法的代码。
  - 不发明外层 JSON/XML 信封，模型输出省 token，底层仍是普通 Markdown 字符串；
  - 历史消息持久化、会话恢复、跨边界消息传输完全复用现有链路，`protocol` 与 `agent-runtime` 零改动，不破坏现有消息协议与产物格式；
  - 渲染代码全部收拢在前端 Webview 展示层，符合 `protocol` 仅承载纯数据契约、核心运行时与宿主解耦的约束。
- **图形路由载体**：特定语言标签的 fenced code block。只有带专用前缀的标签才进入图形渲染分流；普通代码块维持原有 `CodeBlock` 行为（语法高亮、行号栏、超 20 行折叠、复制）。

## 二、为什么不裸写 SVG、也不给 JSXGraph 套 JSON 步骤数组

### 2.1 裸写 SVG 的短板

- SVG 使用像素绝对坐标，大模型空间几何计算不可靠，易出现重叠、越界；
- 修改图时需要重读重写上万个坐标属性，token 消耗大（有实测对比显示模型读写 D2/Mermaid 等 DSL 比直接读写完整 SVG 节省约 90% token）；
- 模型“盲画”缺乏视觉反馈闭环，难以自查遮挡和排版问题。

### 2.2 JSXGraph 为什么选原生 `board.create(...)` JS 而非自造 JSON 参数数组

最终画面像素由同一个 JSXGraph 引擎绘制，但原生 JS 在表达能力与模型正确率上明显更优：

1. **对象引用自然**：原生 JS 用变量引用（`const A = board.create(...)`）直接传递几何对象；JSON 步骤数组必须自造字符串 ID 引用规则，而外部 Generative UI 可靠性基准（json-render）证明“跨元素字符串 ID 引用悬空/断裂”正是模型出错的首要原因（959 个结构错误中 929 个为引用问题）；
2. **循环与迭代能力**：分形、迭代算法（牛顿迭代等）、批量辅助线用 `for` 循环几行写完；JSON 数组无法表达循环，只能逐个展开坐标，反而更费 token；
3. **交互与轨迹回调**：拖动回调（`on('drag')`）、轨迹追踪（`trace`/`locus`）、函数式动态坐标（`() => slider.Value()`）都是 JSXGraph 原生 JS 的成熟惯用写法；
4. **预训练熟悉度**：公开教程与官方示例全是 `board.create(...)` 原生 JS，模型闭卷成功率高；自造 JSON 格式在训练语料中零样本，完全依赖提示词现场教学。

原生 JS 的代价是必须在隔离沙箱中执行（见第六节），但沙箱底座是通用资产，后续其它 JS 系引擎（如 Three.js）可共用。

## 三、渲染类型标签：`runfoldViz-xxx` 前缀

### 3.1 为什么必须加前缀

不加前缀的语言标签会与“代码块用于展示源码”的意图冲突。例如：

- 用户让模型写 SVG 图标源码，模型输出 ```` ```svg ````，本意是拿到可复制的源码去建文件；
- 用户贴一段报错或待修改的 ```` ```dot ````、` ```mermaid ```` 源码请模型排查。

如果图形渲染直接占用这些通用标签，会把正常的代码展示“劫持”成图。加专用前缀后语义明确区分：` ```svg ` 是源码，` ```runfoldViz-jsxgraph ` 是图形绘制指令。

### 3.2 标签规范

- 统一前缀：**`runfoldViz-`**，后接引擎标识，例如：
  - `runfoldViz-mermaid`
  - `runfoldViz-jsxgraph`
  - （候选）`runfoldViz-dot`
- **大小写处理**：
  - Markdown 转换链（`mdast-util-to-hast`）原样保留语言标签大小写，AST 节点 `className` 为 `language-runfoldViz-jsxgraph`；
  - 前端注册表 `Map` 的 key 与查找统一做 `.toLowerCase()` 归一，兼容模型偶尔把标签写成全小写（`runfoldviz-jsxgraph`）的情况；支持少量显式别名映射，但 Skill 中只教规范的 `runfoldViz-xxx` 写法。
- **兜底**：`runfoldViz-*` 标签在注册表中查不到对应渲染器时，不报错、不白屏，回落为普通 `CodeBlock` 展示源码。

## 四、跨类型的模型输出通用约定

1. **语言标签干净**：写在反引号后第一行，不带额外参数（如 `theme=dark`），围栏内首行即可开始写代码或头部元信息注释。
2. **主题与配色不硬编码**：
   - 模型不写深色/浅色主题初始化指令、不写固定白色背景；
   - JS 沙箱引擎统一向模型脚本注入语义色板变量 **`PALETTE`**：
     - `PALETTE.primary`（主强调色）
     - `PALETTE.text`（主文字色）、`PALETTE.muted`（辅助色）
     - `PALETTE.success` / `PALETTE.warning` / `PALETTE.danger`
     - `PALETTE.series`（一组 4–5 个区分度良好的序列色数组，供多条曲线/向量取色）
   - `PALETTE` 具体色值由宿主根据当前 VS Code 明暗主题计算后下发给沙箱，保证换肤后自动重绘且风格统一。
   - Mermaid 不使用 `%%{init: ...}%%` 覆盖主题，由宿主统一 `mermaid.initialize({ theme })`。
3. **只写图形本体，不写初始化样板**：画板/容器由宿主预先初始化并作为固定变量（如 `board`）传给脚本，模型不写 `JXG.JSXGraph.initBoard(...)` 等样板代码。
4. **安全与复杂度红线**（Skill 明确告知，沙箱 CSP 与 wrapper 强制兜底）：
   - 禁止 `import` / `require` / `fetch` / `XMLHttpRequest` / 外链脚本与图片 URL；
   - 禁止访问 `parent` / `top` / 外部窗口；
   - 禁止无界 `while` 死循环（迭代一律用有限次数 `for`）；
   - 单个图形代码建议控制在 60 行以内，聚焦表达核心关系。

## 五、各类型具体输出语法

### 5.1 `runfoldViz-mermaid`（纯文本 DSL，主 DOM 直渲）

模型直接输出原生 Mermaid DSL。适用于标准流程图、时序图、状态机、思维导图、ER 图等。

````markdown
```runfoldViz-mermaid
flowchart LR
  A[用户输入] --> B{类型判断}
  B --> C[渲染器 A]
  B --> D[渲染器 B]
```
````

宿主侧配置 `securityLevel: 'strict'`、`startOnLoad: false`，渲染产出带内联 `<style>` 的 SVG；`mermaid.render` 的 DOM id 使用自增唯一标识（如 `runfold-mermaid-12`，不含冒号），渲染失败时清理可能残留在 `document.body` 的临时节点。引擎库单独打成压缩的单文件 ESM（`splitting: false` 内联各图类型的动态 import），按需动态 `import()` 懒加载。

### 5.2 `runfoldViz-jsxgraph`（原生 JS，共享沙箱内执行）

模型输出原生 JSXGraph JS 调用代码。沙箱包装器向脚本提供三个固定局部变量：

| 变量 | 说明 |
|---|---|
| `board` | 宿主已初始化好的二维坐标系画板实例，模型直接调用 `board.create(...)` 等元素创建方法 |
| `JXG` | JSXGraph 命名空间对象（备用，一般不需要直接使用） |
| `PALETTE` | 当前主题色板对象（见第四节） |

**可选头部注释指令**（写在代码最前面，不写则用默认值，宿主用正则解析）：

- `// @bbox [左, 上, 右, 下]`：数学坐标系可视范围，默认 `[-5, 5, 5, -5]`（对应 JSXGraph 原生 `boundingbox` 顺序 `[left, top, right, bottom]`）；
- `// @height 360`：画布像素高度，默认 `360`px。宽度始终由容器宽度自适应，模型不指定像素宽度。

**完整示例**（向量线性缩放数形结合，带可拖动滑块）：

````markdown
```runfoldViz-jsxgraph
// @bbox [-5, 4, 5, -4]
const a = board.create('slider', [[-4, 3.2], [-1, 3.2], [0, 1, 3]], { name: 'a', snapWidth: 0.1 });
board.create('arrow', [[0, 0], [2, 1]], { strokeColor: PALETTE.muted, strokeWidth: 2 });
board.create('arrow', [[0, 0], [() => a.Value() * 2, () => a.Value() * 1]], { strokeColor: PALETTE.primary, strokeWidth: 3 });
board.create('text', [-1, -2.5, () => '变换后长度 = ' + (a.Value() * Math.sqrt(5)).toFixed(2)], { fontSize: 14, strokeColor: PALETTE.text });
```
````

说明：

- 这里的坐标是**数学平面坐标**（如 `(2, 1)` 就是向量终点），属于数学语义本身，不是像素几何心算；
- `() => ...` 函数式动态坐标是 JSXGraph 原生惯用写法，滑块拖动联动完全由 JSXGraph 引擎内部驱动，无需模型编写定时器或事件循环；
- 宿主 wrapper 对 `@bbox` 做顺序容错：若解析出的 `top < bottom`，自动交换上下边界，防止模型写反导致图形落到视野之外。

### 5.3 已扩展的渲染类型

新增类型只需新增一个 `VisualRenderer` 适配器、注册一行、补一份 `references/` 文档，模型侧依然是 ```` ```runfoldViz-xxx ```` + 对应代码。除首批 Mermaid / JSXGraph 外，现已实现：

- **`runfoldViz-dot`（代码模块依赖图）**：模型写原生 Graphviz DOT 文本，适配器通过 `@hpcc-js/wasm-graphviz`（WASM 内嵌单文件，纯浏览器离线运行）渲染 SVG，并对 SVG 做脚本、外链与事件属性清理；支持 `PALETTE.*` 属性占位符替换与主题默认样式注入。外层支持复制 SVG、下载 SVG/PNG 与全屏查看。
- **`runfoldViz-smiles`（分子结构）**：模型只输出一个 SMILES 字符串（`//` 注释可选），适配器通过 SmilesDrawer 离线解析并绘制 SVG；碳/文字/氢随主题配色，杂原子使用标准元素色；支持复制、下载与静态全屏，一个代码块对应一个分子。
- **`runfoldViz-cytoscape`（关系网络图）**：复用共享 JS 沙箱底座预置 Cytoscape.js，注入已初始化的 `cy`、默认主题样式与自动 `breadthfirst` 布局；模型通过 `cy.add`、`cy.layout`、`cy.on('tap', ...)` 实现力导向/同心圆布局与点击高亮邻居；快照为静态 PNG（`<img>`）参与全屏与导出。
- **`runfoldViz-echarts`（数据图表）**：沙箱内预置 ECharts（SVG 渲染器）与主题色板注入，模型调用 `chart.setOption(...)` 输出柱状/折线/饼图/散点图；SVG 快照用于复制、下载与导出，全屏弹窗支持交互重挂。
- **`runfoldViz-three`（3D 场景）**：共享沙箱内预置 Three.js 场景、相机、`OrbitControls` 与基础灯光，模型直接向 `scene` 添加几何体或箭头；宿主负责持续渲染、`renderer.dispose()` 与 WebGL 上下文释放，快照为 PNG。

## 六、JSXGraph 原生 JS 的沙箱执行方案（共享 JS 沙箱底座）

### 6.1 为什么不能在主页面执行

主会话 DOM 中严禁对模型 JS 使用 `eval` 或 `new Function` 模拟沙箱——原型链逃逸（如 `[].filter.constructor(...)`）可绕过参数遮蔽，读取/篡改会话页面 DOM、伪造审批按钮。原生 JS 必须放入隔离 iframe 执行。

### 6.2 iframe 形态与 CSP（两道防线缺一不可）

1. **加载方式**：为每个 JS 引擎构建独立的沙箱模板模块（`frame.mjs`、`cytoscape-frame.mjs`、`echarts-frame.mjs`、`three-frame.mjs`），导出内嵌预装引擎与共享通信 wrapper 的 HTML 模板。父层通过动态 `import()` 加载模板（子资源请求可被 webview Service Worker 正常代理），再用 `iframe.srcdoc` 注入模板。
   - **不能把 `webview.asWebviewUri` 直接作为 iframe `src`**：在 code-server 浏览器端，webview Service Worker 不拦截 iframe 到 `vscode-resource.vscode-cdn.net` 的跨源导航请求，浏览器直接连接该虚拟域名会返回 `ERR_CONNECTION_CLOSED`，表现为 iframe 错误页。
   - `srcdoc` 会继承父页面 CSP：父层从自身 `<meta http-equiv="Content-Security-Policy">` 读取 nonce，替换模板中 `__RUNFOLD_NONCE__` 占位，使沙箱内脚本与模型脚本都复用同一合法 nonce。
2. **sandbox 属性**：`sandbox="allow-scripts"`，**绝不加 `allow-same-origin`**，使子文档处于不透明源（无法访问父 DOM、`localStorage`、Cookie，也无法导航顶层窗口）。
3. **外层会话 Webview CSP**（`vscode-extension` 的 `renderWebviewHtml` / `webview-view-host.ts`）：
   - 通过 `options.csp` 为 `script-src` 追加 `webview.cspSource`，允许动态 `import()` 加载 `dist/visual/` 下的 Mermaid 模块与沙箱模板；
   - 保留 `"frame-src": [webview.cspSource]`，兼容 srcdoc iframe 的框架策略；
   - 外层基础策略仍保持 `default-src 'none'` 与基于 nonce 的脚本白名单。
4. **沙箱文档自身的 CSP（`<meta>`）**：
   ```html
   <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-__RUNFOLD_NONCE__'; style-src 'unsafe-inline'; img-src data:; connect-src 'none';"> 
   ```
   - 关键点：`sandbox` 属性只能阻止 iframe 触碰父页面，**拦不住 `fetch()` 或 `new Image().src=...` 把上下文数据外发到网络**。必须在沙箱文档内叠加 `default-src 'none'` / `connect-src 'none'` 断网策略，防止会话中的代码或敏感信息被外泄，同时与本地/内网盒子的离线部署场景一致。
   - 模型代码不使用 `eval` / `new Function`：wrapper 创建带 CSP nonce 的 `<script>` 元素注入执行，并配合 `try/catch` 与 `window` 的 `error` 事件捕获运行时与语法错误，因此沙箱策略无需放行 `'unsafe-eval'`。

### 6.3 通信桥接与生命周期协议

父子页面均在不透明源/跨源边界上，通过 `postMessage` 交换消息：

- **握手时序**：iframe 加载完成后主动发送 `ready` 通知；父层收到 `ready` 前不向 iframe 发送代码或主题数据。
- **发送方校验**：不透明源的 `event.origin` 恒为字符串 `"null"`，**严禁把 `"null"` 当作白名单校验**。父层必须校验 `event.source === iframe.contentWindow`，并校验消息 payload 结构与字段类型。
- **消息类型（最小集合）**：
  - 父 → 子：`render`（携带当前完整 `code`、主题色板 `palette`、画板宽高或容器宽度信息、可选 `bbox`/`height` 解析参数）；
  - 子 → 父：`ready`（就绪）、`result`（渲染成功：回传当前画布的**静态快照**与自适应高度 `height`；SVG 直出的引擎回传 SVG，Canvas/WebGL 引擎回传 `<img src="data:image/png;base64,...">`）、`error`（渲染异常：回传 `error.message`）。
- **重跑与画布清理**：沙箱每次收到新的 `render` 时，先清理上一次渲染的所有定时器与动画帧（见下）、调用当前引擎 `dispose()` 释放实例（JSXGraph `freeBoard`、Cytoscape `cy.destroy()`、ECharts `chart.dispose()`、Three.js `renderer.dispose()` 等），再执行新代码；`try/catch` 与 `window` 错误事件捕获语法/运行时异常并回传 `error`。外层保留上一次成功画面（如主题切换重绘失败），首次渲染失败则直接降级源码视图。
- **定时器与动画帧回收**：沙箱 wrapper 在脚本执行作用域内注入包装过的 `setInterval` / `setTimeout` / `requestAnimationFrame`（或执行前后快照比对），记录脚本创建的定时器 ID；重跑脚本、隐藏卸载和收到清理指令时统一 `clearInterval` / `clearTimeout` / `cancelAnimationFrame`，防止后台残留空转。

### 6.4 尺寸自适应与全屏放大

- **高度自适应**：沙箱内用 `ResizeObserver` 监听画板容器尺寸（或用模型声明的 `@height`），将高度通过 `result`/尺寸消息发给父层，父层设置 iframe `height` 并做上下限 clamp（如 `120px`–`720px`）。沙箱内样式禁止 `height: 100vh` 以免触发“父调 iframe 高度 → 子按视口高度增长”的无限反馈循环；`ResizeObserver` 回调每动画帧最多合并一次。
- **尺寸原生 API 暂不用**：Chrome 154 新推出的 `window.requestResize()` 在 VS Code 内嵌 Electron 的 Chromium 版本中尚未普及，当前仍用 `ResizeObserver` + `postMessage`。
- **全屏放大弹窗**：SVG 本身可缩放，全屏弹窗内按弹窗宽度直接展示放大 SVG 或对 JSXGraph 执行 `board.resizeContainer(w, h)` + `board.fullUpdate()`（若在弹窗内新挂独立沙箱实例重跑代码，则天然按新宽度重排，避免直接拉伸导致圆变椭圆）。

### 6.5 导出 HTML 兼容

现有导出流程是前端 `buildExportBody` 同步克隆会话 DOM，扩展宿主再拼入 `webview.css` / `katex.min.css` 落盘。`vscode-webview://` 的 iframe `src` 在离线 HTML 中无法加载。

- 沙箱每次渲染成功时通过 `result` 消息把**静态 SVG 快照**主动推给父层卡片组件缓存（保存在 React ref/state 或卡片 DOM 的隐藏缓存节点中）；
- `buildExportBody` 处理图形卡片时：移除工具栏切换按钮/复制按钮等交互控件，用缓存的静态 SVG（或已直渲的 Mermaid SVG）替换 `<iframe>`；
- 导出后的 HTML **无需任何 JS** 即可离线显示清晰矢量图（交互控件如滑块在静态导出中退化为当前状态快照，属于预期取舍）。

### 6.6 已知残余风险

若模型写出 `while (true) {}` 同步死循环，而浏览器将该沙箱 iframe 与主页面调度在同一渲染进程内，可能卡住整个会话 Webview 标签页，外层 `try/catch` 无法中断。MVP 通过 Skill 明确禁止无界循环、限制迭代规模来规避，不引入复杂的 Web Worker 绘图指令代理方案。

## 七、流式输出与渲染触发规则（简化定稿）

核心简化：**输出没完成就不渲染，统一显示简单的绘制动画占位**。砍掉防抖计时、半截语法重试、流式 last-good 帧保留和乱序竞态比对等复杂逻辑。

### 7.1 三个状态

判定信号使用所在 Step 的流式标志 `isActiveStep`（由 `AssistantStepView` 透传至 `MarkdownView` → `VisualBlock`）：

1. **绘制中占位态（`isActiveStep === true`）**：
   - 显示统一卡片头（类型标签）+ 简单 CSS 绘制动画与“图形绘制中…”文案；
   - **不调用 adapter 的 `mount`，也不触发引擎库的动态 `import()`**，流式期间零图形计算开销；
   - 占位主体固定约 `180px`–`200px` 高度，动画用纯 CSS（如 SVG `stroke-dashoffset` 线条自绘），遵循 `@media (prefers-reduced-motion: reduce)` 降级为静态。
2. **渲染成功态（`isActiveStep === false` 且渲染成功）**：
   - 首次 `mount` 渲染完整图形，展示 `图形 | 代码` 切换、复制源码、放大查看等交互；
   - 历史会话加载或从折叠态切为可见后同样直接进入此流程。
3. **失败降级态（`isActiveStep === false` 且渲染失败）**：
   - 显示简洁错误条（含错误摘要 + “重试”小按钮）并展示/切换至源码视图，方便定位代码问题。

补充规则：

- **可见且宽度非零才首次挂载**：现有会话的“执行过程”和已完成步骤默认收在 `<details>` 折叠块中，折叠时内部容器 `clientWidth === 0`。`VisualBlock` 首次挂载图形前须通过 `IntersectionObserver` / `ResizeObserver` 确认容器可见且 `clientWidth > 0` 后再触发 `mount`；不可见时保持待命，等用户展开折叠块（或滚入视野）时再按真实宽度初始化，避免 JSXGraph 按零宽度初始化导致画布错乱。
- **视图切换不销毁状态**：`图形 | 代码` 切换时，对图形容器使用 CSS `display: none` 隐藏而不是卸载 React/DOM 树，用户拖好的滑块位置、几何点位置在切回图表后保持不变。
- **主题变化**：仅对已经挂载完成的图形触发重绘（沙箱型重发 `render` 携带新色板）；流式占位阶段不响应主题重绘。

## 八、前端封装接口与模块结构

### 8.1 渲染器窄接口

所有适配器面向统一接口，流式细节已在 `VisualBlock` 层屏蔽，适配器只接收完整 `code`：

```ts
export interface RenderContext {
  theme: "dark" | "light";
  signal: AbortSignal; // 组件卸载或重新渲染时取消过期异步
  palette: Record<string, string | string[]>; // 主题色板，供 JS 沙箱或引擎配色使用
}

export interface MountResult {
  /** 释放引擎实例、WebGL 上下文、定时器与沙箱 iframe */
  cleanup: () => void;
  /** 返回当前静态快照（供导出 HTML 使用；SVG 直出或沙箱回传 SVG 时填充） */
  getSnapshotHtml?: () => string | null;
}

export interface VisualRenderer {
  /** 完整语言标签（小写归一后），如 "runfoldviz-jsxgraph" */
  readonly language: string;
  /** 卡片头部展示名，如 "JSXGraph"、"Mermaid" */
  readonly label: string;
  /** 全屏弹窗是否以更大尺寸重新挂载交互实例（JS 沙箱类型为 true） */
  readonly supportsInteractiveZoom?: boolean;
  /** 代码视图语法高亮语言（传给 highlight.js） */
  readonly codeLanguage?: string;
  mount(container: HTMLElement, code: string, ctx: RenderContext): Promise<MountResult>;
}
```

资源清理契约：

- 每个适配器 `mount` 内部对引擎库做 Promise 单例缓存的懒加载 `import()`，保证同一引擎只加载一次；
- 卸载/重跑时执行 `cleanup()`：JSXGraph 调 `JXG.JSXGraph.freeBoard(board)`、Three.js 调 `renderer.dispose()`（避免触及浏览器 WebGL 上下文 8–16 个并存上限）、Cytoscape 调 `cy.destroy()`、沙箱型移除对应 iframe 节点并注销 `message` 监听；
- 通过 `AbortSignal` 处理异步库加载与渲染回调，已取消的过期结果不得写入新容器。

### 8.2 目录规划（Webview 前端）

```text
packages/webview/src/visual/
├── types.ts               # VisualRenderer、RenderContext 窄接口类型（纯类型）
├── registry.ts            # 注册表 Map（key 统一小写）与 getRenderer 查找（纯 TS，可 Node 测）
├── header-meta.ts         # @bbox / @height 注释解析与边界纠偏（纯 TS，可 Node 测）
├── theme.ts               # VS Code 明暗主题监听与 PALETTE 读取
├── snapshot-actions.ts    # SVG 提取、复制与 SVG/PNG 下载
├── VisualBlock.tsx        # 统一外壳：占位/成功/失败三态、可见性检查、图形|代码切换、复制/下载、全屏、主题与快照缓存
├── VisualZoomModal.tsx    # 全屏查看弹窗（沙箱类型交互重挂，静态类型展示快照）
└── renderers/
    ├── index.ts           # 统一注册入口
    ├── sandbox-client.ts  # 共享 JS 沙箱运行时（握手、nonce 注入执行、定时器回收、快照同步）
    ├── sandbox-adapter.ts # 父层通用沙箱适配器（模板加载、srcdoc、iframe 生命周期）
    ├── sandbox-frame.ts   # 沙箱 HTML 模板生成
    ├── engines/           # JSXGraph / Cytoscape / ECharts / Three.js 引擎适配
    ├── mermaid.ts         # runfoldViz-mermaid 直渲适配器
    ├── dot.ts             # runfoldViz-dot Graphviz WASM 直渲适配器
    ├── smiles.ts          # runfoldViz-smiles SmilesDrawer 直渲适配器
    ├── jsxgraph.ts / cytoscape.ts / echarts.ts / three.ts # 沙箱适配器配置
    └── dot-entry.ts / smiles-entry.ts / sandbox-main.ts / cytoscape-main.ts / echarts-main.ts / three-main.ts # 构建入口
```

接入点：`packages/webview/src/markdown/CodeBlock.tsx` 识别 `language-runfoldviz-*`（或完整标签在注册表命中）时渲染 `<VisualBlock>`，否则保持原有代码块逻辑；`AssistantStepView.tsx` → `MarkdownView.tsx` → `CodeBlock` 透传当前步骤的流式布尔值（用小型 React Context 传递可避免 `MarkdownView` 的 `COMPONENTS` 对象引用变化破坏 memo）。

构建侧（`scripts/build.mjs`）：


- 参考现有 `officeVendorBuilds` 的 esbuild ESM 构建方式：Mermaid、Graphviz 与 SmilesDrawer 分别打压缩单文件 ESM 到 `dist/visual/mermaid.mjs` / `dot.mjs` / `smiles.mjs` 并按需动态加载（需相应放行 `script-src` 的 `webview.cspSource`，DOT 另需 `'wasm-unsafe-eval'` 以编译 WASM）；JSXGraph / Cytoscape / ECharts / Three.js 的沙箱 wrapper 与模板分别导出为 `frame.mjs` / `cytoscape-frame.mjs` / `echarts-frame.mjs` / `three-frame.mjs`，由父层动态 import 后写入 iframe `srcdoc`；
- 会话 `webview.js` 主包保持轻量，不静态打入图引擎；
- 检查 VSIX 打包包含 `dist/visual/` 下的新产物。

## 九、模型侧 Skill 设计与一致性守卫

### 9.1 利用现有 `load_skill` 渐进式披露（零运行时改动）

Runfold 现有 Skill 机制已将技能摘要注入系统提示词，模型匹配场景后通过 `load_skill(name, file?)` 按需加载 `SKILL.md` 正文与附带文件。相比把组件目录常驻系统提示词（如 A2UI 约 1.26 万 token），按需加载在不需要画图的对话中几乎零上下文开销。

### 9.2 目录与内容分工

遵循内置技能目录约定（与 `packages/vscode-extension/skills/windows-shell/` 一致）：

```text
packages/vscode-extension/skills/visual/
├── SKILL.md
└── references/
    ├── mermaid.md
    ├── dot.md
    ├── smiles.md
    ├── cytoscape.md
    ├── echarts.md
    ├── jsxgraph.md
    └── three.md
```

- **`SKILL.md`**：
  - `name` / `description`（明确触发场景：流程图/依赖图/分子结构/关系网络/数据图表/函数几何/3D 场景等）以及 `promptHook`：以“一图胜千言”为总原则，关系密集型内容优先用图形承载，简单结论/论证不强行配图，文字只补充结论且不复述图中已有信息；
  - **精简路由表**：七种类型与场景一一对应，说明各引擎注入变量与“只写图形本体、不写初始化样板”的约定；
  - **通用规则**：`runfoldViz-` 前缀、主题色交给 `PALETTE`（DOT 使用占位符替换）、禁外链与死循环、篇幅上限、`@bbox`（仅 JSXGraph）/`@height`（JS 沙箱引擎）头部指令格式；
  - **最小正例**：每种类型放 1 个简短正确示例；并说明“需要更复杂类型用法时，调用 `load_skill` 并传 `file: "references/<type>.md"` 读取详细参考”。
- **`references/<type>.md`**：
  - 各类型的注入变量、头部指令、常用元素/API 参数速查与主题配色规则；
  - 2 个在沙箱/渲染预览中**实测运行通过**的完整示例（静态基础例 + 交互或进阶例）；
  - 鼓励模型用语义与几何关系构造，减少手工写死坐标与颜色。

### 9.3 单一事实来源与纯 Node 守卫测试

- **代码注册表是渲染能力的唯一事实来源**，Skill 是对模型的教学投影；
- 新增纯 Node 测试读取 `packages/vscode-extension/skills/visual/` 下的文档，提取其中声明/示例使用的 `runfoldViz-*` 标签（统一小写后）与前端可注册的渲染器清单比对，断言 Skill 中列出的标签全部在代码侧有注册实现（删改引擎时测试立即报错提醒同步 Skill）；
- 为 `header-meta.ts`（`@bbox` 解析、`top < bottom` 纠偏、`@height` 默认值与越界 clamp）、`registry.ts` 大小写归一查找与未知类型回落、导出快照替换等纯逻辑编写纯 Node 单元测试（不依赖 `vscode` 模块）。

## 十、外部调研依据摘要

1. **Generative UI 流派与格式对比**（Thesys《The State of Generative UI in 2026》及其可靠性基准）：
   - 传输层（AG-UI / MCP Apps）与生成格式（静态组件选择 / 声明式 JSON 或 DSL / 开放式 HTML）相互独立；业界主流落地推荐“受控默认路径 + 沙箱逃逸舱组件”的混合模式；
   - 可靠性实测（1104 次/格式）：结构合法率受 ID 交叉引用影响显著；逐行/纯文本格式错误隔离粒度小，JSON 树容易整批失败白屏；示例质量对模型正确率影响极大（一句约束或一个示例差异可达两位数百分点）。
2. **Google Research《Generative UI: LLMs are Effective UI Generators》**：生成的定制交互 UI 在盲测中相对标准 Markdown 偏好率达 82.8%，但高度依赖模型代际能力与完整设计哲学提示词及轻量后处理兜底。
3. **MCP Apps（SEP-1865，2026-01 稳定）**：确立了 HTML 类内容在宿主会话内渲染的安全基线——强制沙箱 iframe、`postMessage` 唯一通道（JSON-RPC / 消息协议）、宿主强制下发 CSP 且默认禁止一切未声明的外部连接（`connectDomains`/`resourceDomains`/`frameDomains` 默认空）、子文档初始化完成（`initialized`）握手前宿主不发数据、外部链接等能力走宿主代理。本设计借鉴其 CSP 默认断网与握手原则，但不引入 `ui://` 资源和完整 MCP 传输层，以贴合 Runfold 自有前端的轻量定位。
4. **iframe 隔离安全工程实践**（Master.dev）：`sandbox="allow-scripts"`（不带 `allow-same-origin`）保证不透明源；`srcdoc` 继承父 CSP；`sandbox` 不防网络外发必须配 `default-src 'none'` CSP；`event.origin` 为 `"null"` 须用 `event.source` 身份校验；高度上报须做类型检查与数值 clamp。
5. **DSL vs SVG token 成本与布局路线**：模型读写声明式 DSL 比直接改 SVG 省约 90% token；布局路线除自动分层（Mermaid/Dagre、D2/TALA）外，还有相对定位路线（如 Reladraw 用 `right of` / `below` 表达相对方位并提供重叠/穿线警告），可作为后续观察对象，暂不引入语法尚未稳定的早期库。
6. **尺寸 API**：Chrome 154 新增 `frame-sizing` 与 `window.requestResize()`，当前 VS Code Electron 内核未普及，暂不依赖。
7. **渲染器选型事实**：JSXGraph 处于活跃维护状态（2026-12 仍发新版），采用 MIT/LGPL 双许可（项目可按 MIT 使用）；`@hpcc-js/wasm-graphviz` 支持纯浏览器 WASM 运行 Graphviz 布局。

### 参考链接

- https://www.openui.com/blog/state-of-generative-ui-report
- https://www.openui.com/blog/generative-ui-benchmark
- https://generativeui.github.io/ （论文全文 https://arxiv.org/html/2604.09577）
- https://raw.githubusercontent.com/modelcontextprotocol/ext-apps/main/specification/draft/apps.mdx
- https://sunpeak.ai/docs/mcp-apps/security
- https://blog.master.dev/building-an-isolated-preview-for-ai-generated-html/
- https://www.sinclairstudios.net/drawing-diagrams-with-llms
- https://www.npmjs.com/package/reladraw
- https://www.npmjs.com/package/jsxgraph
- https://hpcc-systems.github.io/hpcc-js-wasm/docs/getting-started.html
- https://developer.mozilla.org/en-US/docs/Web/API/Window/requestResize

## 十一、决策状态汇总

### 已确认

- 自建统一图形渲染封装：集成管理成熟引擎，模型接口 = 渲染类型 + 该类型原生语法的代码，模型按场景自主选择；后续增减引擎只改适配器与注册；
- 不使用外层 JSON/XML 信封，复用 Markdown 代码块作为载体，`protocol` 与 `agent-runtime` 零改动；
- JSXGraph 使用原生 `board.create(...)` JS（放弃 JSON 参数步骤数组折中），在断网不透明源 iframe 沙箱中执行，搭共享 JS 沙箱底座供后续 JS 引擎复用；
- 语言标签统一加前缀 **`runfoldViz-`**（如 `runfoldViz-mermaid`、`runfoldViz-jsxgraph`），注册表小写归一查找；
- 流式输出期间不渲染，统一展示简单的“图形绘制中…”动画占位，输出完成后再一次性渲染；
- 主题配色由宿主通过 `PALETTE` 与 Mermaid 配置统一下发，模型不硬编码主题；JSXGraph 用薄头部注释 `@bbox` / `@height` 声明画板范围与高度；
- 挂载前检查容器可见且宽度非零（防折叠 `<details>` 中零宽初始化），`图形 | 代码` 切换隐藏而非卸载以保留交互状态；导出 HTML 使用缓存的静态快照（SVG 或 PNG 图片）替换 iframe；
- **渲染器范围**：已实现 `runfoldViz-mermaid`、`runfoldViz-dot`、`runfoldViz-smiles`、`runfoldViz-jsxgraph`、`runfoldViz-cytoscape`、`runfoldViz-echarts`、`runfoldViz-three` 七种类型，覆盖直渲与共享 JS 沙箱两条链路；
- **体验完善**：JSXGraph 对模型自建 axis 自动关闭宿主默认坐标轴避免双坐标轴；全屏弹窗对 JS 沙箱类型以更大尺寸重挂交互实例；卡片支持复制代码、复制 SVG、下载 SVG/PNG 与源码语法高亮；
- **后续扩展**：新增渲染器沿用适配器 + Skill 路由 + 守卫测试扩展方式。

### 待最终拍板

- 无。
