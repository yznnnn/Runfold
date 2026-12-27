import { useContext } from "react";
import { Wrench } from "lucide-react";
import { formatDuration, imageMetaTitle, truncateText } from "../format";
import type { UiToolCall } from "../state";
import { TOOL_STATUS_TEXT, extractSources, toolDurationMs, toolErrorSummary } from "../tools";
import { vscode } from "../vscodeApi";
import { AskUserToolCard, parseAskUserQuestions } from "./AskUserToolCard";
import { FoldChevron } from "./FoldChevron";
import { ImageHoverHint, ImagePreviewContext } from "./ImageLightbox";

export function ToolCard({ tool }: { tool: UiToolCall }) {
  const imagePreview = useContext(ImagePreviewContext);
  const askQuestions = tool.name === "ask_user" ? parseAskUserQuestions(tool.argsText) : null;
  if (askQuestions) {
    return <AskUserToolCard tool={tool} questions={askQuestions} />;
  }
  const sources = extractSources(tool);
  const durationMs = toolDurationMs(tool);
  const errorSummary = toolErrorSummary(tool);
  return (
    <details className="fold-block tool-fold" open={tool.status === "error"}>
      <summary className="fold-summary">
        <FoldChevron />
        <Wrench className="fold-icon" size={12} strokeWidth={1.75} aria-hidden="true" />
        <span className="fold-title">工具 - {tool.name}</span>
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
          <span
            className={`fold-status status-${tool.status}`}
            title={errorSummary ?? undefined}
          >
            {TOOL_STATUS_TEXT[tool.status]}
            {errorSummary ? ` · ${errorSummary}` : ""}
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
        <div className="tool-section-label">参数</div>
        <pre>{tool.argsText}</pre>
        {tool.result !== undefined && (
          <>
            <div className="tool-section-label">结果</div>
            <pre>{truncateText(tool.result, 4000)}</pre>
          </>
        )}
      </div>
    </details>
  );
}
