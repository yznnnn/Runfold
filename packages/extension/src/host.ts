import * as vscode from "vscode";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import {
  MAX_IMAGE_DIMENSION,
  readImageDimensions,
  sniffImageMime,
} from "../../agent-core/src/image";
import { normalizeHttpUrl, type SearchProvider } from "../../agent-core/src/search";
import type {
  AgentHost,
  ApprovalRequest,
  CommandResult,
  ImageAttachment,
  ReadImageResult,
  SearchFileMatch,
  SearchFilesOptions,
  SearchFilesResult,
  UserQuestionRequest,
  UserQuestionResponse,
  WebFetchResult,
  WebSearchResultItem,
} from "../../agent-core/src/types";

const MAX_FILE_BYTES = 512 * 1024;
const SEARCH_IGNORED_DIRS = new Set(["node_modules", ".git"]);
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_FILES_SCANNED = 20000;
const MAX_SEARCH_LINE_CHARS = 240;
const DEFAULT_SEARCH_MAX_RESULTS = 100;
const MAX_SEARCH_MAX_RESULTS = 500;
const MAX_IMAGE_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_DATA_URL_LENGTH = 8 * 1024 * 1024;
const MAX_READ_LINES = 500;
const MAX_OUTPUT_CHARS = 128 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const TRUNCATED_SUFFIX = "\n…(输出已截断)";
const OUTPUT_FALLBACK_ENCODINGS = [
  "gb18030",
  "gbk",
  "big5",
  "shift_jis",
  "euc-kr",
  "windows-1252",
];

/**
 * 解码命令输出。Windows 下 cmd 及其子进程通常按系统代码页（中文系统为 GBK）
 * 输出，不能直接按 UTF-8 解码，否则会出现大量乱码替换符。
 */
function decodeOutput(bytes: Buffer): string {
  if (bytes.length === 0) {
    return "";
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // 不是合法 UTF-8，继续按常见本地编码尝试
  }
  const relaxedUtf8 = new TextDecoder("utf-8").decode(bytes);
  if (!relaxedUtf8.replace(/\uFFFD+$/, "").includes("\uFFFD")) {
    return relaxedUtf8;
  }
  for (const encoding of OUTPUT_FALLBACK_ENCODINGS) {
    try {
      const decoded = new TextDecoder(encoding).decode(bytes);
      if (!decoded.includes("\uFFFD")) {
        return decoded;
      }
    } catch {
      // 当前运行环境不支持该编码，继续尝试下一种
    }
  }
  return bytes.toString("utf8");
}

function toLimitedOutput(bytes: Buffer, byteLimitReached: boolean): string {
  if (bytes.length === 0) {
    return "";
  }
  const text = decodeOutput(bytes);
  if (text.length > MAX_OUTPUT_CHARS) {
    return `${text.slice(0, MAX_OUTPUT_CHARS)}${TRUNCATED_SUFFIX}`;
  }
  return byteLimitReached ? `${text}${TRUNCATED_SUFFIX}` : text;
}

function escapeRegExpChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** 把常见 glob 语法（*、?、**、{a,b}）转换为正则源码 */
function globToRegExpSource(glob: string): string {
  let source = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      source += "[^/]";
      continue;
    }
    if (ch === "{") {
      const close = glob.indexOf("}", i + 1);
      if (close > i + 1) {
        const parts = glob
          .slice(i + 1, close)
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean);
        if (parts.length > 1) {
          source += `(?:${parts.map(globToRegExpSource).join("|")})`;
          i = close;
          continue;
        }
      }
    }
    source += escapeRegExpChar(ch);
  }
  return source;
}

/** 编译 glob：含 / 时匹配完整相对路径，不含 / 时匹配任意层级的文件名 */
function compileGlob(glob: string): RegExp {
  const raw = glob
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (!raw) {
    throw new Error("glob 不能为空");
  }
  const body = globToRegExpSource(raw);
  const source = raw.includes("/") ? body : `(?:.*/)?${body}`;
  const flags = process.platform === "win32" ? "i" : "";
  try {
    return new RegExp(`^${source}$`, flags);
  } catch {
    throw new Error(`无效的 glob：${glob}`);
  }
}

/** 生成注入系统提示词的运行环境说明，与 runCommand 实际使用的 shell 保持一致 */
export function describeRuntimeEnvironment(workspaceRoot?: string): string {
  const isWindows = process.platform === "win32";
  const osLabel = isWindows
    ? "Windows"
    : process.platform === "darwin"
      ? "macOS"
      : os.type();
  const lines = [`- 操作系统：${osLabel}（${process.platform} ${os.release()}）`];
  if (workspaceRoot) {
    lines.push(`- 工作区根目录：${workspaceRoot}${isWindows ? "（Windows 路径，使用反斜杠 \\）" : ""}`);
  }
  const codeServerPort = (process.env.CODE_SERVER_PORT ?? "").trim();
  if (/^\d+$/.test(codeServerPort)) {
    const portNumber = Number(codeServerPort);
    if (portNumber > 0 && portNumber <= 65535) {
      lines.push(`- code-server 正在使用的端口：${portNumber}（启动 HTTP 服务时请避开此端口）`);
    }
  }
  if (isWindows) {
    const shellName = path.basename(process.env.ComSpec || "cmd.exe");
    lines.push(
      `- run_command 通过 ${shellName}（cmd 语法）执行，不是 bash/Ubuntu shell：没有 ls、cat、grep、head、tail、find、rm、cp 等 Unix 命令；请改用 dir、type、findstr、more、copy、del 等 cmd 命令，或直接使用 read_file、search_files 等文件工具（查找代码与文件优先用 search_files）。`,
      `- Windows 命令注意事项：`,
      `  - 新版 Windows（11 24H2 起，Build 26000+）已移除 wmic；查询系统信息请用 PowerShell 的 Get-CimInstance（如 Get-CimInstance Win32_Processor、Win32_OperatingSystem）。`,
      `  - cmd 不识别反斜杠转义 \\"，不要在一行 powershell -Command 里嵌套双引号、中文标签或管道 |：引号会被提前闭合，后半段被 cmd 当作独立命令执行。`,
      `  - 复杂 PowerShell 逻辑先用 write_file 写成 .ps1，再执行 powershell -NoProfile -ExecutionPolicy Bypass -File 脚本名.ps1；chcp 65001 只改控制台代码页，不能解决脚本文件编码。`,
      `  - Windows PowerShell 5.1 默认按系统 ANSI（中文 GBK）读取无 BOM 的 .ps1，含中文会乱码或语法报错：脚本尽量只用英文/ASCII；需要中文时用 powershell -NoProfile -Command "$s=[IO.File]::ReadAllText('脚本名.ps1',[Text.Encoding]::UTF8); Invoke-Expression $s" 显式按 UTF-8 读取。`,
      `  - 不确定命令是否存在时先用 where 探测再执行，不要在同一 Step 并行发出多条同类命令重复失败。`,
    );
  } else {
    lines.push("- run_command 通过 /bin/bash -lc 执行（bash 语法）。");
  }
  return lines.join("\n");
}

/**
 * Extension Host 侧的 AgentHost 实现：把 Agent Core 的文件/命令/审批需求
 * 映射到 VS Code API 与服务器本地进程。
 */
export class VsCodeAgentHost implements AgentHost {
  constructor(
    private readonly approvalHandler: (request: ApprovalRequest) => Promise<boolean>,
    private readonly questionHandler: (request: UserQuestionRequest) => Promise<UserQuestionResponse>,
    private readonly output: vscode.OutputChannel,
    private readonly searchProvider?: SearchProvider,
    /** 归一化图片（缩放/转码/去 EXIF），由宿主通过与 Webview 共用的压缩管线实现 */
    private readonly imageNormalizer?: (dataUrl: string, name: string) => Promise<ImageAttachment | null>,
  ) {}

  get workspaceRoot(): string {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
  }

  log(message: string): void {
    this.output.appendLine(`[${new Date().toISOString()}] ${message}`);
  }

  async readFile(
    filePath: string,
    options?: { startLine?: number; endLine?: number },
  ): Promise<{ content: string; totalLines: number; truncated: boolean }> {
    const absolute = this.resolvePath(filePath);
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

  async readImage(filePath: string): Promise<ReadImageResult> {
    const absolute = this.resolvePath(filePath);
    const stat = await fs.stat(absolute);
    if (stat.isDirectory()) {
      throw new Error(`不能读取目录：${filePath}`);
    }
    if (stat.size > MAX_IMAGE_SOURCE_BYTES) {
      throw new Error(
        `图片过大（${Math.round(stat.size / 1024 / 1024)} MB），上限 ${MAX_IMAGE_SOURCE_BYTES / 1024 / 1024} MB`,
      );
    }
    const bytes = await fs.readFile(absolute);
    const mime = sniffImageMime(bytes);
    if (!mime) {
      throw new Error(`不是受支持的图片格式：${filePath}（仅支持 PNG、JPEG、WebP、GIF）`);
    }
    const dims = readImageDimensions(bytes);
    if (dims && (dims.width > MAX_IMAGE_DIMENSION || dims.height > MAX_IMAGE_DIMENSION)) {
      throw new Error(
        `图片尺寸过大（${dims.width}×${dims.height}），请先缩小到 ${MAX_IMAGE_DIMENSION}px 以内`,
      );
    }
    const name = path.basename(absolute);
    const originalDataUrl = `data:${mime};base64,${bytes.toString("base64")}`;
    let attachment: ImageAttachment | null = null;
    if (this.imageNormalizer) {
      try {
        attachment = await this.imageNormalizer(originalDataUrl, name);
      } catch (error) {
        this.log(
          `[image] 归一化 ${filePath} 失败，将按原图发送：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!attachment) {
      if (originalDataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
        throw new Error(
          `图片过大（${Math.round(bytes.length / 1024 / 1024)} MB）且无法压缩，请缩小图片后重试`,
        );
      }
      attachment = {
        dataUrl: originalDataUrl,
        name,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      };
    }
    const width = attachment.width ?? dims?.width;
    const height = attachment.height ?? dims?.height;
    return {
      mime,
      bytes: bytes.length,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      attachment,
    };
  }

  async writeFile(
    filePath: string,
    content: string,
  ): Promise<{ path: string; bytes: number; created: boolean }> {
    const root = this.requireRoot();
    const absolute = this.resolvePath(filePath);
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

  async editFile(
    filePath: string,
    oldText: string,
    newText: string,
  ): Promise<{ path: string; replaced: number }> {
    const absolute = this.resolvePath(filePath);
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

  runCommand(command: string, options?: { timeoutMs?: number }): Promise<CommandResult> {
    const root = this.requireRoot();
    const timeoutMs = Math.min(Math.max(1000, Math.floor(options?.timeoutMs ?? 60000)), 300000);

    return new Promise<CommandResult>((resolve) => {
      const isWindows = process.platform === "win32";
      const child = isWindows
        ? spawn(command, {
            cwd: root,
            env: process.env,
            shell: true,
            windowsHide: true,
          })
        : spawn("/bin/bash", ["-lc", command], { cwd: root, env: process.env });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let timedOut = false;
      let settled = false;
      let exitCode: number | null = null;
      let timer: NodeJS.Timeout | undefined;
      let graceTimer: NodeJS.Timeout | undefined;

      const markTruncated = (stream: "stdout" | "stderr") => {
        if (stream === "stdout") {
          stdoutTruncated = true;
        } else {
          stderrTruncated = true;
        }
      };

      const append = (stream: "stdout" | "stderr", chunk: Buffer) => {
        const used = stream === "stdout" ? stdoutBytes : stderrBytes;
        const remaining = MAX_OUTPUT_BYTES - used;
        if (remaining <= 0) {
          markTruncated(stream);
          return;
        }
        const cut = chunk.length > remaining;
        const slice = cut ? chunk.subarray(0, remaining) : chunk;
        (stream === "stdout" ? stdoutChunks : stderrChunks).push(slice);
        if (stream === "stdout") {
          stdoutBytes += slice.length;
        } else {
          stderrBytes += slice.length;
        }
        if (cut) {
          markTruncated(stream);
        }
      };

      const finish = (exitCode: number | null) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        if (graceTimer) {
          clearTimeout(graceTimer);
        }
        resolve({
          exitCode,
          stdout: toLimitedOutput(Buffer.concat(stdoutChunks), stdoutTruncated),
          stderr: toLimitedOutput(Buffer.concat(stderrChunks), stderrTruncated),
          timedOut,
        });
      };

      child.stdout.on("data", (chunk: Buffer) => {
        append("stdout", chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        append("stderr", chunk);
      });
      child.on("error", (error) => {
        append("stderr", Buffer.from(String(error), "utf8"));
        finish(null);
      });
      child.on("close", (code) => {
        finish(code ?? exitCode);
      });
      // 后台启动的子进程（如 start /b）可能继承 stdout/stderr 管道，
      // 导致 shell 已退出但 close 事件一直不触发；命令结束后短暂等待输出排空即收尾。
      child.on("exit", (code) => {
        exitCode = code;
        if (settled) {
          return;
        }
        graceTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(exitCode);
        }, 300);
      });

      timer = setTimeout(() => {
        timedOut = true;
        if (isWindows && child.pid) {
          try {
            const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
              windowsHide: true,
            });
            killer.on("error", () => child.kill());
          } catch {
            child.kill();
          }
        } else {
          child.kill("SIGKILL");
        }
        // 兜底：即使进程树未清理成功或管道未关闭，超时后也保证返回
        setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(exitCode);
        }, 1500);
      }, timeoutMs);
    });
  }

  async searchFiles(options: SearchFilesOptions): Promise<SearchFilesResult> {
    const root = this.requireRoot();
    const startPath = options.path?.trim() ? this.resolvePath(options.path) : root;
    const pattern = options.pattern && options.pattern.length > 0 ? options.pattern : undefined;
    const matcher = pattern ? new RegExp(pattern, options.caseSensitive ? "" : "i") : undefined;
    const globMatcher = options.glob?.trim() ? compileGlob(options.glob) : undefined;
    const requestedMax = options.maxResults ?? DEFAULT_SEARCH_MAX_RESULTS;
    const maxResults = Math.min(
      MAX_SEARCH_MAX_RESULTS,
      Math.max(
        1,
        Math.floor(Number.isFinite(requestedMax) ? requestedMax : DEFAULT_SEARCH_MAX_RESULTS),
      ),
    );

    const files: string[] = [];
    const matches: SearchFileMatch[] = [];
    let scanned = 0;
    let truncated = false;

    const collectFile = async (absolute: string): Promise<void> => {
      const relativePath = path.relative(root, absolute).split(path.sep).join("/");
      if (globMatcher && !globMatcher.test(relativePath)) {
        return;
      }
      if (!matcher) {
        if (files.length >= maxResults) {
          truncated = true;
          return;
        }
        files.push(relativePath);
        return;
      }
      let size: number;
      try {
        size = (await fs.stat(absolute)).size;
      } catch {
        return;
      }
      if (size > MAX_SEARCH_FILE_BYTES) {
        return;
      }
      let buffer: Buffer;
      try {
        buffer = await fs.readFile(absolute);
      } catch {
        return;
      }
      if (buffer.subarray(0, 8192).includes(0)) {
        return;
      }
      const lines = buffer.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (!matcher.test(line)) {
          continue;
        }
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
        const clipped =
          line.length > MAX_SEARCH_LINE_CHARS ? `${line.slice(0, MAX_SEARCH_LINE_CHARS)}…` : line;
        matches.push({ path: relativePath, line: i + 1, text: clipped.trimEnd() });
      }
    };

    const walkDir = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (truncated) {
          return;
        }
        // 跳过符号链接，避免循环或越出工作区
        if (entry.isSymbolicLink()) {
          continue;
        }
        const absolute = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SEARCH_IGNORED_DIRS.has(entry.name)) {
            continue;
          }
          await walkDir(absolute);
        } else if (entry.isFile()) {
          if (scanned >= MAX_SEARCH_FILES_SCANNED) {
            truncated = true;
            return;
          }
          scanned += 1;
          await collectFile(absolute);
        }
      }
    };

    let startStat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      startStat = await fs.stat(startPath);
    } catch {
      throw new Error(`路径不存在：${options.path ?? ""}`);
    }
    if (startStat.isDirectory()) {
      await walkDir(startPath);
    } else if (startStat.isFile()) {
      scanned += 1;
      await collectFile(startPath);
    } else {
      throw new Error(`无法检索该路径：${options.path ?? ""}`);
    }

    files.sort((a, b) => a.localeCompare(b));
    matches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
    return { files, matches, truncated };
  }

  webSearch(
    query: string,
    options?: { count?: number; signal?: AbortSignal },
  ): Promise<WebSearchResultItem[]> {
    const provider = this.requireSearchProvider();
    this.output.appendLine(`[web_search] provider=${provider.id} query=${JSON.stringify(query.slice(0, 120))}`);
    return provider.search(query, options);
  }

  webFetch(url: string, options?: { signal?: AbortSignal }): Promise<WebFetchResult> {
    const provider = this.requireSearchProvider();
    const normalized = normalizeHttpUrl(url);
    if (!normalized) {
      throw new Error("url 必须是合法的 http/https 地址");
    }
    this.output.appendLine(`[web_fetch] provider=${provider.id} url=${normalized}`);
    return provider.fetch(normalized, options);
  }

  approve(request: ApprovalRequest): Promise<boolean> {
    return this.approvalHandler(request);
  }

  askUser(request: UserQuestionRequest): Promise<UserQuestionResponse> {
    return this.questionHandler(request);
  }

  private requireSearchProvider(): SearchProvider {
    if (!this.searchProvider) {
      throw new Error(
        "联网搜索未启用或未配置 API Key。请在设置中开启联网搜索，并填写 DeepSeek API Key（或复用已配置的模型 API Key）。",
      );
    }
    return this.searchProvider;
  }

  private requireRoot(): string {
    const root = this.workspaceRoot;
    if (!root) {
      throw new Error("当前没有打开工作区文件夹，无法执行文件或命令工具。");
    }
    return path.resolve(root);
  }

  private resolvePath(relativePath: string): string {
    const root = this.requireRoot();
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
}
