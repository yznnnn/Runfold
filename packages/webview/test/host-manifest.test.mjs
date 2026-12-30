import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OFFICE_IMPORTMAP_FILE,
  WEBVIEW_BUNDLES,
  buildWebviewMountSpec,
  isWebviewMountView,
  renderWebviewDocument,
} from "../src/index.ts";
import { getHostChannel, setHostChannel } from "../src/channel.ts";
import { vscode } from "../src/vscodeApi.ts";

test("webview 根入口与通道模块可在无 DOM / 无 acquireVsCodeApi 的纯 Node 环境加载", () => {
  assert.equal(typeof window, "undefined");
  assert.equal(isWebviewMountView("session"), true);
  assert.equal(isWebviewMountView("agent-core"), false);
  assert.throws(() => getHostChannel(), /宿主未注入 Webview 通信通道/);
});

test("buildWebviewMountSpec 按视图声明资源、CSP 与 importmap", () => {
  const session = buildWebviewMountSpec("session", { cspSource: "vscode-webview://test" });
  assert.equal(session.title, "Runfold");
  assert.deepEqual(session.styles, ["katex.min.css", "webview.css"]);
  assert.deepEqual(session.scripts, [{ file: WEBVIEW_BUNDLES.main }]);
  assert.deepEqual(session.csp["script-src"], ["'wasm-unsafe-eval'", "vscode-webview://test"]);

  const office = buildWebviewMountSpec("office", {
    cspSource: "https://host.example",
    data: { path: "demo.docx" },
    importMap: { react: "office/vendor/react-all.mjs" },
  });
  assert.equal(office.importMap?.react, "office/vendor/react-all.mjs");
  assert.equal(OFFICE_IMPORTMAP_FILE, "office/importmap.json");
  assert.equal(WEBVIEW_BUNDLES.office, "office/main.js");
});

test("renderWebviewDocument 生成资源 URL、CSP、nonce 桥接脚本与 importmap", () => {
  const spec = buildWebviewMountSpec("office", {
    cspSource: "https://host.example",
    data: { path: "a&b.docx" },
    importMap: { react: "office/vendor/react-all.mjs" },
  });
  const html = renderWebviewDocument(spec, {
    nonce: "nonce-1",
    cspSource: "https://host.example",
    assetUrl: (file) => `https://cdn.example/${file}`,
  });
  assert.match(html, /src="https:\/\/cdn\.example\/office\/main\.js"/);
  assert.match(html, /href="https:\/\/cdn\.example\/office\/main\.css"/);
  assert.match(html, /window\.__runfoldChannel = acquireVsCodeApi\(\);/);
  assert.match(html, /data-path="a&amp;b\.docx"/);
  assert.match(html, /"react":"https:\/\/cdn\.example\/office\/vendor\/react-all\.mjs"/);
  assert.match(html, /script-src 'nonce-nonce-1'/);
});

test("UiChannel 支持宿主显式注入并驱动 vscodeApi，不依赖顶层全局函数", () => {
  const sent = [];
  let savedState;
  try {
    setHostChannel({
      postMessage: (message) => sent.push(message),
      getState: () => savedState,
      setState: (state) => {
        savedState = state;
      },
    });
    vscode.postMessage({ type: "create_new_session" });
    vscode.setState({ sessionId: "s1" });
    assert.equal(sent.length, 1);
    assert.deepEqual(vscode.getState(), { sessionId: "s1" });
  } finally {
    setHostChannel(undefined);
  }
});
