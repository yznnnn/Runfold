# ECharts 数据图表参考

使用语言标签 `runfoldViz-echarts`，围栏内写原生 JavaScript 调用 `chart.setOption(...)`。宿主已用 SVG 渲染器初始化图表并注入主题，支持离线 SVG 快照与全屏交互。

## 注入变量

| 变量 | 说明 |
| --- | --- |
| `chart` | 已初始化好的 ECharts 实例，直接调用 `chart.setOption({...})` |
| `echarts` | ECharts 命名空间（一般不需要直接使用） |
| `PALETTE` | 当前主题色板：`primary`、`text`、`muted`、`success`、`warning`、`danger`、`series` |

不要调用 `echarts.init(...)`；高度用头部注释 `// @height 380` 指定，默认 `360`。宿主已关闭首屏动画并注入透明背景与主题文字/坐标轴色，未显式指定颜色时默认使用主题 `PALETTE.series` 序列；需要精确控制时在 `itemStyle` / `lineStyle` 中使用 `PALETTE`。

防重叠默认布局：笛卡尔图默认开启 `grid.containLabel: true` 并自动预留边距；`legend` 未指定 `top`/`bottom` 时宿主会自动放在顶部居中（有标题时放到标题下方），不要给 `legend` 随意写 `bottom: 0` 又配很小的 `grid.bottom`。

## 常用图表类型

- 柱状图：`series: [{ type: 'bar', data: [...] }]`；折线图：`type: 'line', smooth: true`；
- 饼图：`type: 'pie', radius: ['40%', '70%'], data: [{ name, value }]`；
- 散点图：`type: 'scatter', data: [[x, y], ...]`，配合 `xAxis: { type: 'value' }`；
- 组合图：同一 `series` 数组里混排柱状图与折线图；
- 常用组件：`title`、`legend`、`tooltip`、`grid`、`xAxis`、`yAxis`、`visualMap`。

## 示例一：柱状图 + 折线组合

```runfoldViz-echarts
// @height 380
chart.setOption({
  title: { text: '季度营收（万元）', left: 'center' },
  tooltip: { trigger: 'axis' },
  legend: { data: ['2025', '2026'] },
  grid: { left: 16, right: 24, top: 52, bottom: 28, containLabel: true },
  xAxis: { type: 'category', data: ['Q1', 'Q2', 'Q3', 'Q4'] },
  yAxis: { type: 'value' },
  series: [
    {
      name: '2025',
      type: 'bar',
      data: [120, 156, 140, 188],
      itemStyle: { color: PALETTE.series[0] },
      barMaxWidth: 28
    },
    {
      name: '2026',
      type: 'line',
      smooth: true,
      data: [138, 172, 185, 210],
      lineStyle: { color: PALETTE.series[1], width: 3 },
      itemStyle: { color: PALETTE.series[1] }
    }
  ]
});
```

## 示例二：饼图

```runfoldViz-echarts
// @height 360
chart.setOption({
  title: { text: '模型调用占比', left: 'center' },
  tooltip: { trigger: 'item', formatter: '{b}: {c}%' },
  legend: { bottom: 0 },
  series: [
    {
      type: 'pie',
      radius: ['38%', '68%'],
      center: ['50%', '48%'],
      itemStyle: { borderColor: 'transparent', borderWidth: 2 },
      label: { formatter: '{b}\n{d}%' },
      data: [
        { name: '推理', value: 52, itemStyle: { color: PALETTE.series[0] } },
        { name: '代码', value: 28, itemStyle: { color: PALETTE.series[1] } },
        { name: '检索', value: 20, itemStyle: { color: PALETTE.series[2] } }
      ]
    }
  ]
});
```

## 编写建议

- 数据点控制在 20 个以内，坐标轴标签可适当 `rotate` 防重叠；
- 图表标题简洁明了，单位写在标题或坐标轴名称中；
- 图例优先不写 `bottom`（交给宿主放在顶部并自动预留 `grid.top`）；若确实放在底部（`bottom: 0`），`grid.bottom` 至少 56 且保持 `containLabel: true`，避免遮挡横轴标签；
- 禁止 `fetch`、外部图片 URL 与无界 `while` 循环；需要循环生成数据时用有限次 `for`。
