import * as echarts from "echarts";
import type { SandboxEngineAdapter, SandboxPalette } from "../sandbox-client";

function buildTheme(
  palette: SandboxPalette,
  fontSize: number,
  fontFamily: string,
): Record<string, unknown> {
  const axis = {
    axisLine: { lineStyle: { color: palette.line } },
    axisTick: { lineStyle: { color: palette.line } },
    axisLabel: { color: palette.muted, fontSize },
    nameTextStyle: { color: palette.text, fontSize },
    splitLine: { lineStyle: { color: palette.border } },
    splitArea: { areaStyle: { color: ["transparent"] } },
  };
  return {
    color: palette.series,
    backgroundColor: "transparent",
    textStyle: {
      color: palette.text,
      fontSize,
      fontFamily,
    },
    title: {
      textStyle: { color: palette.text, fontSize },
      subtextStyle: { color: palette.muted, fontSize },
    },
    legend: {
      textStyle: { color: palette.text, fontSize },
      pageTextStyle: { color: palette.muted, fontSize },
    },
    tooltip: {
      backgroundColor: palette.surface,
      borderColor: palette.border,
      textStyle: { color: palette.text, fontSize, fontFamily },
      axisPointer: { lineStyle: { color: palette.line } },
    },
    categoryAxis: axis,
    valueAxis: axis,
    logAxis: axis,
    timeAxis: axis,
  };
}

function serializeChartSvg(container: HTMLElement, chart: echarts.ECharts): string {
  const svg = container.querySelector("svg");
  if (!svg) {
    throw new Error("ECharts 未生成 SVG 画布");
  }
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const width = Math.round(chart.getWidth());
  const height = Math.round(chart.getHeight());
  if (width > 0) {
    clone.setAttribute("width", String(width));
  }
  if (height > 0) {
    clone.setAttribute("height", String(height));
  }
  clone.style.removeProperty("width");
  clone.style.removeProperty("height");
  // ECharts SVG 根节点默认绝对定位在容器内，导出/弹窗静态快照时需移除以免脱离卡片定位
  clone.style.removeProperty("position");
  clone.style.removeProperty("left");
  clone.style.removeProperty("top");
  clone.style.removeProperty("user-select");
  if (!clone.getAttribute("viewBox") && width > 0 && height > 0) {
    clone.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  return clone.outerHTML;
}

export const echartsEngine: SandboxEngineAdapter = {
  create(context) {
    const container = context.container;
    container.style.position = "relative";
    container.style.width = `${context.width}px`;
    container.style.height = `${context.height}px`;
    container.style.background = "transparent";
    const chart = echarts.init(
      container,
      buildTheme(context.palette, context.fontSize, context.fontFamily) as never,
      {
        renderer: "svg",
        width: context.width,
        height: context.height,
      },
    );
    const originalSetOption = chart.setOption.bind(chart);
    (chart as unknown as { setOption: (...args: unknown[]) => unknown }).setOption = (
      option: unknown,
      ...rest: unknown[]
    ) => {
      let nextOption = option;
      if (
        typeof option === "object" &&
        option !== null &&
        !Array.isArray(option) &&
        !("animation" in option)
      ) {
        nextOption = { ...(option as Record<string, unknown>), animation: false };
      }
      return (originalSetOption as (...args: unknown[]) => unknown)(nextOption, ...rest);
    };
    chart.on("finished", context.onChange);
    chart.on("legendselectchanged", context.onChange);
    chart.on("datazoom", context.onChange);

    return {
      bindings: { chart, echarts },
      snapshot() {
        return serializeChartSvg(container, chart);
      },
      resize(width, height) {
        container.style.width = `${width}px`;
        container.style.height = `${height}px`;
        chart.resize({ width, height, animation: { duration: 0 } });
      },
      dispose() {
        chart.dispose();
        container.replaceChildren();
      },
    };
  },
};
