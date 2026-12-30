import * as path from "node:path";

/** 读取当前工作区根目录；未打开工作区时抛出统一错误 */
export function requireWorkspaceRoot(workspaceRoot: string): string {
  if (!workspaceRoot) {
    throw new Error("当前没有打开工作区文件夹，无法执行文件或命令工具。");
  }
  return path.resolve(workspaceRoot);
}

/** 解析文件路径：绝对路径直接使用，相对路径基于工作区根目录解析（不限制在工作区内） */
export function resolveWorkspacePath(workspaceRoot: string, filePath: string): string {
  const raw = String(filePath ?? "").trim();
  if (!raw) {
    throw new Error("path 不能为空");
  }
  if (path.isAbsolute(raw)) {
    return path.resolve(raw);
  }
  const root = requireWorkspaceRoot(workspaceRoot);
  return path.resolve(root, raw);
}
