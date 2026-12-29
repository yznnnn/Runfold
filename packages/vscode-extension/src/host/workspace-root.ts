import * as path from "node:path";

/** 读取当前工作区根目录；未打开工作区时抛出统一错误 */
export function requireWorkspaceRoot(workspaceRoot: string): string {
  if (!workspaceRoot) {
    throw new Error("当前没有打开工作区文件夹，无法执行文件或命令工具。");
  }
  return path.resolve(workspaceRoot);
}
