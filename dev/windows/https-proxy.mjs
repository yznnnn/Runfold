import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

/**
 * 本地 HTTPS 入口反向代理：终结 TLS 后把 HTTP 与 WebSocket 转发给 code-server。
 * 原因：code-server 4.151 在 Windows 上启用 TLS 时会把 tls-proxy 管道作为句柄
 * 通过 IPC 传给扩展宿主，触发 write ENOTSUP，导致扩展宿主无法启动；
 * 由本代理终结 TLS、code-server 以明文 HTTP 监听 127.0.0.1 可规避该问题，
 * 同时浏览器仍获得 HTTPS 安全上下文（麦克风等 API 可用）。
 */

const host = process.env.CODE_SERVER_HOST || "0.0.0.0";
const port = Number(process.env.CODE_SERVER_PORT || 41880);
const internalPort = Number(process.env.CODE_SERVER_INTERNAL_PORT || 51880);
const certPath = process.env.CODE_SERVER_TLS_CERT;
const keyPath = process.env.CODE_SERVER_TLS_KEY;

if (!certPath || !keyPath) {
  console.error("[https-proxy] 缺少 CODE_SERVER_TLS_CERT / CODE_SERVER_TLS_KEY");
  process.exit(1);
}

const targetHost = "127.0.0.1";
const certPem = fs.readFileSync(certPath);
let certDer = certPem;
try {
  certDer = new crypto.X509Certificate(certPem).raw;
} catch {
  // 证书文件不是 PEM 时保持原样输出
}

const SETUP_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Runfold HTTPS 证书</title>
<style>
body{font-family:system-ui,"Segoe UI","Microsoft YaHei",sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:40px 16px}
.card{max-width:640px;margin:0 auto;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:28px}
h1{font-size:20px;margin:0 0 12px}
p{line-height:1.7;color:#cbd5e1;font-size:14px}
.btn{display:inline-block;margin:12px 0 18px;padding:10px 18px;border-radius:8px;background:#3b82f6;color:#fff;text-decoration:none;font-weight:600}
.btn:hover{background:#2563eb}
ol{padding-left:20px;color:#cbd5e1;font-size:13px;line-height:1.8}
code{background:#0f172a;padding:2px 5px;border-radius:4px}
.muted{font-size:12px;color:#94a3b8;margin-top:16px}
</style>
</head>
<body>
<div class="card">
<h1>Runfold 本地环境 HTTPS 证书</h1>
<p>浏览器需要信任本机自签名证书，才能注册 Webview Service Worker 并使用麦克风输入。点击下方按钮下载证书，然后按系统步骤安装为受信任根证书。</p>
<a class="btn" href="/__runfold/cert.cer" download="runfold-dev-cert.cer">下载证书</a>
<ol>
<li><strong>Windows：</strong>双击下载的 <code>runfold-dev-cert.cer</code> → 安装证书 → 当前用户 → 将所有的证书都放入下列存储 → 浏览选择「受信任的根证书颁发机构」→ 完成。</li>
<li><strong>macOS：</strong>双击证书导入「钥匙串访问」，在证书详情中将信任设置为「始终信任」。</li>
<li>完全关闭并重新打开浏览器，再访问本地址即可。</li>
</ol>
<p class="muted">证书名称 runfold-dev-cert.cer，仅用于本地/局域网测试环境。安装完成后也可在 Runfold 设置 → 模型 → 局域网 HTTPS 证书 中重新下载。</p>
</div>
</body>
</html>`;

const CERT_BANNER = `<link rel="stylesheet" href="/__runfold/cert-banner.css"><div id="runfold-cert-banner"><span>检测到当前浏览器尚未信任本地 HTTPS 证书</span><a data-runfold-cert href="/__runfold/cert.cer">下载证书</a><a data-runfold-steps href="/__runfold/setup">安装步骤</a></div><script src="/__runfold/cert-banner.js" defer></script>`;

const CERT_BANNER_CSS = `#runfold-cert-banner{position:fixed;right:16px;bottom:16px;z-index:2147483647;display:none;align-items:center;gap:10px;padding:10px 14px;border-radius:10px;background:#1e293b;color:#e2e8f0;font:13px/1.4 system-ui,'Microsoft YaHei',sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.45);border:1px solid #334155}
#runfold-cert-banner.visible{display:flex}
#runfold-cert-banner a[data-runfold-cert]{background:#3b82f6;color:#fff;text-decoration:none;padding:5px 10px;border-radius:6px;font-weight:600}
#runfold-cert-banner a[data-runfold-steps]{color:#93c5fd;text-decoration:none;font-size:12px}`;

const CERT_BANNER_SCRIPT = `(function () {
  var banner = document.getElementById("runfold-cert-banner");
  if (!banner) return;
  var link = banner.querySelector("a[data-runfold-cert]");
  if (link) {
    link.addEventListener("click", function () {
      banner.classList.remove("visible");
    });
  }
  if (!("serviceWorker" in navigator)) {
    banner.classList.add("visible");
    return;
  }
  // 通过注册探测用 Service Worker 判断浏览器是否信任当前 HTTPS 证书：
  // 证书不受信任时注册会因 SSL 错误失败，显示证书下载横幅；受信任则保持隐藏并清理探测注册。
  navigator.serviceWorker
    .register("/__runfold/sw.js", { scope: "/__runfold/" })
    .then(function (registration) {
      return registration.unregister();
    })
    .catch(function () {
      banner.classList.add("visible");
    });
})();`;

const PROBE_SW = `self.addEventListener("install", function () {
  self.skipWaiting();
});`;

function decodeBody(body, encoding) {
  try {
    if (encoding === "gzip") {
      return zlib.gunzipSync(body);
    }
    if (encoding === "deflate") {
      return zlib.inflateSync(body);
    }
    if (encoding === "br") {
      return zlib.brotliDecompressSync(body);
    }
  } catch {
    // 解压失败时按原样返回
  }
  return body;
}

const server = https.createServer(
  { cert: certPem, key: fs.readFileSync(keyPath) },
  (req, res) => {
    const pathname = (req.url || "/").split("?")[0];
    if (pathname === "/__runfold/cert.cer") {
      res.writeHead(200, {
        "Content-Type": "application/x-x509-ca-cert",
        "Content-Disposition": 'attachment; filename="runfold-dev-cert.cer"',
        "Content-Length": certDer.length,
        "Cache-Control": "no-store",
      });
      res.end(certDer);
      return;
    }
    if (pathname === "/__runfold/cert-banner.js") {
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(CERT_BANNER_SCRIPT);
      return;
    }
    if (pathname === "/__runfold/cert-banner.css") {
      res.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(CERT_BANNER_CSS);
      return;
    }
    if (pathname === "/__runfold/sw.js") {
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(PROBE_SW);
      return;
    }
    if (pathname === "/__runfold/setup") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(SETUP_HTML);
      return;
    }
    const injectBanner = pathname === "/" || pathname === "/login";
    const headers = { ...req.headers, "x-forwarded-proto": "https" };
    if (injectBanner) {
      // 只在主文档请求上关闭压缩，便于注入证书下载横幅；静态资源保持原有压缩
      headers["accept-encoding"] = "identity";
    }
    const upstream = http.request(
      {
        host: targetHost,
        port: internalPort,
        method: req.method,
        path: req.url,
        headers,
      },
      (upstreamRes) => {
        const responseHeaders = { ...upstreamRes.headers };
        // code-server 在 Windows 上用 path.endsWith("/serviceWorker.js") 判断是否加
        // Service-Worker-Allowed 头，路径分隔符为反斜杠导致漏加，Webview 的 Service Worker
        // 无法注册（进而 Webview 内 Worker 跨域失败）。在代理层补齐该响应头。
        if (pathname.endsWith("/serviceWorker.js")) {
          responseHeaders["service-worker-allowed"] = "/";
        }
        if (!injectBanner) {
          res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
          upstreamRes.pipe(res);
          return;
        }
        const chunks = [];
        upstreamRes.on("data", (chunk) => chunks.push(chunk));
        upstreamRes.on("end", () => {
          const contentType = String(upstreamRes.headers["content-type"] || "");
          const encoding = String(upstreamRes.headers["content-encoding"] || "").toLowerCase();
          let body = decodeBody(Buffer.concat(chunks), encoding);
          delete responseHeaders["content-encoding"];
          delete responseHeaders["transfer-encoding"];
          const status = upstreamRes.statusCode || 502;
          if (status < 300 && contentType.includes("text/html")) {
            let html = body.toString("utf8");
            html = /<\/body>/i.test(html)
              ? html.replace(/<\/body>/i, `${CERT_BANNER}</body>`)
              : `${html}${CERT_BANNER}`;
            body = Buffer.from(html, "utf8");
            responseHeaders["cache-control"] = "no-store";
          }
          responseHeaders["content-length"] = String(body.length);
          res.writeHead(status, responseHeaders);
          res.end(body);
        });
      },
    );
    upstream.on("error", (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      }
      res.end(`code-server 尚未就绪：${error.message}`);
    });
    req.pipe(upstream);
  },
);

server.on("upgrade", (req, socket, head) => {
  const upstream = net.connect(internalPort, targetHost, () => {
    let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      raw += `${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}\r\n`;
    }
    raw += "\r\n";
    upstream.write(raw);
    if (head?.length) {
      upstream.write(head);
    }
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});

server.on("error", (error) => {
  console.error(`[https-proxy] 监听 ${host}:${port} 失败：${error.message}`);
  process.exit(1);
});

server.listen(port, host, () => {
  console.log(`[https-proxy] https://${host}:${port} -> http://${targetHost}:${internalPort}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
