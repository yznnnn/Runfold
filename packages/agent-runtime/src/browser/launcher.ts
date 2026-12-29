import * as fs from "node:fs";
import * as path from "node:path";

export interface DetectedBrowser {
  name: string;
  executablePath: string;
}

function firstExisting(candidates: Array<{ name: string; paths: string[] }>): DetectedBrowser | undefined {
  for (const candidate of candidates) {
    for (const file of candidate.paths) {
      if (!file) {
        continue;
      }
      try {
        if (fs.existsSync(file) && fs.statSync(file).isFile()) {
          return { name: candidate.name, executablePath: file };
        }
      } catch {
        // 忽略无权限或不存在的路径
      }
    }
  }
  return undefined;
}

/** 根据浏览器名称、版本与运行平台拼出普通桌面 UA，避免无头模式暴露 HeadlessChrome 标记 */
export function buildDesktopUserAgent(browserName: string, version: string): string {
  const safeVersion = /^\d+(\.\d+)*$/.test(version) ? version : "130.0.0.0";
  const platform =
    process.platform === "win32"
      ? "Windows NT 10.0; Win64; x64"
      : process.platform === "darwin"
        ? "Macintosh; Intel Mac OS X 10_15_7"
        : "X11; Linux x86_64";
  const tokens = [
    `Chrome/${safeVersion}`,
    "Safari/537.36",
    browserName.includes("Edge") ? `Edg/${safeVersion}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) ${tokens}`;
}

/** 按平台探测系统已安装的 Edge / Chrome / Chromium，不下载任何浏览器 */
export function detectBrowser(): DetectedBrowser | undefined {
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA ?? "";
    const edgeBase = (root: string): string[] =>
      root ? [path.join(root, "Microsoft", "Edge", "Application", "msedge.exe")] : [];
    const chromeBase = (root: string): string[] =>
      root ? [path.join(root, "Google", "Chrome", "Application", "chrome.exe")] : [];
    return firstExisting([
      { name: "Microsoft Edge", paths: [...edgeBase(programFilesX86), ...edgeBase(programFiles), ...edgeBase(localAppData)] },
      { name: "Google Chrome", paths: [...chromeBase(programFiles), ...chromeBase(programFilesX86), ...chromeBase(localAppData)] },
    ]);
  }
  if (process.platform === "darwin") {
    return firstExisting([
      {
        name: "Google Chrome",
        paths: [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          path.join(process.env.HOME ?? "", "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ],
      },
      {
        name: "Microsoft Edge",
        paths: ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
      },
      {
        name: "Chromium",
        paths: ["/Applications/Chromium.app/Contents/MacOS/Chromium"],
      },
    ]);
  }
  return firstExisting([
    {
      name: "Google Chrome",
      paths: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome"],
    },
    {
      name: "Microsoft Edge",
      paths: ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable", "/opt/microsoft/msedge/msedge"],
    },
    {
      name: "Chromium",
      paths: [
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/snap/bin/chromium",
        "/usr/lib/chromium/chromium",
      ],
    },
  ]);
}

export function browserMissingMessage(): string {
  const hint =
    process.platform === "win32"
      ? "请安装 Microsoft Edge 或 Google Chrome"
      : process.platform === "darwin"
        ? "请安装 Google Chrome、Microsoft Edge 或 Chromium"
        : "请安装 google-chrome、chromium 或 microsoft-edge";
  return `未找到可用的系统浏览器（Edge / Chrome / Chromium）。${hint}，或配置可执行文件路径后再试。`;
}
