/**
 * VS Code Webview 的扩展资源位于跨域的 *.vscode-cdn.net 域名下（由 Webview 的 Service Worker 代理），
 * 而 Worker 构造函数要求脚本 URL 与页面同源；并且 Blob Worker 不受 Service Worker 控制，
 * 无法直接 import 跨域脚本或 fetch 跨域资源。
 *
 * 因此这里在页面（受 SW 控制，可正常读取资源）中预先获取 Worker 脚本与它引用的 WASM，
 * 把脚本里的 `new URL("./generated/xxx.wasm", import.meta.url)` 替换为主线程创建的 blob URL，
 * 再用同源 blob 模块 Worker 执行改写后的脚本；启动期间到达的消息先缓存，脚本就绪后按序重放。
 * 同时通过 MessageChannel 为 Worker 提供 fetch 桥：Worker 内的跨域 fetch（例如字体分片）
 * 转发到主线程执行，避免请求无法被 Service Worker 解析而卡住。
 */
const NativeWorker = window.Worker;

if (typeof NativeWorker === "function") {
  const BOOTSTRAP_SOURCE = `
    var origFetch = typeof self.fetch === "function" ? self.fetch.bind(self) : null;
    var bridgePort = null;
    var bridgeId = 0;
    var bridgePending = new Map();
    self.fetch = function (input, init) {
      var url = "";
      try {
        url = typeof input === "string" ? input : input && typeof input.url === "string" ? input.url : String(input);
      } catch (e) {
        url = "";
      }
      if (!bridgePort || !origFetch || /^(blob:|data:|about:)/.test(url)) {
        return origFetch ? origFetch(input, init) : Promise.reject(new Error("fetch unavailable"));
      }
      var headers = init && init.headers;
      var headerPairs = null;
      if (headers) {
        try {
          headerPairs = headers instanceof Headers ? Array.from(headers.entries()) : Array.isArray(headers) ? headers : Object.entries(headers);
        } catch (e) {
          headerPairs = null;
        }
      }
      var method = (init && init.method) || (input && input.method) || "GET";
      return new Promise(function (resolve, reject) {
        var id = ++bridgeId;
        bridgePending.set(id, { resolve: resolve, reject: reject });
        try {
          bridgePort.postMessage({ id: id, url: url, method: method, headers: headerPairs });
        } catch (err) {
          bridgePending.delete(id);
          reject(err);
        }
      });
    };
    var ready = false;
    var pending = [];
    self.addEventListener("message", function boot(ev) {
      if (!ready) {
        if (ev.data && typeof ev.data === "object" && ev.data.__runfoldWorkerSource) {
          bridgePort = ev.data.__runfoldPort || null;
          if (bridgePort) {
            bridgePort.onmessage = function (portEvent) {
              var m = portEvent.data;
              var waiter = bridgePending.get(m.id);
              if (!waiter) return;
              bridgePending.delete(m.id);
              if (m.error) {
                waiter.reject(new TypeError("Failed to fetch: " + m.error));
                return;
              }
              waiter.resolve(new Response(m.body, {
                status: m.status,
                statusText: m.statusText || "",
                headers: m.headers || [],
              }));
            };
          }
          var sourceUrl = ev.data.__runfoldWorkerSource;
          import(sourceUrl).then(function () {
            ready = true;
            var queue = pending.splice(0);
            for (var i = 0; i < queue.length; i += 1) {
              self.dispatchEvent(new MessageEvent("message", { data: queue[i].data, ports: queue[i].ports }));
            }
          }).catch(function (err) {
            setTimeout(function () { throw err; }, 0);
          });
          return;
        }
        pending.push({ data: ev.data, ports: ev.ports ? Array.from(ev.ports) : [] });
      }
    });
  `;

  const bootstrapUrl = URL.createObjectURL(new Blob([BOOTSTRAP_SOURCE], { type: "text/javascript" }));
  const sourceCache = new Map<string, Promise<string>>();
  const wasmBlobCache = new Map<string, Promise<string>>();

  const isSameOrigin = (url: string): boolean => {
    try {
      return new URL(url, window.location.href).origin === window.location.origin;
    } catch {
      return true;
    }
  };

  const fetchWasmBlobUrl = (url: string): Promise<string> => {
    let pending = wasmBlobCache.get(url);
    if (!pending) {
      pending = fetch(url)
        .then((response) => {
          if (!response.ok) {
            throw new Error(`加载 WASM 失败：${response.status} ${url}`);
          }
          return response.arrayBuffer();
        })
        .then((buffer) => URL.createObjectURL(new Blob([buffer], { type: "application/wasm" })))
        .catch((error) => {
          wasmBlobCache.delete(url);
          throw error;
        });
      wasmBlobCache.set(url, pending);
    }
    return pending;
  };

  const buildPatchedWorkerUrl = (scriptUrl: string): Promise<string> => {
    let pending = sourceCache.get(scriptUrl);
    if (!pending) {
      pending = (async () => {
        const response = await fetch(scriptUrl);
        if (!response.ok) {
          throw new Error(`加载 Worker 脚本失败：${response.status} ${scriptUrl}`);
        }
        let source = await response.text();
        const refs = new Set<string>();
        const pattern = /new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
        for (const match of source.matchAll(pattern)) {
          refs.add(match[1]);
        }
        const replacements = await Promise.all(
          [...refs].map(async (relative) => {
            const absolute = new URL(relative, scriptUrl).toString();
            return [relative, await fetchWasmBlobUrl(absolute)] as const;
          }),
        );
        for (const [relative, blobUrl] of replacements) {
          source = source.split(`"${relative}"`).join(`"${blobUrl}"`);
          source = source.split(`'${relative}'`).join(`'${blobUrl}'`);
        }
        return URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      })().catch((error) => {
        sourceCache.delete(scriptUrl);
        throw error;
      });
      sourceCache.set(scriptUrl, pending);
    }
    return pending;
  };

  function WebviewWorker(this: unknown, scriptURL: string | URL, options?: WorkerOptions): Worker {
    const url = typeof scriptURL === "string" ? scriptURL : scriptURL.href;
    if (url.startsWith("blob:") || url.startsWith("data:") || isSameOrigin(url)) {
      return new NativeWorker(scriptURL, options);
    }
    const absolute = new URL(url, window.location.href).toString();
    const worker = new NativeWorker(bootstrapUrl, options);
    const channel = new MessageChannel();
    channel.port1.onmessage = (event: MessageEvent) => {
      const message = event.data as {
        id: number;
        url: string;
        method?: string;
        headers?: Array<[string, string]> | null;
      };
      const reply = (payload: unknown, transfer?: Transferable[]) => {
        channel.port1.postMessage(payload, transfer ?? []);
      };
      fetch(message.url, {
        method: message.method || "GET",
        ...(message.headers && message.headers.length > 0 ? { headers: message.headers } : {}),
      })
        .then(async (response) => {
          const body = await response.arrayBuffer();
          reply(
            {
              id: message.id,
              status: response.status,
              statusText: response.statusText,
              headers: [...response.headers.entries()],
              body,
            },
            [body],
          );
        })
        .catch((error) => {
          reply({ id: message.id, error: error instanceof Error ? error.message : String(error) });
        });
    };
    void buildPatchedWorkerUrl(absolute)
      .then((sourceUrl) => {
        worker.postMessage(
          { __runfoldWorkerSource: sourceUrl, __runfoldPort: channel.port2 },
          [channel.port2],
        );
      })
      .catch((error) => {
        console.error("[office-worker] 初始化失败", absolute, error);
        worker.terminate();
      });
    return worker;
  }

  WebviewWorker.prototype = NativeWorker.prototype;

  Object.defineProperty(window, "Worker", {
    value: WebviewWorker,
    configurable: true,
    writable: true,
  });
}
