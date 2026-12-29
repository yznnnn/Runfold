/** 解析 dist/visual 下静态资源的 Webview URI，供动态模块加载与沙箱 iframe 使用 */
export function getVisualAssetUrl(file: string): string {
  const normalizedFile = file.replace(/^\/+/, "");
  if (typeof document === "undefined") {
    return `./visual/${normalizedFile}`;
  }
  const base = document.getElementById("root")?.dataset.visualBase?.trim();
  if (base) {
    return `${base.replace(/\/+$/, "")}/${normalizedFile}`;
  }
  try {
    return new URL(`./visual/${normalizedFile}`, document.baseURI || window.location.href).href;
  } catch {
    return `./visual/${normalizedFile}`;
  }
}
