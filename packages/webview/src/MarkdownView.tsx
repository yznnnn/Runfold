import { memo } from "react";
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

const COMPONENTS: Components = {
  a({ href, children, title, className }) {
    const fileContext = href ? parseFileReference(href) : null;
    if (fileContext) {
      const fromInlineCode = className?.split(/\s+/).includes("inline-code-link") ?? false;
      const customLabel = !fromInlineCode && typeof children === "string" ? children : undefined;
      return <FileRefChip item={fileContext} label={customLabel} title={title} />;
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
            vscode.postMessage({ type: "open_url", url: safeHref });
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

export const MarkdownView = memo(function MarkdownView({ content }: { content: string }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
