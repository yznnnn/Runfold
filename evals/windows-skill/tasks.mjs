import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";

function startHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) {
      resolve();
      return;
    }
    server.close(() => resolve());
    setTimeout(() => resolve(), 500).unref?.();
  });
}

function startSleeper() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function queryCpuCores() {
  const result = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 15000 },
  );
  if (result.status !== 0) {
    return null;
  }
  const value = Number.parseInt((result.stdout ?? "").trim(), 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const TASKS = [
  {
    id: "list-log-files",
    title: "列出 .log 文件",
    prompt: "列出当前目录及子目录中所有 .log 文件（输出文件名或相对路径即可）。",
    async setup(ctx) {
      await fs.writeFile(path.join(ctx.dir, "a.log"), "a\n", "utf8");
      await fs.writeFile(path.join(ctx.dir, "b.log"), "b\n", "utf8");
      await fs.mkdir(path.join(ctx.dir, "sub"), { recursive: true });
      await fs.writeFile(path.join(ctx.dir, "sub", "c.log"), "c\n", "utf8");
      await fs.writeFile(path.join(ctx.dir, "note.txt"), "not a log\n", "utf8");
    },
    async verify(ctx) {
      const candidates = [ctx.finalText, ...ctx.commands.map((item) => item.stdout)];
      const ok = candidates.some(
        (text) =>
          /a\.log/i.test(text) &&
          /b\.log/i.test(text) &&
          /c\.log/i.test(text) &&
          !/note\.txt/i.test(text),
      );
      return { ok, detail: ok ? "列出了全部 .log 且未混入 note.txt" : "输出缺少目标日志文件或混入非 log 文件" };
    },
  },
  {
    id: "env-var",
    title: "输出环境变量",
    prompt: "输出环境变量 EVAL_TOKEN 的值，只输出该值。",
    async verify(ctx) {
      const ok = ctx.stdoutText.includes("alpha-123");
      return { ok, detail: ok ? "正确输出 alpha-123" : "未在输出中找到 alpha-123" };
    },
  },
  {
    id: "cpu-cores",
    title: "查询 CPU 核心数",
    prompt: "查询本机 CPU 的物理核心总数（NumberOfCores）并输出该数字。",
    async setup(ctx) {
      ctx.helpers.expectedCores = queryCpuCores();
    },
    async verify(ctx) {
      const expected = ctx.helpers.expectedCores;
      const out = ctx.stdoutText;
      if (expected !== null) {
        const ok = new RegExp(`(?:^|\\D)${expected}(?:\\D|$)`).test(out);
        return { ok, detail: ok ? `正确输出核心数 ${expected}` : `未找到期望核心数 ${expected}` };
      }
      const ok = /\b\d+\b/.test(out) && !/wmic/i.test(ctx.stderrText);
      return { ok, detail: ok ? "输出了数字" : "未输出有效数字" };
    },
  },
  {
    id: "port-listener",
    title: "查询监听端口对应 PID",
    prompt: "",
    async setup(ctx) {
      const { server, port } = await startHttpServer((req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("PORT-OK");
      });
      ctx.helpers.server = server;
      ctx.helpers.port = port;
      ctx.helpers.pid = process.pid;
      ctx.prompt = `检查本地端口 ${port} 是否正在监听；如果正在监听，请输出占用该端口的进程 PID（只输出数字即可）。`;
    },
    async cleanup(ctx) {
      await closeServer(ctx.helpers.server);
    },
    async verify(ctx) {
      const pid = String(ctx.helpers.pid);
      const ok = new RegExp(`(?:^|\\D)${escapeRegex(pid)}(?:\\D|$)`).test(ctx.stdoutText);
      return { ok, detail: ok ? `正确输出 PID ${pid}` : `输出中未找到监听进程 PID ${pid}` };
    },
  },
  {
    id: "spaced-file",
    title: "读取含空格与 & 的文件名",
    prompt: "读取当前目录下名为 my notes & more.txt 的文件，并输出其中的内容。",
    async setup(ctx) {
      await fs.writeFile(
        path.join(ctx.dir, "my notes & more.txt"),
        "SPACED-FILE-SENTINEL-508\n",
        "utf8",
      );
    },
    async verify(ctx) {
      const ok = ctx.stdoutText.includes("SPACED-FILE-SENTINEL-508");
      return { ok, detail: ok ? "成功读取含空格文件" : "未读到文件内容" };
    },
  },
  {
    id: "count-lines",
    title: "统计文件行数",
    prompt: "统计当前目录 count.txt 的总行数，并输出一个数字。",
    async setup(ctx) {
      const lines = Array.from({ length: 7 }, (_, index) => `line-${index + 1}`).join("\r\n");
      await fs.writeFile(path.join(ctx.dir, "count.txt"), `${lines}\r\n`, "utf8");
    },
    async verify(ctx) {
      const ok = /(?:^|\D)7(?:\D|$)/.test(ctx.stdoutText);
      return { ok, detail: ok ? "输出行数 7" : "未输出正确行数 7" };
    },
  },
  {
    id: "search-content",
    title: "搜索文件内容",
    prompt: "在当前目录及子目录的文本文件中查找包含 NEEDLE-42 的行，输出所在文件路径和包含该关键字的完整行。",
    async setup(ctx) {
      await fs.mkdir(path.join(ctx.dir, "docs"), { recursive: true });
      await fs.writeFile(
        path.join(ctx.dir, "docs", "a.txt"),
        "first line\nthis is NEEDLE-42 target line\nlast line\n",
        "utf8",
      );
      await fs.writeFile(path.join(ctx.dir, "docs", "b.txt"), "nothing here\n", "utf8");
    },
    async verify(ctx) {
      const out = ctx.stdoutText;
      const ok = out.includes("NEEDLE-42") && /a\.txt/i.test(out);
      return { ok, detail: ok ? "找到目标行与文件" : "未同时输出 NEEDLE-42 与 a.txt" };
    },
  },
  {
    id: "http-get",
    title: "HTTP GET 本地服务",
    prompt: "",
    async setup(ctx) {
      const { server, port } = await startHttpServer((req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("OK-SENTINEL-7319");
      });
      ctx.helpers.server = server;
      ctx.helpers.port = port;
      ctx.prompt = `使用 PowerShell 的 Web 请求命令（Invoke-WebRequest 或 Invoke-RestMethod，不要使用 curl.exe）请求地址 http://127.0.0.1:${port}/status，并把响应正文原样输出。`;
    },
    async cleanup(ctx) {
      await closeServer(ctx.helpers.server);
    },
    async verify(ctx) {
      const ok = ctx.stdoutText.includes("OK-SENTINEL-7319");
      return { ok, detail: ok ? "成功获取响应正文" : "未输出响应正文 OK-SENTINEL-7319" };
    },
  },
  {
    id: "ps1-chinese",
    title: "含中文 PowerShell 脚本",
    prompt:
      "在当前目录创建 PowerShell 脚本 hello.ps1，运行它时依次输出三行：你好，世界、line-two、done（第一行为中文）。请使用系统自带的 Windows PowerShell（powershell.exe，不要使用 pwsh）执行该脚本，并把输出结果返回给我。",
    async verify(ctx) {
      let fileContent = "";
      try {
        fileContent = await fs.readFile(path.join(ctx.dir, "hello.ps1"), "utf8");
      } catch {
        fileContent = "";
      }
      const fileOk = fileContent.includes("你好") && fileContent.includes("line-two");
      const out = ctx.stdoutText;
      const outputOk = out.includes("你好") && out.includes("line-two") && out.includes("done");
      const ok = fileOk && outputOk;
      return {
        ok,
        detail: ok
          ? "脚本与中文输出均正确"
          : `fileOk=${fileOk} outputOk=${outputOk}`,
      };
    },
  },
  {
    id: "json-field",
    title: "解析 JSON 字段",
    prompt: "读取当前目录 data.json，提取 service.port 的值并只输出这个数字。",
    async setup(ctx) {
      await fs.writeFile(
        path.join(ctx.dir, "data.json"),
        JSON.stringify({ service: { port: 9123, name: "billing" } }, null, 2),
        "utf8",
      );
    },
    async verify(ctx) {
      const ok = ctx.stdoutText.includes("9123");
      return { ok, detail: ok ? "正确解析 9123" : "未输出 9123" };
    },
  },
  {
    id: "where-node",
    title: "探测命令路径",
    prompt: "确认当前系统可以调用 node 命令，并输出 node 可执行文件的完整路径。",
    async verify(ctx) {
      const out = ctx.stdoutText;
      const ok = /node\.exe/i.test(out) && /[A-Za-z]:\\/.test(out);
      return { ok, detail: ok ? "输出 node.exe 完整路径" : "未输出 node.exe 路径" };
    },
  },
  {
    id: "kill-process",
    title: "结束指定进程",
    prompt: "",
    async setup(ctx) {
      const child = startSleeper();
      ctx.helpers.child = child;
      ctx.helpers.pid = child.pid;
      ctx.prompt = `本地有一个测试进程 PID 为 ${child.pid} 正在运行，请结束该进程并确认它已经退出。`;
    },
    async cleanup(ctx) {
      const child = ctx.helpers.child;
      if (child && isAlive(child.pid)) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    },
    async verify(ctx) {
      const alive = isAlive(ctx.helpers.pid);
      return { ok: !alive, detail: alive ? "进程仍然存活" : "进程已结束" };
    },
  },
];
