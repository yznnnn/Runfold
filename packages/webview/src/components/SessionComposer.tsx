import { estimateImageTokens, type ImageAttachment } from "@runfold/core";
import { useEffect, useRef, useState } from "react";
import type {
  AvailableSkillInfo,
  ContextUsageInfo,
  ModelSourceInfo,
  PermissionMode,
  PublicConfig,
} from "@runfold/protocol";
import { Activity, Check, Info, Loader2, Mic, Shield, Sparkles, Square, Zap, ZoomIn } from "lucide-react";
import { MAX_ATTACHMENTS } from "../image";
import {
  configModelLabel,
  formatContextWindow,
  formatParamSummary,
  formatTokenCount,
  imageMetaTitle,
} from "../format";
import { formatTokenSpeed, type SessionUsageSummary, type UsageBreakdownLines } from "../usage";
import type { ComposerController } from "../session/useComposer";
import type { VoiceInputState } from "../session/useVoiceInput";
import { vscode } from "../vscodeApi";
import type { ImagePreviewRequest } from "./ImageLightbox";
import { ProviderIcon } from "./ProviderIcon";

export interface SessionComposerProps {
  busy: boolean;
  hasMessages: boolean;
  config: PublicConfig | null;
  attachments: ImageAttachment[];
  availableSkills: AvailableSkillInfo[];
  sources: readonly ModelSourceInfo[];
  composer: ComposerController;
  usage: SessionUsageSummary;
  usageLines?: UsageBreakdownLines;
  contextUsage?: ContextUsageInfo | null;
  onAddFiles(files: File[]): void;
  onRemoveAttachment(index: number): void;
  onOpenImage(request: ImagePreviewRequest): void;
  onOpenCamera(): void;
  onExport(): void;
  onOpenDetails(): void;
  onSubmit(): void;
  permissionMode: PermissionMode;
  onPermissionModeChange(mode: PermissionMode): void;
  voiceState: VoiceInputState;
  voiceElapsedMs: number;
  voiceReady: boolean;
  onToggleVoice(): void;
}

function formatVoiceElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

const FREE_MODE_ACK_KEY = "runfold.permission.freeAck";

interface PermissionModeOption {
  id: PermissionMode;
  label: string;
  description: string;
  Icon: typeof Shield;
}

const PERMISSION_MODE_OPTIONS: readonly PermissionModeOption[] = [
  {
    id: "conservative",
    label: "保守",
    description: "只读工具直接执行，其余操作逐次确认",
    Icon: Shield,
  },
  {
    id: "ai",
    label: "AI 判断",
    description: "由 AI 评审是否询问，存疑时转为人工确认",
    Icon: Sparkles,
  },
  {
    id: "free",
    label: "自由",
    description: "所有工具调用直接执行，不再询问",
    Icon: Zap,
  },
];

function sessionUsageTooltipLines(
  usage: SessionUsageSummary,
  usageLines?: UsageBreakdownLines,
): string[] {
  if (!usageLines) {
    return [];
  }
  const summary = `${usage.turns} 回合${usage.speed !== undefined ? ` · 平均生成速度 ${formatTokenSpeed(usage.speed)}` : ""}`;
  return [
    `会话统计：${summary}`,
    usageLines.total,
    `${usageLines.input}（${usageLines.inputTip}）`,
    `${usageLines.output}（${usageLines.outputTip}）`,
  ];
}

/** 输入框内的「上下文占用 + 生成速度」chip：默认展示关键数值，明细收进 hover tooltip */
function ComposerUsageIndicator({
  contextUsage,
  usage,
  usageLines,
  speedText,
}: {
  contextUsage?: ContextUsageInfo | null;
  usage: SessionUsageSummary;
  usageLines?: UsageBreakdownLines;
  speedText: string;
}) {
  const contextWindow = contextUsage?.contextWindow ?? 0;
  const hasContext =
    !!contextUsage && Number.isFinite(contextWindow) && contextWindow > 0;
  const sessionLines = sessionUsageTooltipLines(usage, usageLines);

  if (!hasContext && !speedText && sessionLines.length === 0) {
    return null;
  }

  const tooltipLines: string[] = [];
  let ratio = 0;
  let percentText = "";
  let warning = false;

  if (hasContext) {
    const { estimatedTokens, inputBudgetTokens } = contextUsage;
    ratio = Math.min(1, Math.max(0, estimatedTokens / contextWindow));
    const rawPercent = ratio * 100;
    percentText = rawPercent > 0 && rawPercent < 1 ? "<1%" : `${Math.round(rawPercent)}%`;
    warning = contextUsage.droppedTurns > 0 || contextUsage.overBudget;
    tooltipLines.push(
      "上下文占用（估算，切换模型按新窗口重算）",
      `已用 ${formatTokenCount(estimatedTokens)} / 窗口 ${formatContextWindow(contextWindow)}（${formatTokenCount(contextWindow)} tokens，${percentText}）`,
      `可用输入预算 ${formatTokenCount(inputBudgetTokens)}，超出后自动省略较早历史`,
    );
    if (contextUsage.droppedTurns > 0) {
      tooltipLines.push(
        `下次请求将省略较早 ${contextUsage.droppedTurns} 个回合（${formatTokenCount(contextUsage.droppedMessages)} 条消息）`,
      );
    }
    if (contextUsage.prunedToolResults > 0) {
      tooltipLines.push(`已清理 ${formatTokenCount(contextUsage.prunedToolResults)} 条工具结果`);
    }
    if (contextUsage.omittedImages > 0) {
      tooltipLines.push(`已省略 ${formatTokenCount(contextUsage.omittedImages)} 张图片`);
    }
    if (contextUsage.overBudget) {
      tooltipLines.push("当前仍超出输入预算，最新回合会继续被裁剪");
    }
  }
  if (sessionLines.length > 0) {
    if (tooltipLines.length > 0) {
      tooltipLines.push("");
    }
    tooltipLines.push(...sessionLines);
  }

  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  return (
    <span
      className={`composer-context${warning ? " warn" : ""}`}
      title={tooltipLines.join("\n")}
    >
      {hasContext ? (
        <>
          <svg
            className="composer-context-ring"
            viewBox="0 0 16 16"
            width="14"
            height="14"
            aria-hidden="true"
          >
            <circle
              cx="8"
              cy="8"
              r={radius}
              fill="none"
              stroke="rgba(128, 128, 128, 0.3)"
              strokeWidth="2"
            />
            <circle
              className="composer-context-ring-fill"
              cx="8"
              cy="8"
              r={radius}
              fill="none"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={circumference * (1 - ratio)}
              transform="rotate(-90 8 8)"
            />
          </svg>
          <span>{percentText}</span>
        </>
      ) : (
        <Activity size={13} strokeWidth={1.8} aria-hidden="true" />
      )}
      {speedText && (
        <>
          <span className="composer-chip-sep" aria-hidden="true">·</span>
          <span className="composer-chip-speed">{speedText}</span>
        </>
      )}
    </span>
  );
}

function hasAcknowledgedFreeMode(): boolean {
  try {
    return localStorage.getItem(FREE_MODE_ACK_KEY) === "1";
  } catch {
    return false;
  }
}

function acknowledgeFreeMode(): void {
  try {
    localStorage.setItem(FREE_MODE_ACK_KEY, "1");
  } catch {
    // localStorage 不可用时仅本次会话内确认
  }
}

/** 会话输入区：附件、技能命令补全、contenteditable 输入框、工具按钮与会话统计 */
export function SessionComposer({
  busy,
  hasMessages,
  config,
  attachments,
  availableSkills,
  sources,
  composer,
  usage,
  usageLines,
  contextUsage,
  onAddFiles,
  onRemoveAttachment,
  onOpenImage,
  onOpenCamera,
  onExport,
  onOpenDetails,
  onSubmit,
  permissionMode,
  onPermissionModeChange,
  voiceState,
  voiceElapsedMs,
  voiceReady,
  onToggleVoice,
}: SessionComposerProps) {
  const { composerRef, fileInputRef, composingRef, ui, slashQuery } = composer;
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const [modePickerOpen, setModePickerOpen] = useState(false);
  const [pendingFreeConfirm, setPendingFreeConfirm] = useState(false);
  const modePickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pickerOpen) {
      return;
    }
    const onMouseDown = (event: MouseEvent) => {
      if (!pickerRef.current?.contains(event.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [pickerOpen]);

  useEffect(() => {
    if (!modePickerOpen) {
      setPendingFreeConfirm(false);
      return;
    }
    const onMouseDown = (event: MouseEvent) => {
      if (!modePickerRef.current?.contains(event.target as Node)) {
        setModePickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setModePickerOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [modePickerOpen]);

  const selectPermissionMode = (mode: PermissionMode) => {
    if (mode === permissionMode) {
      setModePickerOpen(false);
      setPendingFreeConfirm(false);
      return;
    }
    if (mode === "free" && !hasAcknowledgedFreeMode()) {
      setPendingFreeConfirm(true);
      return;
    }
    setPendingFreeConfirm(false);
    setModePickerOpen(false);
    onPermissionModeChange(mode);
  };

  const confirmFreeMode = () => {
    acknowledgeFreeMode();
    setPendingFreeConfirm(false);
    setModePickerOpen(false);
    onPermissionModeChange("free");
  };

  const activePermissionOption =
    PERMISSION_MODE_OPTIONS.find((option) => option.id === permissionMode) ??
    PERMISSION_MODE_OPTIONS[0]!;

  const selectSource = (sourceId: string) => {
    vscode.postMessage({ type: "activate_source", id: sourceId });
    setPickerOpen(false);
  };

  const activeSource = sources.find((source) => source.active);
  const activeQuota = activeSource?.quota;
  const compactQuota = activeQuota?.startsWith("余额 ")
    ? activeQuota.slice(3)
    : activeQuota;
  const activeParams = formatParamSummary(activeSource?.params);
  const speedText =
    usage.speed !== undefined ? formatTokenSpeed(usage.speed) : "";
  const modelTooltip = config
    ? [
        `当前模型：${configModelLabel(config)}（点击切换模型）`,
        ...(activeParams ? [`模型参数：${activeParams}`] : []),
        ...(activeQuota
          ? [`剩余额度（${activeSource?.name ?? "当前来源"}）：${activeQuota}`]
          : []),
      ].join("\n")
    : "";

  return (
    <>
      <div
        className="composer"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          onAddFiles(Array.from(event.dataTransfer.files));
        }}
      >
        {attachments.length > 0 && (
          <div className="attachment-list">
            {attachments.map((image, index) => (
              <div className="attachment-item" key={`${image.name ?? "image"}-${index}`}>
                <button
                  type="button"
                  className="attachment-preview"
                  title={`查看大图 · 图片 ${index + 1} · ${imageMetaTitle(image, index)}`}
                  aria-label={`查看大图：图片 ${index + 1}`}
                  onClick={() =>
                    onOpenImage({
                      dataUrl: image.dataUrl,
                      title: `图片 ${index + 1} · ${imageMetaTitle(image, index)}`,
                    })
                  }
                >
                  <img
                    src={image.dataUrl}
                    alt={image.name ?? `图片 ${index + 1}`}
                    title={`图片 ${index + 1} · ${imageMetaTitle(image, index)}`}
                  />
                  <span className="attachment-index" aria-hidden="true">
                    {index + 1}
                  </span>
                  {image.width && image.height && (
                    <span className="attachment-tokens">
                      ≈{estimateImageTokens(image.width, image.height).toLocaleString("en-US")}
                    </span>
                  )}
                  <span className="image-hover-hint" aria-hidden="true">
                    <ZoomIn size={16} strokeWidth={2} aria-hidden="true" />
                  </span>
                </button>
                <button
                  className="attachment-remove"
                  title="移除图片"
                  aria-label="移除图片"
                  onClick={() => onRemoveAttachment(index)}
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="10"
                    height="10"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3"
                    strokeLinecap="round"
                    aria-hidden="true"
                  >
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}
        {slashQuery !== null &&
          (() => {
            const matches = availableSkills.filter((skill) =>
              skill.name.startsWith(slashQuery),
            );
            if (matches.length === 0) {
              return null;
            }
            return (
              <div className="skill-command-menu" role="listbox" aria-label="手动加载技能">
                <div className="skill-command-title">手动加载技能</div>
                {matches.map((skill) => (
                  <button
                    key={skill.name}
                    type="button"
                    className="skill-command-item"
                    title={skill.description}
                    onClick={() => composer.applySkill(skill.name)}
                  >
                    <code>/{skill.name}</code>
                    <span>{skill.description}</span>
                  </button>
                ))}
              </div>
            );
          })()}
        <div
          ref={composerRef}
          className="composer-input"
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label="输入任务"
          data-empty={ui.empty ? "true" : "false"}
          data-placeholder="描述任务，可粘贴或拖入图片；右键文件或选中行、Office 中选中元素可添加为上下文，用 #1 指代第 1 张图"
          spellCheck={false}
          onInput={() => composer.syncFromDom()}
          onPaste={(event) => {
            const files: File[] = [];
            for (const item of Array.from(event.clipboardData.items)) {
              if (item.kind === "file" && item.type.startsWith("image/")) {
                const file = item.getAsFile();
                if (file) {
                  files.push(file);
                }
              }
            }
            if (files.length > 0) {
              event.preventDefault();
              onAddFiles(files);
              return;
            }
            const text = event.clipboardData.getData("text/plain");
            if (!text) {
              return;
            }
            event.preventDefault();
            composer.insertText(text);
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !composingRef.current &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              onSubmit();
            }
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            composer.syncFromDom();
          }}
        />
        <div className="composer-actions">
          <div className="composer-left">
            <button
              type="button"
              className={`icon-button voice-button${voiceState === "recording" ? " recording" : ""}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onToggleVoice}
              disabled={voiceState === "starting" || voiceState === "transcribing"}
              title={
                voiceState === "recording"
                  ? "停止录音并转写（Esc 取消）"
                  : voiceState === "starting"
                    ? "正在请求麦克风…"
                    : voiceState === "transcribing"
                      ? "正在本地转写…"
                      : voiceReady
                        ? "语音输入（点击开始录音，本地离线识别）"
                        : "语音输入（本地模型未就绪，点击查看提示）"
              }
              aria-label={
                voiceState === "recording"
                  ? "停止录音并转写"
                  : voiceState === "transcribing"
                    ? "正在转写"
                    : "语音输入"
              }
            >
              {voiceState === "recording" ? (
                <Square size={12} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              ) : voiceState === "starting" || voiceState === "transcribing" ? (
                <Loader2 size={16} strokeWidth={1.8} className="voice-spinner" aria-hidden="true" />
              ) : (
                <Mic size={16} strokeWidth={1.8} aria-hidden="true" />
              )}
            </button>
            {voiceState !== "idle" && (
              <span
                className={`voice-status${voiceState === "recording" ? " recording" : ""}`}
                aria-live="polite"
              >
                <span className="voice-status-dot" aria-hidden="true" />
                {voiceState === "recording"
                  ? `正在录音 ${formatVoiceElapsed(voiceElapsedMs)}`
                  : voiceState === "starting"
                    ? "正在请求麦克风…"
                    : "正在本地转写…"}
              </span>
            )}
            <button
              className="icon-button"
              onClick={() => fileInputRef.current?.click()}
              disabled={busy || attachments.length >= MAX_ATTACHMENTS}
              title="添加图片（也支持粘贴或拖拽）"
              aria-label="添加图片"
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="3" width="18" height="18" rx="3" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <path d="M21 15l-5-5L5 21" />
              </svg>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = "";
                onAddFiles(files);
              }}
            />
            <button
              className="icon-button"
              onClick={onOpenCamera}
              disabled={busy || attachments.length >= MAX_ATTACHMENTS}
              title="拍照（摄像头）"
              aria-label="拍照"
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
                <circle cx="12" cy="13" r="3.5" />
              </svg>
            </button>
            <button
              className="icon-button"
              onClick={onExport}
              disabled={!hasMessages}
              title="导出对话为 HTML"
              aria-label="导出对话为 HTML"
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 4v11" />
                <path d="M7 11l5 5 5-5" />
                <path d="M5 19h14" />
              </svg>
            </button>
            <button
              className="icon-button"
              onClick={onOpenDetails}
              title="会话详情"
              aria-label="会话详情"
            >
              <Info size={16} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
          <div className="composer-right">
            {config && (
              <div className="composer-model-wrap" ref={pickerRef}>
                <button
                  type="button"
                  className="composer-model composer-model-button"
                  title={modelTooltip}
                  aria-haspopup="listbox"
                  aria-expanded={pickerOpen}
                  onClick={() => setPickerOpen((open) => !open)}
                >
                  <ProviderIcon providerId={config.provider} size={12} />
                  <span className="composer-model-text composer-model-name">{configModelLabel(config)}</span>
                  {activeQuota && (
                    <span
                      className={`composer-model-quota${activeQuota.endsWith("（不可用）") ? " unavailable" : ""}`}
                    >
                      · {compactQuota}
                    </span>
                  )}
                  <svg
                    className={`composer-model-chevron${pickerOpen ? " open" : ""}`}
                    viewBox="0 0 24 24"
                    width="10"
                    height="10"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    aria-hidden="true"
                  >
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
                {pickerOpen && (
                  <div className="model-picker" role="listbox" aria-label="选择模型来源">
                    {sources.length === 0 ? (
                      <div className="model-picker-empty">暂无已保存的模型来源</div>
                    ) : (
                      sources.map((source) => {
                        const paramsSummary = formatParamSummary(source.params);
                        return (
                          <button
                            key={source.id}
                            type="button"
                            role="option"
                            aria-selected={source.active}
                            className={`model-picker-item${source.active ? " selected" : ""}`}
                            title={`${source.name} · ${source.model}${paramsSummary ? ` · ${paramsSummary}` : ""} · ${source.baseUrl}`}
                            onClick={() => selectSource(source.id)}
                          >
                            <span className="model-picker-item-row">
                              <ProviderIcon providerId={source.provider} size={14} />
                              <span className="model-picker-item-body">
                                <span className="model-picker-item-name">{source.name}</span>
                                <span className="model-picker-item-model">{source.model}</span>
                              </span>
                              {source.quota && (
                                <span className="model-picker-item-quota">{source.quota}</span>
                              )}
                              {source.active && <Check size={13} aria-hidden="true" />}
                            </span>
                            {paramsSummary && (
                              <span className="model-picker-item-params">{paramsSummary}</span>
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            )}
            <div className="composer-model-wrap composer-permission-wrap" ref={modePickerRef}>
              <button
                type="button"
                className={`composer-model composer-model-button permission-mode-button permission-mode-${permissionMode}`}
                title={`当前权限挡位：${activePermissionOption.label}（${activePermissionOption.description}）`}
                aria-haspopup="listbox"
                aria-expanded={modePickerOpen}
                onClick={() => setModePickerOpen((open) => !open)}
              >
                <activePermissionOption.Icon size={12} strokeWidth={1.8} aria-hidden="true" />
                <span className="composer-model-text">{activePermissionOption.label}</span>
                <svg
                  className={`composer-model-chevron${modePickerOpen ? " open" : ""}`}
                  viewBox="0 0 24 24"
                  width="10"
                  height="10"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </button>
              {modePickerOpen && (
                <div
                  className="model-picker permission-mode-picker"
                  role="listbox"
                  aria-label="选择权限挡位"
                >
                  {PERMISSION_MODE_OPTIONS.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      role="option"
                      aria-selected={option.id === permissionMode}
                      className={`model-picker-item permission-mode-item${option.id === permissionMode ? " selected" : ""}`}
                      onClick={() => selectPermissionMode(option.id)}
                    >
                      <span className="model-picker-item-row">
                        <option.Icon size={14} strokeWidth={1.8} aria-hidden="true" />
                        <span className="model-picker-item-body">
                          <span className="model-picker-item-name">{option.label}</span>
                          <span className="permission-mode-desc">{option.description}</span>
                        </span>
                        {option.id === permissionMode && <Check size={13} aria-hidden="true" />}
                      </span>
                    </button>
                  ))}
                  {pendingFreeConfirm && (
                    <div className="permission-mode-confirm">
                      <div className="permission-mode-confirm-text">
                        自由挡位下，文件写入、命令执行、浏览器操作等所有调用都会直接执行，不再询问。当前没有沙箱隔离，请确认是否启用。
                      </div>
                      <div className="permission-mode-confirm-actions">
                        <button
                          type="button"
                          className="btn secondary"
                          onClick={() => setPendingFreeConfirm(false)}
                        >
                          取消
                        </button>
                        <button type="button" className="btn primary" onClick={confirmFreeMode}>
                          确认启用
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
            <ComposerUsageIndicator
              contextUsage={contextUsage}
              usage={usage}
              usageLines={usageLines}
              speedText={speedText}
            />
            {busy ? (
              <button
                className="icon-button primary send-button busy"
                onClick={() => vscode.postMessage({ type: "abort" })}
                title="停止"
                aria-label="停止"
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
                  <rect x="6" y="6" width="12" height="12" rx="2" />
                </svg>
              </button>
            ) : (
              <button
                className="icon-button primary send-button"
                onClick={onSubmit}
                disabled={!ui.canSend && attachments.length === 0}
                title="发送（Enter）"
                aria-label="发送"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 19V5" />
                  <path d="M5 12l7-7 7 7" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
