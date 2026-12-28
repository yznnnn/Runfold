import { Fragment, useContext, useState } from "react";
import { Check, Copy, Wrench } from "lucide-react";
import { formatDuration, imageMetaTitle } from "../format";
import type { UiToolCall } from "../state";
import {
  TOOL_STATUS_TEXT,
  buildToolCommand,
  extractSources,
  previewToolResult,
  toolDurationMs,
  toolErrorLineIndexes,
} from "../tools";
import { vscode } from "../vscodeApi";
import { AskUserToolCard, parseAskUserQuestions } from "./AskUserToolCard";
import { FoldChevron } from "./FoldChevron";
import { ImageHoverHint, ImagePreviewContext } from "./ImageLightbox";
import { ToolDetailModal } from "./ToolDetailModal";

export function ToolCard({ tool }: { tool: UiToolCall }) {
  const imagePreview = useContext(ImagePreviewContext);
  const [copied, setCopied] = useState<"command" | "result" | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const askQuestions = tool.name === "ask_user" ? parseAskUserQuestions(tool.argsText) : null;
  if (askQuestions) {
    return <AskUserToolCard tool={tool} questions={askQuestions} />;
  }
  const sources = extractSources(tool);
  const durationMs = toolDurationMs(tool);
  const command = buildToolCommand(tool.argsText);
  const commandText = command.tokens.map((token) => token.text).join(" ");
  const hasOutput = tool.result !== undefined && tool.result.length > 0;
  const preview = hasOutput ? previewToolResult(tool.result!) : undefined;
  const errorLines = new Set(
    preview && tool.status === "error" ? toolErrorLineIndexes(preview.lines) : [],
  );
  const canViewFull = command.shortened || Boolean(preview?.truncated);

  const copyText = (kind: "command" | "result", text: string) => {
    const clipboard = navigator.clipboard;
    if (!clipboard) {
      return;
    }
    void clipboard.writeText(text).then(
      () => {
        setCopied(kind);
        window.setTimeout(() => setCopied((current) => (current === kind ? null : current)), 1400);
      },
      () => {},
    );
  };

  return (
    <details className="fold-block tool-fold" open={tool.status === "error"}>
      <summary className="fold-summary">
        <FoldChevron />
        <Wrench className="fold-icon" size={12} strokeWidth={1.75} aria-hidden="true" />
        <span className="tool-summary-name">{tool.name}</span>
        {tool.permission?.source === "judge" && (
          <span
            className="tool-ai-badge"
            title={tool.permission.reason ? `AI 判断允许：${tool.permission.reason}` : "AI 判断允许"}
          >
            AI 判断允许
          </span>
        )}
        <span className="fold-meta">
          {durationMs !== undefined && (
            <span className="fold-duration">{formatDuration(durationMs)}</span>
          )}
          <span className={`fold-status tool-status status-${tool.status}`}>
            <span className="tool-status-dot" aria-hidden="true" />
            {TOOL_STATUS_TEXT[tool.status]}
          </span>
        </span>
      </summary>
      <div className="fold-body tool-fold-body">
        {sources.length > 0 && (
          <div className="tool-sources">
            {sources.map((source, index) => (
              <button
                key={`${source.url}-${index}`}
                className="source-link"
                title={source.url}
                onClick={() => vscode.postMessage({ type: "open_url", url: source.url })}
              >
                {index + 1}. {source.title}
              </button>
            ))}
          </div>
        )}
        {tool.images && tool.images.length > 0 && (
          <>
            <div className="tool-section-label">图片</div>
            <div className="tool-images">
              {tool.images.map((image, index) => (
                <button
                  type="button"
                  key={`${image.name ?? "image"}-${index}`}
                  className="tool-image-item"
                  title={`查看大图 · ${imageMetaTitle(image, index)}`}
                  aria-label={`查看大图：${image.name ?? `图片 ${index + 1}`}`}
                  onClick={() =>
                    imagePreview.open({
                      dataUrl: image.dataUrl,
                      title: imageMetaTitle(image, index),
                    })
                  }
                >
                  <img
                    src={image.dataUrl}
                    alt={image.name ?? `图片 ${index + 1}`}
                    title={imageMetaTitle(image, index)}
                  />
                  <ImageHoverHint />
                </button>
              ))}
            </div>
          </>
        )}
        <div className="tool-terminal">
          <div className="tool-term-cmd">
            <span className="tool-term-prompt" aria-hidden="true">
              $
            </span>
            <span className="tool-term-cmdline">
              {command.tokens.map((token, index) => (
                <Fragment key={index}>
                  {index > 0 && " "}
                  <span className={`tool-token tool-token-${token.kind}`}>{token.text}</span>
                </Fragment>
              ))}
            </span>
          </div>
          {preview && (
            <div className="tool-term-output">
              {preview.lines.map((line, index) => (
                <div
                  key={index}
                  className={`tool-term-line${errorLines.has(index) ? " tool-term-line-error" : ""}`}
                >
                  {line || " "}
                </div>
              ))}
              {preview.truncated && (
                <div className="tool-term-more">
                  {preview.hiddenLineCount > 0
                    ? `… 还有 ${preview.hiddenLineCount} 行`
                    : `… 还有 ${preview.hiddenCharCount} 字符`}
                </div>
              )}
            </div>
          )}
          <div className="tool-actions">
            <button
              type="button"
              className="tool-action"
              onClick={() => copyText("command", commandText)}
            >
              {copied === "command" ? (
                <Check size={11} strokeWidth={2} aria-hidden="true" />
              ) : (
                <Copy size={11} strokeWidth={2} aria-hidden="true" />
              )}
              {copied === "command" ? "已复制" : "复制指令"}
            </button>
            {hasOutput && (
              <button
                type="button"
                className="tool-action"
                onClick={() => copyText("result", tool.result!)}
              >
                {copied === "result" ? (
                  <Check size={11} strokeWidth={2} aria-hidden="true" />
                ) : (
                  <Copy size={11} strokeWidth={2} aria-hidden="true" />
                )}
                {copied === "result" ? "已复制" : "复制结果"}
              </button>
            )}
            {canViewFull && (
              <button type="button" className="tool-action" onClick={() => setDetailOpen(true)}>
                查看全部
              </button>
            )}
          </div>
        </div>
      </div>
      {detailOpen && <ToolDetailModal tool={tool} onClose={() => setDetailOpen(false)} />}
    </details>
  );
}
