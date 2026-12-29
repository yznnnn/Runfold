import test from "node:test";
import assert from "node:assert/strict";
import {
  isBlockedHost,
  isBlockedRequestUrl,
  validateBrowserUrl,
} from "../src/browser/security.ts";

test("validateBrowserUrl 允许 http/https 与本地地址", () => {
  assert.equal(validateBrowserUrl("http://127.0.0.1:3000/demo").hostname, "127.0.0.1");
  assert.equal(validateBrowserUrl("https://example.com/page").protocol, "https:");
  assert.equal(validateBrowserUrl("http://localhost:8099/").port, "8099");
  assert.equal(validateBrowserUrl("http://192.168.1.10:5173/").hostname, "192.168.1.10");
});

test("validateBrowserUrl 拒绝非 http/https 协议与非法地址", () => {
  for (const url of [
    "file:///C:/Windows/win.ini",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "chrome://settings",
    "not-a-url",
    "",
  ]) {
    assert.throws(() => validateBrowserUrl(url), /url|http|地址/);
  }
});

test("validateBrowserUrl 阻止云元数据与链路本地地址", () => {
  assert.throws(() => validateBrowserUrl("http://169.254.169.254/latest/meta-data"), /禁止访问/);
  assert.throws(() => validateBrowserUrl("http://metadata.google.internal/"), /禁止访问/);
  assert.throws(() => validateBrowserUrl("http://100.100.100.200/"), /禁止访问/);
  assert.throws(() => validateBrowserUrl("http://[fe80::1]/"), /禁止访问/);
});

test("isBlockedHost 与 isBlockedRequestUrl 覆盖请求拦截", () => {
  assert.equal(isBlockedHost("LOCALHOST"), false);
  assert.equal(isBlockedHost("169.254.1.1"), true);
  assert.equal(isBlockedRequestUrl("https://example.com/a.js"), false);
  assert.equal(isBlockedRequestUrl("http://169.254.169.254/"), true);
  assert.equal(isBlockedRequestUrl("ftp://example.com/"), true);
  assert.equal(isBlockedRequestUrl("invalid url"), true);
});
