import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "../../../..");
export const distRoot = path.join(repoRoot, "packages/vscode-extension/dist");
export const fixtureDir = path.join(here, "fixtures");
export const screenshotDir = process.env.OFFICE_E2E_SCREENSHOTS || "";

const require = createRequire(path.join(repoRoot, "packages/vscode-extension/package.json"));
const { chromium } = require("playwright-core");

const MIME = {
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".html": "text/html",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".xml": "application/xml",
  ".bin": "application/octet-stream",
};

function buildHtml(format, theme, fixture) {
  const bodyClass = theme ? ` class="vscode-${theme}"` : "";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>Office E2E Harness</title>
  <link rel="stylesheet" href="/office/vendor/docx-react-styles.css" />
  <link rel="stylesheet" href="/office/main.css" />
</head>
<body${bodyClass}>
  <div id="root" data-view="office" data-path="harness"></div>
  <script>
    window.__messages = [];
    window.__requests = [];
    let opened = false;
    window.acquireVsCodeApi = () => ({
      postMessage(msg) {
        window.__messages.push(msg);
        if (msg && msg.type === "office_ready" && !opened) {
          opened = true;
          fetch("/__sample/${fixture}")
            .then((r) => r.arrayBuffer())
            .then((buffer) => {
              const bytes = new Uint8Array(buffer);
              let binary = "";
              const chunk = 0x8000;
              for (let i = 0; i < bytes.length; i += chunk) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
              }
              window.postMessage(
                {
                  type: "office_open",
                  path: "${fixture}",
                  fileName: "${fixture}",
                  format: "${format}",
                  data: btoa(binary),
                  revision: 1,
                },
                "*",
              );
            });
        }
      },
      getState() { return null; },
      setState() {},
    });
  </script>
  <script type="importmap">__IMPORTMAP__</script>
  <script type="module" src="/office/main.js"></script>
</body>
</html>`;
}

function createServer() {
  const importMap = JSON.parse(
    fs.readFileSync(path.join(distRoot, "office/importmap.json"), "utf8"),
  );
  const rewritten = {};
  for (const [k, v] of Object.entries(importMap)) {
    rewritten[k] = "/" + v.replace(/^dist\//, "");
  }
  const importMapJson = JSON.stringify({ imports: rewritten }).replace(/</g, "\\u003c");
  const requested = [];
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      requested.push(url.pathname);
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === "/") {
        const format = url.searchParams.get("format") || "docx";
        const theme = url.searchParams.get("theme") || "";
        const fixture = url.searchParams.get("fixture") || `demo.${format}`;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(buildHtml(format, theme, fixture).replace("__IMPORTMAP__", importMapJson));
        return;
      }
      if (url.pathname.startsWith("/__sample/")) {
        const name = url.pathname.slice("/__sample/".length);
        const sample = path.join(fixtureDir, path.basename(name));
        if (!fs.existsSync(sample)) {
          res.writeHead(404);
          res.end("fixture not found");
          return;
        }
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(fs.readFileSync(sample));
        return;
      }
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const file = path.resolve(distRoot, rel);
      if (!file.startsWith(path.resolve(distRoot)) || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end("not found: " + rel);
        return;
      }
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" });
      res.end(fs.readFileSync(file));
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
  return { server, requested };
}

export async function startHarness() {
  if (!fs.existsSync(path.join(distRoot, "office/main.js"))) {
    throw new Error("缺少构建产物 packages/vscode-extension/dist/office/main.js，请先执行 pnpm run build");
  }
  const { server, requested } = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const browser = await chromium.launch({
    channel: process.env.OFFICE_TEST_BROWSER || "msedge",
    headless: true,
  });

  async function openFormat(format, options = {}) {
    const context = await browser.newContext({
      viewport: options.viewport || { width: 1280, height: 820 },
      colorScheme: options.theme === "dark" ? "dark" : "light",
    });
    const origin = `http://127.0.0.1:${port}`;
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const page = await context.newPage();
    const errors = [];
    const failedResponses = [];
    page.on("console", (m) => {
      const text = m.text();
      if (m.type() === "error") {
        const loc = m.location();
        const fromApp = /office|betteroffice|worker|wasm|importmap|vendor/i.test(text + loc.url);
        if (fromApp) errors.push(text);
      }
    });
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("response", (r) => {
      if (r.status() >= 400) failedResponses.push(`${r.status()} ${r.url()}`);
    });
    const params = new URLSearchParams({ format });
    if (options.theme) params.set("theme", options.theme);
    if (options.fixture) params.set("fixture", options.fixture);
    await page.goto(`${origin}/?${params.toString()}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => Boolean((window.__messages || []).some((m) => m.type === "office_state" && m.ready === true)),
      null,
      { timeout: 60000 },
    );
    await page.waitForTimeout(options.settleMs ?? 1600);
    return { context, page, errors, failedResponses };
  }

  return {
    port,
    requested,
    openFormat,
    async close() {
      await browser.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function readMenu(page) {
  return page.evaluate(() => {
    const menu = document.querySelector(".office-context-menu");
    if (!menu) return null;
    return {
      rect: menu.getBoundingClientRect().toJSON(),
      items: [...menu.querySelectorAll(".office-context-menu-item")].map((el) => ({
        label: el.querySelector(".office-context-menu-label")?.textContent?.trim() ?? "",
        disabled: el.getAttribute("aria-disabled") === "true",
        active: el.classList.contains("active"),
      })),
      separators: menu.querySelectorAll('[role="separator"]').length,
    };
  });
}

export async function menuLabels(page) {
  const info = await readMenu(page);
  return info ? info.items.map((item) => item.label).join("|") : null;
}

export async function clickMenuItem(page, label, options = {}) {
  const item = page.locator(".office-context-menu-item", {
    hasText: new RegExp(`^${label}$`),
  });
  if (options.force) {
    await item.click({ force: true });
  } else {
    await item.click();
  }
}

export async function contextMessages(page) {
  return page.evaluate(() => (window.__messages || []).filter((m) => m.type === "office_add_context"));
}

export async function dirtyCount(page) {
  return page.evaluate(() => (window.__messages || []).filter((m) => m.type === "office_dirty").length);
}

export async function saveMessages(page) {
  return page.evaluate(() => (window.__messages || []).filter((m) => m.type === "office_save"));
}

export async function officeState(page) {
  return page.evaluate(() => {
    const list = (window.__messages || []).filter((m) => m.type === "office_state");
    return list[list.length - 1] || null;
  });
}

export async function sendRpc(page, method, params) {
  return page.evaluate(
    ({ method, params }) => {
      const id = `test-${Math.random().toString(36).slice(2)}`;
      window.postMessage({ type: "office_rpc", id, method, params }, "*");
      return new Promise((resolve, reject) => {
        const started = Date.now();
        const timer = setInterval(() => {
          const hit = (window.__messages || []).find(
            (m) => m.type === "office_rpc_result" && m.id === id,
          );
          if (hit) {
            clearInterval(timer);
            resolve({ ok: hit.ok, result: hit.result, error: hit.error });
          } else if (Date.now() - started > 20000) {
            clearInterval(timer);
            reject(new Error(`RPC timeout: ${method}`));
          }
        }, 50);
      });
    },
    { method, params },
  );
}

export async function snap(page, name) {
  if (!screenshotDir) return;
  fs.mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({ path: path.join(screenshotDir, name) });
}
