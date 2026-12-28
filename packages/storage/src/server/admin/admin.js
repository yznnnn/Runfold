(function () {
  "use strict";

  const TOKEN_KEY = "runfold.adminToken";
  const app = document.getElementById("app");
  const authArea = document.getElementById("auth-area");

  const state = {
    token: sessionStorage.getItem(TOKEN_KEY) || "",
    error: "",
    archive: null,
    speech: null,
    speechTimer: null,
    filter: { machineKey: "", workspaceKey: "", q: "" },
    replay: null,
    blobUrls: new Map(),
  };

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") el.className = value;
        else if (key === "style") el.setAttribute("style", value);
        else if (key.startsWith("on") && typeof value === "function") {
          el.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (key === "text") el.textContent = value;
        else el.setAttribute(key, value);
      }
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue;
      el.appendChild(typeof child === "string" || typeof child === "number"
        ? document.createTextNode(String(child))
        : child);
    }
    return el;
  }

  function fmtTime(ms) {
    if (!ms) return "—";
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return "—";
    return date.toLocaleString();
  }

  function fmtBytes(bytes) {
    if (!Number.isFinite(bytes)) return "—";
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
  }

  async function api(path, options = {}) {
    const headers = Object.assign({ Authorization: `Bearer ${state.token}` }, options.headers || {});
    let response;
    try {
      response = await fetch(path, Object.assign({}, options, { headers }));
    } catch (error) {
      throw new Error(`无法连接服务器：${error && error.message ? error.message : String(error)}`);
    }
    if (response.status === 401) {
      throw new Error("访问令牌无效或缺失（401），请重新输入");
    }
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const payload = await response.json();
        if (payload && payload.error && payload.error.message) message = payload.error.message;
      } catch (_) {
        // 响应不是 JSON
      }
      throw new Error(message);
    }
    return response;
  }

  function clearBlobUrls() {
    for (const url of state.blobUrls.values()) {
      URL.revokeObjectURL(url);
    }
    state.blobUrls.clear();
  }

  function renderAuthArea() {
    authArea.textContent = "";
    if (state.token) {
      authArea.appendChild(
        h("button", {
          text: "退出",
          onclick: () => {
            state.token = "";
            sessionStorage.removeItem(TOKEN_KEY);
            state.archive = null;
            state.replay = null;
            render();
          },
        }),
      );
    }
  }

  function renderLogin(message) {
    const input = h("input", {
      type: "password",
      placeholder: "访问令牌",
      autocomplete: "off",
    });
    const submit = () => {
      const token = input.value.trim();
      if (!token) return;
      state.token = token;
      sessionStorage.setItem(TOKEN_KEY, token);
      state.error = "";
      loadAll();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") submit();
    });
    app.appendChild(
      h(
        "div",
        { class: "panel" },
        h("div", { class: "panel-title", text: "输入服务器访问令牌" }),
        h(
          "div",
          { class: "muted", style: "margin-bottom:10px;line-height:1.6" },
          "令牌可在服务器本机 Runfold「设置 → 运行模式」中查看 / 复制；仅保存在当前浏览器会话（sessionStorage），不写入 Cookie。",
        ),
        message ? h("div", { class: "error-box", style: "margin-bottom:10px", text: message }) : null,
        h(
          "div",
          { class: "filters", style: "margin-bottom:0" },
          input,
          h("button", { class: "primary", text: "进入", onclick: submit, style: "flex:0 0 auto" }),
        ),
      ),
    );
  }

  function loadAll() {
    state.error = "";
    renderAuthArea();
    render();
    Promise.all([
      api("/api/v1/archive/sessions").then((res) => res.json()),
      api("/api/v1/resources/speech-model/status")
        .then((res) => res.json())
        .catch(() => null),
    ])
      .then(([archive, speech]) => {
        state.archive = archive;
        state.speech = speech;
        render();
        scheduleSpeechPoll();
      })
      .catch((error) => {
        state.error = error.message || String(error);
        render();
      });
  }

  function render() {
    app.textContent = "";
    if (!state.token) {
      renderLogin(state.error);
      return;
    }
    if (state.error) {
      const login = h("div", { class: "error-box", text: state.error });
      app.appendChild(login);
      if (/401/.test(state.error)) {
        state.token = "";
        sessionStorage.removeItem(TOKEN_KEY);
        renderAuthArea();
        render();
        return;
      }
    }
    if (!state.archive) {
      app.appendChild(h("div", { class: "panel muted", text: "正在加载归档数据…" }));
      return;
    }
    if (state.replay) {
      renderReplay();
      return;
    }
    renderArchive();
  }

  function renderArchive() {
    const archive = state.archive;
    const machines = archive.machines || [];
    const sessions = archive.sessions || [];
    const machineName = new Map(machines.map((m) => [m.machineKey, m.name]));
    const workspacePairs = new Map();
    for (const s of sessions) {
      workspacePairs.set(`${s.machineKey}/${s.workspaceKey}`, s);
    }
    const latest = sessions.reduce((max, s) => Math.max(max, s.updatedAt || 0), 0);

    app.appendChild(
      h(
        "div",
        { class: "stats" },
        statCard("机器数", machines.length),
        statCard("工作区数", workspacePairs.size),
        statCard("会话总数", sessions.length),
        statCard("最近更新", fmtTime(latest), true),
      ),
    );

    const speechHost = h("div", { id: "speech-card" });
    app.appendChild(speechHost);
    renderSpeechCard(speechHost);

    app.appendChild(
      h(
        "div",
        { class: "panel" },
        h("div", { class: "panel-title", text: `机器列表（${machines.length}）` }),
        machines.length === 0
          ? h("div", { class: "empty", text: "暂无机器注册记录" })
          : h(
              "div",
              { class: "table-wrap" },
              h(
                "table",
                null,
                h(
                  "thead",
                  null,
                  h("tr", null, h("th", { text: "名称" }), h("th", { text: "平台" }), h("th", { text: "最近在线" }), h("th", { text: "machineKey" })),
                ),
                h(
                  "tbody",
                  null,
                  machines.map((m) =>
                    h(
                      "tr",
                      null,
                      h("td", { text: m.name || m.machineKey }),
                      h("td", { text: m.platform || "—" }),
                      h("td", { text: fmtTime(m.lastSeenAt) }),
                      h("td", { class: "mono", text: m.machineKey }),
                    ),
                  ),
                ),
              ),
            ),
      ),
    );

    const filter = state.filter;
    const machineKeys = [...new Set([...machines.map((m) => m.machineKey), ...sessions.map((s) => s.machineKey)])];
    const workspaceKeys = [...new Set(sessions.filter((s) => !filter.machineKey || s.machineKey === filter.machineKey).map((s) => s.workspaceKey))];
    if (filter.machineKey && !machineKeys.includes(filter.machineKey)) filter.machineKey = "";
    if (filter.workspaceKey && !workspaceKeys.includes(filter.workspaceKey)) filter.workspaceKey = "";

    const filtered = sessions.filter((s) => {
      if (filter.machineKey && s.machineKey !== filter.machineKey) return false;
      if (filter.workspaceKey && s.workspaceKey !== filter.workspaceKey) return false;
      if (filter.q) {
        const q = filter.q.toLowerCase();
        const hay = `${s.title || ""} ${s.id} ${s.workspaceRoot || ""} ${s.workspaceKey} ${machineName.get(s.machineKey) || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const machineSelect = h(
      "select",
      { onchange: (event) => { filter.machineKey = event.target.value; render(); } },
      h("option", { value: "", text: "全部机器" }),
      machineKeys.map((key) =>
        h("option", { value: key, selected: filter.machineKey === key, text: `${machineName.get(key) || key}（${key}）` }),
      ),
    );
    const workspaceSelect = h(
      "select",
      { onchange: (event) => { filter.workspaceKey = event.target.value; render(); } },
      h("option", { value: "", text: "全部工作区" }),
      workspaceKeys.map((key) =>
        h("option", { value: key, selected: filter.workspaceKey === key, text: key }),
      ),
    );
    const searchInput = h("input", {
      type: "text",
      placeholder: "搜索标题 / 会话 ID / 工作区路径",
      value: filter.q,
      oninput: (event) => { filter.q = event.target.value; renderSessionRows(); },
    });

    const rowsHost = h("tbody");
    function renderSessionRows() {
      rowsHost.textContent = "";
      const list = sessions.filter((s) => {
        if (filter.machineKey && s.machineKey !== filter.machineKey) return false;
        if (filter.workspaceKey && s.workspaceKey !== filter.workspaceKey) return false;
        if (filter.q) {
          const q = filter.q.toLowerCase();
          const hay = `${s.title || ""} ${s.id} ${s.workspaceRoot || ""} ${s.workspaceKey} ${machineName.get(s.machineKey) || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (list.length === 0) {
        rowsHost.appendChild(
          h("tr", null, h("td", { colspan: "6", class: "empty", text: "没有匹配的会话" })),
        );
        return;
      }
      for (const session of list) {
        rowsHost.appendChild(
          h(
            "tr",
            { class: "session-row", onclick: () => openReplay(session) },
            h("td", { text: session.title || session.id }),
            h("td", { text: machineName.get(session.machineKey) || session.machineKey }),
            h(
              "td",
              null,
              h("div", { text: session.workspaceRoot || "—" }),
              h("div", { class: "mono muted", text: `${session.machineKey}/${session.workspaceKey}` }),
            ),
            h("td", { text: session.model || "—" }),
            h("td", { text: String(session.stepCount ?? 0) }),
            h("td", { text: fmtTime(session.updatedAt) }),
          ),
        );
      }
    }
    renderSessionRows();

    app.appendChild(
      h(
        "div",
        { class: "panel" },
        h("div", { class: "panel-title", text: `会话列表（${filtered.length}/${sessions.length}）` }),
        h("div", { class: "filters" }, machineSelect, workspaceSelect, searchInput),
        h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            null,
            h(
              "thead",
              null,
              h(
                "tr",
                null,
                h("th", { text: "标题" }),
                h("th", { text: "机器" }),
                h("th", { text: "工作区" }),
                h("th", { text: "模型" }),
                h("th", { text: "Step" }),
                h("th", { text: "更新时间" }),
              ),
            ),
            rowsHost,
          ),
        ),
      ),
    );
  }

  function statCard(label, value, small) {
    return h(
      "div",
      { class: "stat" },
      h("div", { class: "stat-label", text: label }),
      h("div", { class: `stat-value${small ? " small" : ""}`, text: String(value) }),
    );
  }

  function renderSpeechCard(host) {
    host.textContent = "";
    const speech = state.speech;
    const body = h("div", { class: "panel" });
    body.appendChild(h("div", { class: "panel-title", text: "语音模型（服务器）" }));
    if (!speech) {
      body.appendChild(h("div", { class: "muted", text: "服务器未提供语音模型状态接口" }));
      host.appendChild(body);
      return;
    }
    const installed = Boolean(speech.installed);
    const downloading = Boolean(speech.downloading);
    body.appendChild(
      h(
        "div",
        { style: "display:flex;align-items:center;gap:8px;flex-wrap:wrap" },
        h("span", { class: `badge${installed ? " ok" : ""}`, text: installed ? "已安装" : downloading ? "下载中" : "未安装" }),
        speech.ready && !installed ? h("span", { class: "muted", text: "（引擎未就绪）" }) : null,
        downloading
          ? h("span", {
              class: "muted",
              text: `${fmtBytes(speech.receivedBytes || 0)} / ${fmtBytes(speech.totalBytes || 0)}`,
            })
          : null,
        h(
          "button",
          {
            class: installed || downloading ? "" : "primary",
            disabled: downloading,
            text: downloading ? "正在下载…" : installed ? "重新下载到服务器" : "下载到服务器",
            style: "margin-left:auto",
            onclick: startSpeechDownload,
          },
        ),
      ),
    );
    if (downloading) {
      const percent = Math.min(100, Math.round(((speech.receivedBytes || 0) / Math.max(1, speech.totalBytes || 1)) * 100));
      const fill = h("div", { class: "progress-fill", style: `width:${percent}%` });
      body.appendChild(h("div", { class: "progress-track" }, fill));
      body.appendChild(h("div", { class: "muted", style: "margin-top:4px;font-size:12px", text: `${percent}%` }));
    }
    if (speech.error) {
      body.appendChild(h("div", { class: "error-box", style: "margin-top:8px", text: speech.error }));
    }
    body.appendChild(
      h("div", { class: "muted", style: "margin-top:8px;font-size:12px;line-height:1.6" },
        "下载到服务器数据目录的 resources/speech-models/sense-voice-int8/ 后，客户端在客户端模式下会优先从服务器获取模型文件并校验 sha256。",
      ),
    );
    host.appendChild(body);
  }

  async function startSpeechDownload() {
    try {
      state.speech = await (await api("/api/v1/resources/speech-model/download", { method: "POST" })).json();
      renderSpeechCard(document.getElementById("speech-card"));
      scheduleSpeechPoll();
    } catch (error) {
      state.speech = Object.assign({}, state.speech || {}, { error: error.message || String(error) });
      renderSpeechCard(document.getElementById("speech-card"));
    }
  }

  function scheduleSpeechPoll() {
    if (state.speechTimer) {
      clearTimeout(state.speechTimer);
      state.speechTimer = null;
    }
    if (!state.speech || !state.speech.downloading) return;
    state.speechTimer = setTimeout(async () => {
      state.speechTimer = null;
      try {
        state.speech = await (await api("/api/v1/resources/speech-model/status")).json();
      } catch (error) {
        state.speech = Object.assign({}, state.speech || {}, { error: error.message || String(error), downloading: false });
      }
      const host = document.getElementById("speech-card");
      if (host) renderSpeechCard(host);
      scheduleSpeechPoll();
    }, 1500);
  }

  function archiveSessionPath(session) {
    return `/api/v1/archive/sessions/${encodeURIComponent(session.machineKey)}/${encodeURIComponent(session.workspaceKey)}/${encodeURIComponent(session.id)}`;
  }

  async function assetUrl(session, asset) {
    const key = `${session.machineKey}/${session.workspaceKey}/${session.id}/${asset}`;
    if (state.blobUrls.has(key)) return state.blobUrls.get(key);
    const response = await api(`${archiveSessionPath(session)}/assets/${encodeURIComponent(asset)}`);
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    state.blobUrls.set(key, url);
    return url;
  }

  function openReplay(session) {
    clearBlobUrls();
    state.replay = { session, loading: true, error: "", text: "", records: [] };
    render();
    api(archiveSessionPath(session))
      .then((res) => res.text())
      .then((text) => {
        const records = [];
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            records.push(JSON.parse(trimmed));
          } catch (_) {
            // 忽略不完整尾行
          }
        }
        state.replay = { session, loading: false, error: "", text, records };
        render();
      })
      .catch((error) => {
        state.replay = { session, loading: false, error: error.message || String(error), text: "", records: [] };
        render();
      });
  }

  function imagesEl(session, images) {
    const wrap = h("div", { class: "event-images" });
    for (const image of images || []) {
      if (!image || !image.asset) continue;
      const img = h("img", { alt: image.name || image.asset, title: image.name || image.asset });
      img.addEventListener("click", () => showLightbox(img.src));
      wrap.appendChild(img);
      assetUrl(session, image.asset)
        .then((url) => { img.src = url; })
        .catch(() => { img.replaceWith(h("span", { class: "muted", text: `图片不可用：${image.asset}` })); });
    }
    return wrap.children.length > 0 ? wrap : null;
  }

  function showLightbox(src) {
    const box = h("div", { class: "lightbox" }, h("img", { src }));
    box.addEventListener("click", () => box.remove());
    document.body.appendChild(box);
  }

  function renderReplay() {
    const replay = state.replay;
    const session = replay.session;
    app.appendChild(
      h(
        "div",
        { class: "panel" },
        h(
          "div",
          { class: "replay-head" },
          h(
            "div",
            null,
            h("div", { style: "font-weight:600", text: session.title || session.id }),
            h("div", { class: "mono muted", text: `${session.machineKey}/${session.workspaceKey}/${session.id}` }),
            h("div", { class: "muted", style: "margin-top:4px", text: `工作区：${session.workspaceRoot || "—"} · 模型：${session.model || "—"} · 更新：${fmtTime(session.updatedAt)}` }),
          ),
          h(
            "div",
            { class: "row-actions", style: "margin-top:0" },
            h("button", { text: "返回列表", onclick: () => { state.replay = null; clearBlobUrls(); render(); } }),
            h("button", { text: "导出 JSONL", disabled: !replay.text, onclick: () => exportJsonl(replay) }),
            h("button", { text: "导出 HTML", disabled: !replay.text, class: "primary", onclick: () => exportHtml(replay) }),
          ),
        ),
      ),
    );
    if (replay.loading) {
      app.appendChild(h("div", { class: "panel muted", text: "正在加载会话日志…" }));
      return;
    }
    if (replay.error) {
      app.appendChild(h("div", { class: "error-box", text: replay.error }));
      return;
    }
    const container = h("div", { class: "panel" });
    app.appendChild(container);
    for (const record of replay.records) {
      const card = renderRecord(session, record);
      if (card) container.appendChild(card);
    }
    if (container.children.length === 0) {
      container.appendChild(h("div", { class: "empty", text: "会话日志为空" }));
    }
  }

  function renderRecord(session, record) {
    if (!record || typeof record !== "object") return null;
    if (record.type === "session") {
      return h(
        "div",
        { class: "event" },
        h("div", { class: "event-head" }, h("span", { class: "event-type", text: "会话头" }), h("span", { text: fmtTime(record.createdAt) })),
        h("div", { class: "event-text", text: `工作区：${record.workspaceRoot || ""} · schema v${record.schemaVersion ?? "?"}` }),
      );
    }
    if (record.type === "user") {
      return h(
        "div",
        { class: "event" },
        h("div", { class: "event-head" }, h("span", { class: "event-type", text: "用户" }), h("span", { text: fmtTime(record.ts) })),
        h("div", { class: "event-text", text: record.content || "" }),
        imagesEl(session, record.images),
      );
    }
    if (record.type === "step") {
      const parts = [];
      if (record.reasoning) {
        parts.push(h("div", { class: "muted", style: "margin-bottom:4px", text: "思考过程" }));
        parts.push(h("div", { class: "event-text", text: record.reasoning }));
      }
      if (record.content) {
        if (parts.length > 0) parts.push(h("div", { style: "height:6px" }));
        parts.push(h("div", { class: "event-text", text: record.content }));
      }
      if (parts.length === 0) parts.push(h("div", { class: "muted", text: "（本步无文本输出）" }));
      return h(
        "div",
        { class: "event" },
        h("div", { class: "event-head" }, h("span", { class: "event-type", text: `模型 Step #${record.index ?? 0}` }), h("span", { text: fmtTime(record.startedAt) })),
        parts,
      );
    }
    if (record.type === "tool_call") {
      const result = record.result;
      const resultText = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      return h(
        "div",
        { class: "event" },
        h(
          "div",
          { class: "event-head" },
          h("span", { class: "event-type", text: `工具调用 ${record.name || ""}` }),
          h("span", { class: `badge${record.status === "done" ? " ok" : ""}`, text: record.status === "done" ? "成功" : "失败" }),
          h("span", { text: fmtTime(record.endedAt || record.startedAt) }),
        ),
        h("div", { class: "muted", style: "font-size:12px", text: "参数" }),
        h("pre", { text: JSON.stringify(record.arguments ?? {}, null, 2) }),
        h("div", { class: "muted", style: "font-size:12px;margin-top:6px", text: "结果" }),
        h("pre", { text: resultText || "" }),
        imagesEl(session, record.images),
      );
    }
    if (record.type === "turn_end") {
      const meta = record.meta || {};
      return h(
        "div",
        { class: "event" },
        h(
          "div",
          { class: "event-head" },
          h("span", { class: "event-type", text: "轮次结束" }),
          h("span", { text: record.finishReason || "" }),
          h("span", { text: fmtTime(record.ts) }),
          meta.model ? h("span", { text: meta.model }) : null,
          typeof meta.elapsedMs === "number" ? h("span", { text: `${(meta.elapsedMs / 1000).toFixed(1)}s` }) : null,
        ),
        record.error ? h("div", { class: "event-text", style: "color:var(--danger)", text: record.error }) : null,
      );
    }
    return h(
      "div",
      { class: "event" },
      h("div", { class: "event-head" }, h("span", { class: "event-type", text: String(record.type || "未知记录") })),
      h("pre", { text: JSON.stringify(record, null, 2) }),
    );
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = h("a", { href: url, download: filename });
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function exportJsonl(replay) {
    const session = replay.session;
    downloadBlob(new Blob([replay.text], { type: "application/x-ndjson" }), `${session.id}.jsonl`);
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function blobToDataUrl(url) {
    const blob = await fetch(url).then((res) => res.blob());
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  async function exportHtml(replay) {
    const session = replay.session;
    const parts = [];
    parts.push(`<h2>${escapeHtml(session.title || session.id)}</h2>`);
    parts.push(`<p class="meta">机器：${escapeHtml(session.machineKey)} · 工作区：${escapeHtml(session.workspaceRoot || "—")} · 模型：${escapeHtml(session.model || "—")} · 更新：${escapeHtml(fmtTime(session.updatedAt))}</p>`);
    async function imgHtml(images) {
      if (!Array.isArray(images) || images.length === 0) return "";
      const items = [];
      for (const image of images) {
        if (!image || !image.asset) continue;
        try {
          const url = await assetUrl(session, image.asset);
          const dataUrl = await blobToDataUrl(url);
          items.push(`<img src="${dataUrl}" alt="${escapeHtml(image.name || image.asset)}" />`);
        } catch (_) {
          items.push(`<span class="meta">[图片不可用：${escapeHtml(image.asset)}]</span>`);
        }
      }
      return items.length > 0 ? `<div class="images">${items.join("")}</div>` : "";
    }
    for (const record of replay.records) {
      if (!record || typeof record !== "object") continue;
      if (record.type === "user") {
        parts.push(`<section class="user"><h3>用户 · ${escapeHtml(fmtTime(record.ts))}</h3><pre>${escapeHtml(record.content || "")}</pre>${await imgHtml(record.images)}</section>`);
      } else if (record.type === "step") {
        const reasoning = record.reasoning ? `<div class="reasoning"><h4>思考过程</h4><pre>${escapeHtml(record.reasoning)}</pre></div>` : "";
        const content = record.content ? `<pre>${escapeHtml(record.content)}</pre>` : "";
        parts.push(`<section class="step"><h3>模型 Step #${escapeHtml(record.index ?? 0)} · ${escapeHtml(fmtTime(record.startedAt))}</h3>${reasoning}${content}</section>`);
      } else if (record.type === "tool_call") {
        const resultText = typeof record.result === "string" ? record.result : JSON.stringify(record.result, null, 2);
        parts.push(`<section class="tool"><h3>工具调用 ${escapeHtml(record.name || "")} · ${record.status === "done" ? "成功" : "失败"}</h3><h4>参数</h4><pre>${escapeHtml(JSON.stringify(record.arguments ?? {}, null, 2))}</pre><h4>结果</h4><pre>${escapeHtml(resultText || "")}</pre>${await imgHtml(record.images)}</section>`);
      } else if (record.type === "turn_end") {
        const meta = record.meta || {};
        parts.push(`<section class="turn-end"><h3>轮次结束 · ${escapeHtml(record.finishReason || "")} · ${escapeHtml(fmtTime(record.ts))}</h3><p class="meta">${escapeHtml(meta.model || "")} ${typeof meta.elapsedMs === "number" ? `${(meta.elapsedMs / 1000).toFixed(1)}s` : ""}</p>${record.error ? `<pre class="error">${escapeHtml(record.error)}</pre>` : ""}</section>`);
      }
    }
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>${escapeHtml(session.title || session.id)}</title><style>
body{font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;max-width:920px;margin:24px auto;padding:0 16px;line-height:1.55;color:#1f2328}
h2{margin:0 0 6px}.meta{color:#667085;font-size:12px}section{border:1px solid #dce0e6;border-radius:8px;padding:10px 12px;margin:10px 0}
section.user{background:#f5f8ff}section.tool{background:#fafafa}h3{margin:0 0 6px;font-size:13px}h4{margin:8px 0 4px;font-size:12px;color:#667085}
pre{white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,Consolas,monospace;font-size:12px;margin:4px 0}
.images{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}.images img{max-width:240px;max-height:200px;border-radius:6px;border:1px solid #dce0e6}
pre.error{color:#b42318}</style></head><body>${parts.join("\n")}</body></html>`;
    downloadBlob(new Blob([html], { type: "text/html" }), `${session.id}.html`);
  }

  if (state.token) {
    loadAll();
  } else {
    render();
  }
})();
