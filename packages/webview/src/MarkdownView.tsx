import { memo, useMemo } from "react";
import type { ChatContextItem } from "@runfold/core";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { FileRefChip } from "./FileRefChip";
import { CodeBlock } from "./markdown/CodeBlock";
import { classNamesOf, rehypeCodeBlockLabels } from "./markdown/code-block";
import { parseFileReference, rehypeFileLinks } from "./markdown/file-links";
import { HIGHLIGHT_LANGUAGES } from "./markdown/highlight";
import { vscode } from "./vscodeApi";

const REMARK_PLUGINS: Options["remarkPlugins"] = [remarkGfm, remarkMath];
const REHYPE_PLUGINS: Options["rehypePlugins"] = [
  [rehypeKatex, { throwOnError: false }],
  [rehypeHighlight, { languages: HIGHLIGHT_LANGUAGES, detect: false }],
  rehypeFileLinks,
  rehypeCodeBlockLabels,
];

const defaultOpenUrl = (url: string) => vscode.postMessage({ type: "open_url", url });
const defaultOpenContext = (item: ChatContextItem) =>
  vscode.postMessage({ type: "open_context", context: item });

function createComponents(
  onOpenUrl: (url: string) => void,
  onOpenContext: (item: ChatContextItem) => void,
): Components {
  return {
    a({ href, children, title, className }) {
      const fileContext = href ? parseFileReference(href) : null;
      if (fileContext) {
        const fromInlineCode = className?.split(/\s+/).includes("inline-code-link") ?? false;
        const customLabel =
          !fromInlineCode && typeof children === "string" ? children : undefined;
        return (
          <FileRefChip
            item={fileContext}
            label={customLabel}
            title={title}
            onOpen={onOpenContext}
          />
        );
      }
      const safeHref = href && /^https?:\/\//i.test(href) ? href : undefined;
      return (
        <a
          className="markdown-link"
          href={safeHref}
          title={title ?? safeHref}
          onClick={(event) => {
            event.preventDefault();
            if (safeHref) {
              onOpenUrl(safeHref);
            }
          }}
        >
          {children}
        </a>
      );
    },
    table({ children }) {
      return (
        <div className="markdown-table-wrap">
          <table>{children}</table>
        </div>
      );
    },
    div({ node, className, children }) {
      if (classNamesOf(node).includes("code-block")) {
        return <CodeBlock node={node}>{children}</CodeBlock>;
      }
      return <div className={className}>{children}</div>;
    },
  };
}

const DEFAULT_COMPONENTS = createComponents(defaultOpenUrl, defaultOpenContext);

export interface MarkdownViewProps {
  content: string;
  /** 外部链接打开回调（默认发宿主 open_url）；注入后组件不依赖 vscode 全局通道 */
  onOpenUrl?: (url: string) => void;
  /** 文件引用 chip 点击回调（默认发宿主 open_context） */
  onOpenContext?: (item: ChatContextItem) => void;
}

export const MarkdownView = memo(function MarkdownView({
  content,
  onOpenUrl,
  onOpenContext,
}: MarkdownViewProps) {
  const custom = onOpenUrl !== undefined || onOpenContext !== undefined;
  const components = useMemo(() => {
    if (!custom) {
      return DEFAULT_COMPONENTS;
    }
    return createComponents(
      onOpenUrl ?? defaultOpenUrl,
      onOpenContext ?? defaultOpenContext,
    );
  }, [custom, onOpenUrl, onOpenContext]);

  return (
    <div className="markdown-body">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
