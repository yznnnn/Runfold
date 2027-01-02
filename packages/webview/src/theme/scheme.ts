import { useEffect, useState } from "react";

export type ColorScheme = "light" | "dark";

/**
 * 解析当前界面明暗方案：
 * 优先尊重独立视觉方案在根节点声明的 data-rf-color-scheme，否则跟随 VS Code Webview 的 body 主题类。
 */
export function readColorScheme(): ColorScheme {
  if (typeof document === "undefined") {
    return "light";
  }
  const explicit = document.documentElement.getAttribute("data-rf-color-scheme");
  if (explicit === "light" || explicit === "dark") {
    return explicit;
  }
  const body = document.body;
  if (body.classList.contains("vscode-dark") || body.classList.contains("vscode-high-contrast")) {
    return "dark";
  }
  if (
    body.classList.contains("vscode-light") ||
    body.classList.contains("vscode-high-contrast-light")
  ) {
    return "light";
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** 订阅明暗方案变化：覆盖 body 主题类、根节点方案属性与系统 prefers-color-scheme 变化 */
export function subscribeColorScheme(onChange: (scheme: ColorScheme) => void): () => void {
  const update = () => onChange(readColorScheme());
  const observer = new MutationObserver(update);
  if (typeof document !== "undefined") {
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-rf-color-scheme", "data-rf-theme"],
    });
  }
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  media?.addEventListener?.("change", update);
  return () => {
    observer.disconnect();
    media?.removeEventListener?.("change", update);
  };
}

/** 跟随宿主 / 独立视觉方案的明暗状态 Hook（替代原先 visual 与 office 两份重复 Observer） */
export function useColorScheme(): ColorScheme {
  const [scheme, setScheme] = useState<ColorScheme>(readColorScheme);
  useEffect(() => subscribeColorScheme(setScheme), []);
  return scheme;
}
