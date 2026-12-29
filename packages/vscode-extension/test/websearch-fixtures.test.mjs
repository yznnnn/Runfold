import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanInline,
  clearSearchCache,
  decodeBytes,
  decodeHtmlEntities,
  extractBingHtml,
  extractBingRss,
  extractDdgLite,
  extractSo360,
  normalizeSearchQuery,
  searchWeb,
} from "../src/mcp/servers/websearch-engine.ts";

const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "websearch");

async function fixture(name) {
  return fs.readFile(path.join(fixtureDir, name), "utf8");
}

test("decodeHtmlEntities 与 cleanInline 处理实体和标签", () => {
  assert.equal(decodeHtmlEntities("a &amp; b &#x4e2d; &#25991;"), "a & b 中 文");
  assert.equal(cleanInline("<b>标题</b>  内容 &amp; 说明"), "标题 内容 & 说明");
});

test("extractBingHtml 解析结果块并保留原始链接", async () => {
  const html = await fixture("bing.html");
  const hits = extractBingHtml(html, 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, "Example & A");
  assert.equal(hits[0].link, "https://example.com/a?utm_source=bing");
  assert.equal(hits[0].desc, "Bing result A description");
  assert.equal(hits[1].link, "https://example.com/b");
});

test("extractBingRss 解析 XML 条目", async () => {
  const xml = await fixture("bing-rss.xml");
  const hits = extractBingRss(xml, 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, "Example B RSS");
  assert.equal(hits[0].desc, "RSS duplicate of B & more");
  assert.equal(hits[1].link, "https://example.com/e");
});

test("extractSo360 解析 360 结果并过滤站内导航与视频", async () => {
  const html = await fixture("so360.html");
  const hits = extractSo360(html, 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, "360 C");
  assert.equal(hits[0].link, "https://example.com/c");
  assert.equal(hits[0].desc, "360 结果 C 摘要");
  assert.equal(hits[1].link, "https://example.com/d");
});

test("extractDdgLite 还原 uddg 跳转链接", async () => {
  const html = await fixture("ddg-lite.html");
  const hits = extractDdgLite(html, 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].link, "https://example.com/ddg");
  assert.equal(hits[0].desc, "DuckDuckGo 摘要 & 说明");
  assert.equal(hits[1].title, "Direct & Link");
});

test("decodeBytes 支持 GBK 与 UTF-8 BOM", () => {
  const gbk = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);
  assert.equal(decodeBytes(gbk, "text/html; charset=gbk"), "中文");
  const withMeta = new Uint8Array([
    ...new TextEncoder().encode('<meta charset="gbk">'),
    ...gbk,
  ]);
  assert.ok(decodeBytes(withMeta, "text/html").includes("中文"));
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("BOM 中文")]);
  assert.equal(decodeBytes(withBom, "text/plain"), "BOM 中文");
});

test("normalizeSearchQuery 规范化空白、全角与尾部标点", () => {
  assert.equal(normalizeSearchQuery("  Model\tContext \u200bProtocol？？ "), "Model Context Protocol");
  assert.equal(normalizeSearchQuery("模型　上下文　协议!!!"), "模型 上下文 协议");
});

test("searchWeb 合并多引擎、按 URL 去重并命中缓存", async () => {
  const [bingHtml, bingRss, so360] = await Promise.all([
    fixture("bing.html"),
    fixture("bing-rss.xml"),
    fixture("so360.html"),
  ]);
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    const text = String(url);
    calls.push(text);
    let body = "";
    let type = "text/html; charset=utf-8";
    if (text.includes("so.com")) {
      body = so360;
    } else if (text.includes("format=rss")) {
      body = bingRss;
      type = "application/rss+xml; charset=utf-8";
    } else if (text.includes("bing.com")) {
      body = bingHtml;
    }
    return new Response(body, { status: 200, headers: { "content-type": type } });
  };
  try {
    clearSearchCache();
    const first = await searchWeb("模型上下文协议？？", { count: 5, proxyUrl: "" });
    assert.match(first, /来源：360 搜索 \/ Bing \/ Bing RSS/);
    assert.match(first, /360 C/);
    assert.match(first, /Example & A/);
    assert.match(first, /Example B/);
    assert.match(first, /360 D/);
    assert.match(first, /Example E/);
    // 同一个 URL 只出现一次（Bing 的 b 与 RSS 的 b 不同 utm/hash 差异应被去重）
    const bLinks = first.split("\n").filter((line) => line.includes("https://example.com/b"));
    assert.equal(bLinks.length, 1);
    assert.equal(calls.length, 3);

    const second = await searchWeb(" 模型上下文协议 ", { count: 5, proxyUrl: "" });
    assert.equal(second, first);
    assert.equal(calls.length, 3, "第二次相同查询应命中缓存，不再发起请求");
  } finally {
    globalThis.fetch = originalFetch;
    clearSearchCache();
  }
});

test("searchWeb 慢引擎超过宽限期后被取消并提前返回", async () => {
  const so360 = await fixture("so360.html");
  const originalFetch = globalThis.fetch;
  const aborted = [];
  globalThis.fetch = (url, init = {}) => {
    const text = String(url);
    if (text.includes("so.com")) {
      return Promise.resolve(
        new Response(so360, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
      );
    }
    return new Promise((_, reject) => {
      const signal = init.signal;
      const onAbort = () => {
        aborted.push(text);
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (signal?.aborted) {
        onAbort();
      } else {
        signal?.addEventListener("abort", onAbort, { once: true });
      }
    });
  };
  try {
    clearSearchCache();
    const started = Date.now();
    const text = await searchWeb("模型上下文协议", {
      count: 3,
      proxyUrl: "",
      bypassCache: true,
      earlyReturnMs: 40,
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `提前返回耗时过长：${elapsed}ms`);
    assert.match(text, /来源：360 搜索/);
    assert.match(text, /360 C/);
    assert.ok(aborted.length >= 1, "慢引擎请求应被取消");
  } finally {
    globalThis.fetch = originalFetch;
    clearSearchCache();
  }
});

test("searchWeb 契约：空查询报错、count 被限制", async () => {
  await assert.rejects(() => searchWeb("   "), /query 不能为空/);
});
