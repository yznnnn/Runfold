import * as path from "node:path";
import * as vscode from "vscode";
import type { OfficeFormat } from "@runfold/protocol";

export function detectOfficeFormat(filePath: string): OfficeFormat {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".docx") {
    return "docx";
  }
  if (ext === ".xlsx") {
    return "xlsx";
  }
  if (ext === ".pptx") {
    return "pptx";
  }
  throw new Error(`不支持的 Office 文件类型：${ext || "(无扩展名)"}（支持 .docx / .xlsx / .pptx）`);
}

/** 把自定义编辑器传入的 URI 转为与 headless 引擎/path 工具一致的本地路径 */
export function officeFilePathFromUri(uri: vscode.Uri): string {
  const raw = uri.fsPath;
  if (process.platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(raw)) {
    return raw.slice(1).replace(/\//g, "\\");
  }
  return raw;
}

/** 为工具/链接传入的本地路径构造与工作区一致的 URI（兼容 vscode-remote 与多根工作区） */
export function officeUriForPath(filePath: string): vscode.Uri {
  const absolute = path.resolve(filePath);
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const root = path.resolve(folder.uri.fsPath);
    const relative = path.relative(root, absolute);
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      return vscode.Uri.joinPath(folder.uri, ...relative.split(path.sep));
    }
  }
  return vscode.Uri.file(absolute);
}
