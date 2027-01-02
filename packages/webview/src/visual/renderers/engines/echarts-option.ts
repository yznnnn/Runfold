/**
 * 对模型传入的 ECharts option 做轻量防重叠规范化（纯对象映射，不修改原对象）：
 * 仅补齐/兜底模型未显式指定的布局间距，模型明确设置的 top/bottom/containLabel 仍然尊重。
 */

type Dict = Record<string, unknown>;

function isRecord(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNonEmptyComponent(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasNonEmptyComponent);
  }
  if (isRecord(value)) {
    return Object.keys(value).length > 0;
  }
  return Boolean(value);
}

function hasVisibleTitle(option: Dict): boolean {
  const title = option.title;
  const items = Array.isArray(title) ? title : [title];
  return items.some((item) => isRecord(item) && typeof item.text === "string" && item.text.trim().length > 0);
}

function hasPosition(item: Dict): boolean {
  return item.top !== undefined || item.bottom !== undefined;
}

/** 将单个图例配置规范为对象列表，便于逐项处理 */
function normalizeLegends(
  rawLegend: unknown,
  fallbackTop: number,
): { legend: unknown; anyAtBottom: boolean } {
  const items = Array.isArray(rawLegend) ? rawLegend : [rawLegend];
  let anyAtBottom = false;
  const normalized = items.map((item) => {
    if (!isRecord(item)) {
      return item;
    }
    if (!hasPosition(item)) {
      return { ...item, left: item.left ?? "center", top: fallbackTop };
    }
    if (item.bottom !== undefined) {
      anyAtBottom = true;
    }
    return item;
  });
  return {
    legend: Array.isArray(rawLegend) ? normalized : normalized[0],
    anyAtBottom,
  };
}

function normalizeGrids(
  rawGrid: unknown,
  defaults: { top: number; bottom: number; legendAtBottom: boolean },
): unknown {
  const items = Array.isArray(rawGrid) ? rawGrid : [rawGrid];
  const normalized = items.map((item) => {
    const grid: Dict = isRecord(item) ? { ...item } : {};
    if (grid.containLabel === undefined) {
      grid.containLabel = true;
    }
    if (grid.top === undefined) {
      grid.top = defaults.top;
    }
    if (grid.bottom === undefined) {
      grid.bottom = defaults.legendAtBottom ? 56 : defaults.bottom;
    } else if (defaults.legendAtBottom && typeof grid.bottom === "number" && grid.bottom < 56) {
      grid.bottom = 56;
    }
    return grid;
  });
  return Array.isArray(rawGrid) ? normalized : normalized[0];
}

export function normalizeChartOption(option: unknown): unknown {
  if (!isRecord(option)) {
    return option;
  }
  const next: Dict = { ...option };
  if (!("animation" in option)) {
    next.animation = false;
  }

  const titleShown = hasVisibleTitle(option);
  const legendShown = hasNonEmptyComponent(option.legend);

  if (legendShown) {
    const top = titleShown ? 32 : 8;
    const normalized = normalizeLegends(option.legend, top);
    next.legend = normalized.legend;
    if (option.grid !== undefined || option.xAxis !== undefined || option.yAxis !== undefined) {
      next.grid = normalizeGrids(option.grid ?? {}, {
        top: normalized.anyAtBottom ? (titleShown ? 44 : 32) : titleShown ? 76 : 52,
        bottom: normalized.anyAtBottom ? 56 : 28,
        legendAtBottom: normalized.anyAtBottom,
      });
    }
  } else if (option.grid !== undefined || option.xAxis !== undefined || option.yAxis !== undefined) {
    next.grid = normalizeGrids(option.grid ?? {}, {
      top: titleShown ? 44 : 32,
      bottom: 28,
      legendAtBottom: false,
    });
  }

  return next;
}
