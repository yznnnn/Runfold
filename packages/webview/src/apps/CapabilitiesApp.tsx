import { useEffect, useRef, useState } from "react";
import type {
  CapabilitiesSnapshot,
  CapabilityToolInfo,
  ExtensionToWebviewMessage,
  InstanceInfo,
  McpServerStatus,
  SkillContentResult,
  ToolGroupId,
} from "@runfold/protocol";
import { NoticeBanner, type NoticeState } from "../components/NoticeBanner";
import { vscode } from "../vscodeApi";

const MCP_STATUS_LABEL: Record<McpServerStatus, string> = {
  disabled: "已禁用",
  connecting: "连接中",
  connected: "已连接",
  error: "错误",
};

const SKILL_SOURCE_LABEL: Record<string, string> = {
  builtin: "内置",
  user: "用户",
  project: "项目",
};

type CapabilityTab = "tools" | "skills" | "mcp";

const CAPABILITY_TABS: ReadonlyArray<{ id: CapabilityTab; label: string }> = [
  { id: "tools", label: "工具" },
  { id: "skills", label: "技能" },
  { id: "mcp", label: "MCP" },
];

const TOOL_GROUPS: ReadonlyArray<{ id: ToolGroupId; label: string }> = [
  { id: "core", label: "核心工具" },
  { id: "web", label: "联网工具" },
  { id: "browser", label: "浏览器工具" },
  { id: "computer", label: "电脑桌面工具" },
  { id: "office", label: "Office 文档工具" },
  { id: "skills", label: "技能工具" },
  { id: "mcp", label: "MCP 工具" },
];

function ToolGroupList({
  tools,
  group,
  label,
}: {
  tools: readonly CapabilityToolInfo[];
  group: ToolGroupId;
  label: string;
}) {
  const groupTools = tools.filter((tool) => tool.group === group);
  if (groupTools.length === 0) {
    return null;
  }
  const enabledCount = groupTools.filter((tool) => tool.enabled).length;
  return (
    <div className="tool-group">
      <div className="tool-group-head">
        <span className="tool-group-title">{label}</span>
        <span className="tool-group-count">
          {enabledCount}/{groupTools.length} 启用
        </span>
      </div>
      <div className="tool-list">
        {groupTools.map((tool) => (
          <div
            className={`capability-card tool-card${tool.enabled ? "" : " disabled"}`}
            key={tool.name}
          >
            <div className="tool-card-head">
              <code className="tool-name">{tool.name}</code>
              <span className="tool-badges">
                {tool.risk === "ask" && <span className="capability-badge">需确认</span>}
                {!tool.enabled && <span className="capability-badge">未启用</span>}
              </span>
            </div>
            <div className="capability-desc">{tool.description}</div>
            {tool.statusText && <div className="capability-hook">{tool.statusText}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

export function CapabilitiesApp({ embedded = false }: { embedded?: boolean } = {}) {
  const [snapshot, setSnapshot] = useState<CapabilitiesSnapshot | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [tab, setTab] = useState<CapabilityTab>("tools");
  const [configDraft, setConfigDraft] = useState("");
  const [skillContent, setSkillContent] = useState<SkillContentResult | null>(null);
  const [instance, setInstance] = useState<InstanceInfo | null>(null);
  const configDirtyRef = useRef(false);
  const refreshRequestedRef = useRef(false);
  const readOnly = instance?.mode === "client";

  useEffect(() => {
    const handler = (event: MessageEvent<ExtensionToWebviewMessage>) => {
      const message = event.data;
      switch (message.type) {
        case "init": {
          setInstance(message.instance ?? null);
          if (message.instance?.mode === "client" && !refreshRequestedRef.current) {
            refreshRequestedRef.current = true;
            vscode.postMessage({ type: "refresh_client_sync" });
          }
          break;
        }
        case "instance_info": {
          setInstance(message.instance);
          break;
        }
        case "capabilities_snapshot": {
          setSnapshot(message.snapshot);
          if (!configDirtyRef.current) {
            setConfigDraft(message.snapshot.mcpConfigJson);
          }
          break;
        }
        case "skill_content": {
          setSkillContent(message.result);
          break;
        }
        case "notice": {
          setNotice({ level: message.level, message: message.message });
          if (message.level === "info" && message.message.startsWith("MCP 配置已保存")) {
            configDirtyRef.current = false;
          }
          break;
        }
        default:
          break;
      }
    };
    window.addEventListener("message", handler);
    vscode.postMessage({ type: "init" });
    return () => window.removeEventListener("message", handler);
  }, []);

  const saveMcpConfig = () => {
    vscode.postMessage({ type: "save_mcp_config", configJson: configDraft });
  };

  const content = (
    <>
      {!embedded && <NoticeBanner notice={notice} onClose={() => setNotice(null)} />}
      <div className="settings-panel capabilities-panel">
        {!embedded && <div className="settings-title">能力管理</div>}
        {readOnly && (
          <div className="instance-readonly-banner">
            客户端模式：配置与技能由中心服务器统一管理
            {instance?.client.serverUrl ? `（${instance.client.serverUrl}）` : ""}
            ，当前为只读展示；如需修改请切回本地模式或前往服务器。
            <button
              type="button"
              className="btn secondary"
              style={{ marginLeft: 8 }}
              onClick={() => vscode.postMessage({ type: "refresh_client_sync" })}
            >
              刷新同步
            </button>
          </div>
        )}
        <div className="capability-tabs" role="tablist" aria-label="能力分类">
          {CAPABILITY_TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={`capability-tab${tab === item.id ? " active" : ""}`}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        {!snapshot ? (
          <div className="settings-hint">正在加载…</div>
        ) : tab === "tools" ? (
          <>
            {snapshot.browser ? (
              <div className="capability-section">
                <div className="capability-section-head">
                  <span className="capability-section-title">浏览器控制</span>
                  <span className="capability-badge">内置工具</span>
                </div>
                <div className="capability-card">
                  <div className="capability-row">
                    <div className="capability-name">
                      <span>无头浏览器</span>
                      <span
                        className={`capability-badge ${
                          snapshot.browser.enabled
                            ? snapshot.browser.available
                              ? "status-connected"
                              : "status-error"
                            : ""
                        }`}
                      >
                        {snapshot.browser.enabled
                          ? snapshot.browser.available
                            ? "可用"
                            : "不可用"
                          : "未启用"}
                      </span>
                    </div>
                    <label className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={snapshot.browser.enabled}
                        disabled={readOnly}
                        onChange={(event) =>
                          vscode.postMessage({
                            type: "set_browser_enabled",
                            enabled: event.target.checked,
                          })
                        }
                      />
                      <span>启用</span>
                    </label>
                  </div>
                  <div className="capability-desc">
                    使用 playwright-core 驱动本机无头浏览器，提供 browser_* 工具，并在编辑器“浏览器”标签页实时投射操作画面；交互类操作在会话内首次调用时审批一次。
                  </div>
                  {snapshot.browser.available ? (
                    <div className="capability-hook">
                      已检测到：{snapshot.browser.browserName ?? "系统浏览器"}
                      {snapshot.browser.executablePath
                        ? ` · ${snapshot.browser.executablePath}`
                        : ""}
                      {snapshot.browser.activeSessions > 0
                        ? ` · 运行中会话 ${snapshot.browser.activeSessions} 个`
                        : ""}
                    </div>
                  ) : (
                    <div className="capability-error">
                      {snapshot.browser.error ?? "未检测到可用的系统浏览器"}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="settings-hint">当前没有可配置的内置工具开关。</div>
            )}
            {snapshot.computer && (
              <div className="capability-section">
                <div className="capability-section-head">
                  <span className="capability-section-title">电脑控制</span>
                  <span className="capability-badge">内置工具</span>
                </div>
                <div className="capability-card">
                  <div className="capability-row">
                    <div className="capability-name">
                      <span>当前物理桌面</span>
                      <span
                        className={`capability-badge ${
                          !snapshot.computer.platformSupported
                            ? "status-error"
                            : snapshot.computer.enabled &&
                                snapshot.computer.driverInstalled &&
                                !snapshot.computer.error
                              ? "status-connected"
                              : snapshot.computer.enabled && snapshot.computer.error
                                ? "status-error"
                                : ""
                        }`}
                      >
                        {!snapshot.computer.platformSupported
                          ? "平台不支持"
                          : !snapshot.computer.enabled
                            ? "未启用"
                            : snapshot.computer.preparing
                              ? "准备中"
                              : snapshot.computer.driverInstalled
                                ? "驱动已就绪"
                                : snapshot.computer.error
                                  ? "准备失败"
                                  : "未就绪"}
                      </span>
                    </div>
                    <label className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={snapshot.computer.enabled}
                        disabled={readOnly}
                        onChange={(event) =>
                          vscode.postMessage({
                            type: "set_computer_enabled",
                            enabled: event.target.checked,
                          })
                        }
                      />
                      <span>启用</span>
                    </label>
                  </div>
                  <div className="capability-desc">
                    通过内置 Cua Driver（0.88.0）控制扩展宿主所在机器的当前 Windows 物理桌面，提供 computer_* 工具并会直接移动鼠标键盘；会话内首次桌面动作授权一次，带互斥锁与动作预算保护。投影默认关闭、不会自动弹出，需要旁观或远程接管时可手动打开桌面投影。
                  </div>
                  {snapshot.computer.enabled && (
                    <>
                      <div className="capability-hook">
                        {snapshot.computer.preparing
                          ? snapshot.computer.progressText ?? "正在准备驱动…"
                          : snapshot.computer.driverInstalled
                            ? `已安装到 globalStorage（版本 ${snapshot.computer.driverVersion}）${
                                snapshot.computer.driverRunning ? " · 驱动进程运行中" : ""
                              }`
                            : `驱动尚未就绪（目标版本 ${snapshot.computer.driverVersion}）`}
                      </div>
                      {snapshot.computer.error && (
                        <div className="capability-error">{snapshot.computer.error}</div>
                      )}
                      <div className="capability-row" style={{ marginTop: 8 }}>
                        <span className="settings-hint">
                          首次启用会优先用 VSIX 内嵌离线包本地解压，无需联网。
                        </span>
                        <button
                          type="button"
                          className="btn secondary"
                          disabled={
                            readOnly ||
                            !snapshot.computer.platformSupported ||
                            snapshot.computer.preparing
                          }
                          onClick={() =>
                            vscode.postMessage({ type: "prepare_computer_driver" })
                          }
                        >
                          {snapshot.computer.preparing ? "准备中…" : "准备 / 修复驱动"}
                        </button>
                        <button
                          type="button"
                          className="btn secondary"
                          onClick={() =>
                            vscode.postMessage({ type: "open_computer_panel" })
                          }
                        >
                          打开桌面投影
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
            <div className="capability-section">
              <div className="capability-section-head">
                <span className="capability-section-title">工具清单</span>
                <span className="capability-badge">
                  {snapshot.tools.filter((tool) => tool.enabled).length}/{snapshot.tools.length}{" "}
                  已启用
                </span>
              </div>
              {TOOL_GROUPS.map((group) => (
                <ToolGroupList
                  key={group.id}
                  tools={snapshot.tools}
                  group={group.id}
                  label={group.label}
                />
              ))}
              <div className="settings-hint">
                工具列表随当前配置动态变化：联网搜索开关、浏览器控制开关、已启用技能与已连接的 MCP 服务器都会影响启用状态。
              </div>
            </div>
          </>
        ) : tab === "skills" ? (
          <div className="capability-section">
            <div className="capability-section-head">
              <span className="capability-section-title">Skills</span>
              <button
                className="btn secondary"
                onClick={() =>
                  vscode.postMessage(
                    readOnly ? { type: "refresh_client_sync" } : { type: "refresh_skills" },
                  )
                }
              >
                {readOnly ? "刷新同步" : "重新扫描"}
              </button>
            </div>
            {snapshot.skills.length === 0 && (
              <div className="settings-hint">尚未发现技能。可放入内置或用户技能目录。</div>
            )}
            {snapshot.skills.map((skill) => (
              <div className="capability-card" key={`${skill.source}:${skill.name}`}>
                <div className="capability-row">
                  <div className="capability-name">
                    <span>{skill.name}</span>
                    <span className="capability-badge">
                      {SKILL_SOURCE_LABEL[skill.source] ?? skill.source}
                    </span>
                    {!skill.platformSupported && (
                      <span className="capability-badge">不适用当前平台</span>
                    )}
                  </div>
                  <label className="checkbox-field">
                    <input
                      type="checkbox"
                      checked={skill.enabled}
                      disabled={readOnly || Boolean(skill.error) || !skill.platformSupported}
                      onChange={(event) =>
                        vscode.postMessage({
                          type: "set_skill_enabled",
                          name: skill.name,
                          enabled: event.target.checked,
                        })
                      }
                    />
                    <span>启用</span>
                  </label>
                </div>
                {skill.description && <div className="capability-desc">{skill.description}</div>}
                {skill.error && <div className="capability-error">{skill.error}</div>}
                {skill.promptHook && (
                  <div className="capability-hook">触发钩子：{skill.promptHook}</div>
                )}
                {skill.files.length > 0 && (
                  <div className="capability-files">
                    附带文件：{skill.files.join("、")}
                  </div>
                )}
                {!skill.error && (
                  <div className="capability-card-actions">
                    <button
                      className="btn secondary"
                      onClick={() => vscode.postMessage({ type: "read_skill", name: skill.name })}
                    >
                      查看内容
                    </button>
                  </div>
                )}
              </div>
            ))}
            {skillContent && (
              <div className="capability-card">
                <div className="capability-row">
                  <div className="capability-name">
                    <span>{skillContent.name}</span>
                  </div>
                  <button className="btn secondary" onClick={() => setSkillContent(null)}>
                    关闭
                  </button>
                </div>
                <pre className="capability-skill-content">{skillContent.content}</pre>
              </div>
            )}
            <div className="settings-hint">
              技能目录：{snapshot.skillDirs.join("；")}。项目级技能需手动启用表示确认。
            </div>
          </div>
        ) : (
          <div className="capability-section">
            <div className="capability-section-head">
              <span className="capability-section-title">MCP 服务器</span>
              <button
                className="btn secondary"
                onClick={() => vscode.postMessage({ type: "refresh_mcp" })}
              >
                刷新连接
              </button>
            </div>
            {snapshot.mcpServers.map((server) => (
              <div className="capability-card" key={server.name}>
                <div className="capability-row">
                  <div className="capability-name">
                    <span>{server.name}</span>
                    {server.builtin && <span className="capability-badge">内置</span>}
                    <span className={`capability-badge status-${server.status}`}>
                      {MCP_STATUS_LABEL[server.status]}
                    </span>
                  </div>
                  <label className="checkbox-field">
                    <input
                      type="checkbox"
                      checked={server.enabled}
                      disabled={readOnly}
                      onChange={(event) =>
                        vscode.postMessage({
                          type: "set_mcp_enabled",
                          name: server.name,
                          enabled: event.target.checked,
                        })
                      }
                    />
                    <span>启用</span>
                  </label>
                </div>
                {server.description && (
                  <div className="capability-desc">{server.description}</div>
                )}
                {server.error && <div className="capability-error">{server.error}</div>}
                {server.tools.length > 0 && (
                  <div className="capability-tools">
                    {server.tools.map((tool) => (
                      <div className="capability-tool" key={tool.name}>
                        <div className="capability-tool-head">
                          <code>{tool.name}</code>
                          {tool.readOnly && <span className="capability-badge">只读</span>}
                        </div>
                        <div className="capability-tool-desc">{tool.description}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
            <div className="capability-subtitle">自定义 MCP 配置（JSON，stdio）</div>
            <textarea
              className="capability-textarea"
              rows={8}
              spellCheck={false}
              readOnly={readOnly}
              value={configDraft}
              onChange={(event) => {
                configDirtyRef.current = true;
                setConfigDraft(event.target.value);
              }}
            />
            <div className="settings-actions">
              <button className="btn primary" disabled={readOnly} onClick={saveMcpConfig}>
                保存并重连
              </button>
            </div>
            <div className="settings-hint">
              格式示例：{"{\"my-server\": {\"command\": \"node\", \"args\": [\"server.js\"], \"env\": {}}}"}。
              外部 MCP 服务器工具默认需要审批；内置 websearch 启用时会隐藏内置 web_search 工具。
            </div>
          </div>
        )}
      </div>
    </>
  );
  return embedded ? (
    <div className="drawer-pane">{content}</div>
  ) : (
    <div className="agent-root">{content}</div>
  );
}
