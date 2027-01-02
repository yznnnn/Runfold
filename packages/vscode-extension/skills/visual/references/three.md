# Three.js 三维场景参考

使用语言标签 `runfoldViz-three`，围栏内写原生 Three.js 代码。宿主在断网沙箱中预置了场景、相机、渲染器、轨道控制器与基础灯光，并持续渲染，模型只需构造对象并加入场景。

## 注入变量

| 变量 | 说明 |
| --- | --- |
| `THREE` | Three.js 命名空间（含 `OrbitControls`） |
| `scene` | 已创建好的 `THREE.Scene`，直接 `scene.add(...)` |
| `camera` | 透视相机，默认位于 `(5, 4, 7)`，看向原点 |
| `renderer` | 已初始化并挂载的 `WebGLRenderer`（透明背景，保留绘图缓冲） |
| `controls` | 已绑定画布的 `OrbitControls`，支持拖拽旋转；会话内嵌画布普通滚轮用于滚动会话，按住 Ctrl/⌘ + 滚轮（或触控板捏合）缩放三维（放大弹窗内可直接滚轮缩放） |
| `PALETTE` | 当前统一色板：`primary`、`text`、`muted`、`background`、`surface`、`line`、`nodeFill`、`nodeBorder`、`border`、`success`、`warning`、`danger`、`series`（8 色数组） |

不要新建 `WebGLRenderer`、`Scene` 或 `OrbitControls`；宿主已添加环境光、半球光与方向光，可以自行追加灯光调整氛围。高度用头部注释 `// @height 400` 指定，默认 `360`。

## 常用元素速查

| 元素 | 写法示例 |
| --- | --- |
| 立方体 | `new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: PALETTE.primary, roughness: 0.35 }))` |
| 球体 | `new THREE.Mesh(new THREE.SphereGeometry(0.7, 24, 16), new THREE.MeshStandardMaterial({ color: PALETTE.warning }))` |
| 圆柱/圆锥 | `new THREE.CylinderGeometry(radiusTop, radiusBottom, height, 32)` |
| 平面 | `new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial({ color: PALETTE.series[0], side: THREE.DoubleSide }))` |
| 向量箭头 | `new THREE.ArrowHelper(new THREE.Vector3(2, 1, 0).normalize(), new THREE.Vector3(0, 0, 0), 3, PALETTE.primary)` |
| 坐标轴 | `new THREE.AxesHelper(2.5)` |
| 网格地面 | `new THREE.GridHelper(10, 10, PALETTE.muted, PALETTE.muted)` |
| 文字标注 | 使用 `AxesHelper` / `ArrowHelper` 等几何元素表达，避免依赖外部字体与贴图 |

## 示例一：几何体与轨道观察

```runfoldViz-three
// @height 400
const grid = new THREE.GridHelper(10, 10, PALETTE.muted, PALETTE.muted);
grid.material.opacity = 0.25;
grid.material.transparent = true;
scene.add(grid);
scene.add(new THREE.AxesHelper(2.5));

const box = new THREE.Mesh(
  new THREE.BoxGeometry(2, 2, 2),
  new THREE.MeshStandardMaterial({ color: PALETTE.primary, roughness: 0.35, metalness: 0.15 })
);
scene.add(box);

const sphere = new THREE.Mesh(
  new THREE.SphereGeometry(0.7, 24, 16),
  new THREE.MeshStandardMaterial({ color: PALETTE.warning, roughness: 0.4 })
);
sphere.position.set(2.4, 0.7, 0);
scene.add(sphere);

camera.position.set(5, 4, 6);
controls.target.set(0, 0, 0);
```

## 示例二：空间向量与坐标平面

```runfoldViz-three
// @height 400
scene.add(new THREE.AxesHelper(3));

const origin = new THREE.Vector3(0, 0, 0);
const v1 = new THREE.Vector3(2, 1, 0);
const v2 = new THREE.Vector3(1, 2, 1);

const arrow1 = new THREE.ArrowHelper(
  v1.clone().normalize(),
  origin,
  v1.length(),
  PALETTE.primary,
  0.4,
  0.24
);
const arrow2 = new THREE.ArrowHelper(
  v2.clone().normalize(),
  origin,
  v2.length(),
  PALETTE.series[1],
  0.4,
  0.24
);
scene.add(arrow1, arrow2);

const sum = v1.clone().add(v2);
const result = new THREE.ArrowHelper(
  sum.clone().normalize(),
  origin,
  sum.length(),
  PALETTE.warning,
  0.4,
  0.24
);
scene.add(result);

camera.position.set(5, 4, 6);
controls.target.set(0.8, 0.8, 0.2);
```

## 编写建议

- 场景保持简洁，几何体数量建议不超过 15 个；
- 颜色使用 `PALETTE` 中的 CSS 颜色字符串（`MeshStandardMaterial` 可直接接收）；
- 材质优先使用 `MeshStandardMaterial`，避免透明与高反射材质导致的渲染差异；
- 需要动画时可在模型代码里使用注入的 `requestAnimationFrame`，宿主会在重绘/卸载时统一回收；
- 禁止加载外部模型、贴图与字体 URL；禁止 `fetch`、`import` 与无界 `while` 循环。
