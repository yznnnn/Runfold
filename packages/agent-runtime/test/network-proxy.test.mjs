import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createModelFetch,
  describeProxyUrl,
  normalizeProxyUrl,
  resolveNetworkProxy,
} from "../src/network-proxy.ts";

test("createModelFetch 仅在有代理地址时返回代理 fetch", () => {
  assert.equal(createModelFetch(undefined), undefined);
  assert.equal(typeof createModelFetch("http://127.0.0.1:7890"), "function");
});

test("normalizeProxyUrl 补全 scheme 并拒绝非 HTTP 代理", () => {
  assert.equal(normalizeProxyUrl("127.0.0.1:7890"), "http://127.0.0.1:7890");
  assert.equal(normalizeProxyUrl(" http://127.0.0.1:7890 "), "http://127.0.0.1:7890");
  assert.equal(normalizeProxyUrl("HTTPS://proxy.example.com:8443"), "HTTPS://proxy.example.com:8443");
  assert.equal(normalizeProxyUrl("socks5://127.0.0.1:1080"), undefined);
  assert.equal(normalizeProxyUrl(""), undefined);
  assert.equal(normalizeProxyUrl(undefined), undefined);
});

test("resolveNetworkProxy 优先级：http.proxy 设置 > 环境变量 > 系统代理", () => {
  assert.equal(
    resolveNetworkProxy({
      httpProxySetting: "http://10.0.0.1:8080",
      env: { HTTPS_PROXY: "http://127.0.0.1:7890" },
      readWindowsProxy: () => "127.0.0.2:7890",
    }),
    "http://10.0.0.1:8080",
  );
  assert.equal(
    resolveNetworkProxy({
      env: { HTTPS_PROXY: "http://127.0.0.1:7890", HTTP_PROXY: "http://127.0.0.1:7891" },
      readWindowsProxy: () => "127.0.0.2:7890",
    }),
    "http://127.0.0.1:7890",
  );
  assert.equal(
    resolveNetworkProxy({
      env: { ALL_PROXY: "127.0.0.1:7890" },
      readWindowsProxy: () => "127.0.0.2:7890",
    }),
    "http://127.0.0.1:7890",
  );
  assert.equal(
    resolveNetworkProxy({
      env: {},
      readWindowsProxy: () => "127.0.0.2:7890",
    }),
    "http://127.0.0.2:7890",
  );
  assert.equal(
    resolveNetworkProxy({ httpProxySetting: "off", env: { HTTPS_PROXY: "http://127.0.0.1:7890" } }),
    undefined,
  );
  assert.equal(resolveNetworkProxy({ env: {}, readWindowsProxy: () => undefined }), undefined);
});

test("Windows ProxyServer 多协议格式优先取 https / http", () => {
  assert.equal(
    resolveNetworkProxy({
      env: {},
      readWindowsProxy: () => "http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:1080",
    }),
    "http://127.0.0.1:7891",
  );
  assert.equal(
    resolveNetworkProxy({
      env: {},
      readWindowsProxy: () => "http=127.0.0.1:7890;socks=127.0.0.1:1080",
    }),
    "http://127.0.0.1:7890",
  );
});

test("describeProxyUrl 隐藏代理凭据", () => {
  assert.equal(describeProxyUrl("http://user:secret@127.0.0.1:7890/"), "http://127.0.0.1:7890");
});
