import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeChartOption } from "../src/visual/renderers/engines/echarts-option.ts";

test("normalizeChartOption 为未指定位置的图例放到顶部并开启 containLabel，避免遮挡横轴标签", () => {
  const input = {
    tooltip: { trigger: "axis" },
    legend: { data: ["营收（万元）", "毛利率（%）"] },
    grid: { left: 56, right: 56, top: 56, bottom: 36 },
    xAxis: { type: "category", data: ["1月", "2月", "3月"] },
    yAxis: [{ type: "value" }, { type: "value" }],
    series: [
      { name: "营收（万元）", type: "bar", data: [120, 156, 140] },
      { name: "毛利率（%）", type: "line", yAxisIndex: 1, data: [32, 35, 33] },
    ],
  };
  const snapshot = JSON.parse(JSON.stringify(input));
  const next = normalizeChartOption(input);
  assert.deepEqual(input, snapshot, "不得修改模型传入的原始 option 对象");
  assert.equal(next.animation, false);
  assert.equal(next.legend.top, 8);
  assert.equal(next.legend.left, "center");
  assert.equal(next.grid.containLabel, true);
  assert.equal(next.grid.bottom, 36, "图例在顶部时尊重模型显式的 grid.bottom");
  assert.equal(next.grid.top, 56);
  assert.equal(next.grid.left, 56);
});

test("normalizeChartOption 有标题时图例位于标题下方，底部图例自动保底 grid.bottom 56", () => {
  const withTitle = normalizeChartOption({
    title: { text: '标题' },
    legend: { data: ["A"] },
    xAxis: { type: "category", data: ["a"] },
  });
  assert.equal(withTitle.legend.top, 32);
  assert.equal(withTitle.grid.top, 76);
  assert.equal(withTitle.grid.containLabel, true);

  const bottomLegend = normalizeChartOption({
    legend: { bottom: 0 },
    grid: { bottom: 24 },
    xAxis: { type: "category", data: ["a"] },
  });
  assert.equal(bottomLegend.legend.bottom, 0);
  assert.equal(bottomLegend.grid.bottom, 56);
  assert.equal(bottomLegend.grid.containLabel, true);

  const respected = normalizeChartOption({
    legend: { bottom: 4 },
    grid: { bottom: "15%", containLabel: false },
    xAxis: { type: "category", data: ["a"] },
  });
  assert.equal(respected.grid.bottom, "15%");
  assert.equal(respected.grid.containLabel, false);
});

test("normalizeChartOption 对饼图等无坐标系图不强加 grid，非对象原样透传", () => {
  const pie = normalizeChartOption({ legend: { bottom: 0 }, series: [{ type: "pie", data: [] }] });
  assert.equal(pie.grid, undefined);
  assert.equal(normalizeChartOption(null), null);
  assert.equal(normalizeChartOption("bad"), "bad");
});
