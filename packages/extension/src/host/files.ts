import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";

const MAX_FILE_BYTES = 512 * 1024;
const MAX_READ_LINES = 500;

/** 读取当前工作区根目录；未打开工作区时抛出统一错误 */
export function requireWorkspaceRoot(workspaceRoot: string): string {
  if (!workspaceRoot) {
    throw new Error("当前没有打开工作区文件夹，无法执行文件或命令工具。");
  }
  return path.resolve(workspaceRoot);
}

/** 把工作区相对路径解析为绝对路径，并确保不越出工作区边界 */
export function resolveWorkspacePath(workspaceRoot: string, relativePath: string): string {
  const root = requireWorkspaceRoot(workspaceRoot);
  const raw = String(relativePath ?? "").trim();
  if (!raw) {
    throw new Error("path 不能为空");
  }
  if (path.isAbsolute(raw)) {
    throw new Error("请使用相对于工作区根目录的路径");
  }
  const absolute = path.resolve(root, raw);
  const rootWithSeparator = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (absolute !== root && !absolute.startsWith(rootWithSeparator)) {
    throw new Error(`路径超出工作区：${relativePath}`);
  }
  return absolute;
}

export async function readWorkspaceFile(
  workspaceRoot: string,
  filePath: string,
  options?: { startLine?: number; endLine?: number },
): Promise<{ content: string; totalLines: number; truncated: boolean }> {
  const absolute = resolveWorkspacePath(workspaceRoot, filePath);
  const stat = await fs.stat(absolute);
  if (stat.isDirectory()) {
    throw new Error(`不能读取目录：${filePath}`);
  }
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(
      `文件过大（${Math.round(stat.size / 1024)} KB），请指定行范围或让用户处理。`,
    );
  }
  const raw = await fs.readFile(absolute, "utf8");
  if (raw.includes("\u0000")) {
    throw new Error(`看起来不是文本文件：${filePath}`);
  }
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  const start = Math.max(1, Math.floor(options?.startLine ?? 1));
  const end = Math.min(
    totalLines,
    Math.floor(options?.endLine ?? Math.min(totalLines, MAX_READ_LINES)),
  );
  if (end < start) {
    throw new Error(`无效的行范围：${start}-${end}`);
  }
  return {
    content: lines.slice(start - 1, end).join("\n"),
    totalLines,
    truncated: end < totalLines,
  };
}

export async function writeWorkspaceFile(
  workspaceRoot: string,
  filePath: string,
  content: string,
): Promise<{ path: string; bytes: number; created: boolean }> {
  const root = requireWorkspaceRoot(workspaceRoot);
  const absolute = resolveWorkspacePath(workspaceRoot, filePath);
  if (absolute === root) {
    throw new Error("路径不能是工作区根目录");
  }

  let exists = false;
  try {
    const stat = await fs.stat(absolute);
    if (stat.isDirectory()) {
      throw new Error(`目标路径是目录：${filePath}`);
    }
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const uri = vscode.Uri.file(absolute);
  if (exists) {
    const document = await vscode.workspace.openTextDocument(uri);
    const edit = new vscode.WorkspaceEdit();
    const range = new vscode.Range(
      document.positionAt(0),
      document.positionAt(document.getText().length),
    );
    edit.replace(uri, range, content);
    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) {
      throw new Error("应用文件编辑失败");
    }
    if (document.isDirty) {
      await document.save();
    }
  } else {
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
  }

  return {
    path: filePath,
    bytes: Buffer.byteLength(content, "utf8"),
    created: !exists,
  };
}

export async function editWorkspaceFile(
  workspaceRoot: string,
  filePath: string,
  oldText: string,
  newText: string,
): Promise<{ path: string; replaced: number }> {
  const absolute = resolveWorkspacePath(workspaceRoot, filePath);
  try {
    const stat = await fs.stat(absolute);
    if (stat.isDirectory()) {
      throw new Error(`目标路径是目录：${filePath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`文件不存在：${filePath}`);
    }
    throw error;
  }
  if (oldText.length === 0) {
    throw new Error("oldText 不能为空");
  }

  const uri = vscode.Uri.file(absolute);
  const document = await vscode.workspace.openTextDocument(uri);
  const content = document.getText();

  // 严格检查唯一匹配（步进 +1 以识别重叠匹配）
  const matches: number[] = [];
  let from = 0;
  while (true) {
    const index = content.indexOf(oldText, from);
    if (index < 0) {
      break;
    }
    matches.push(index);
    if (matches.length > 1) {
      break;
    }
    from = index + 1;
  }

  if (matches.length === 0) {
    throw new Error(`oldText 未在 ${filePath} 中找到，未做任何修改`);
  }
  if (matches.length > 1) {
    throw new Error(`oldText 在 ${filePath} 中匹配到多处，请提供更多上下文使其唯一匹配`);
  }

  const startIndex = matches[0]!;
  const range = new vscode.Range(
    document.positionAt(startIndex),
    document.positionAt(startIndex + oldText.length),
  );
  const edit = new vscode.WorkspaceEdit();
  edit.replace(uri, range, newText);
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    throw new Error("应用文件编辑失败");
  }
  if (document.isDirty) {
    await document.save();
  }

  return { path: filePath, replaced: 1 };
}
