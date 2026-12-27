import { useEffect, useState } from "react";

export type OfficeColorMode = "light" | "dark";

function readColorMode(): OfficeColorMode {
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
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  return prefersDark ? "dark" : "light";
}

/** 跟随 VS Code Webview 的 body 主题类，供支持 colorMode 的引擎界面同步暗/亮主题 */
export function useOfficeColorMode(): OfficeColorMode {
  const [mode, setMode] = useState<OfficeColorMode>(readColorMode);
  useEffect(() => {
    const update = () => setMode(readColorMode());
    const observer = new MutationObserver(update);
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", update);
    return () => {
      observer.disconnect();
      media?.removeEventListener?.("change", update);
    };
  }, []);
  return mode;
}
