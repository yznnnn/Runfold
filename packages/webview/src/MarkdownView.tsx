import { memo } from "react";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { vscode } from "./vscodeApi";

const REMARK_PLUGINS: Options["remarkPlugins"] = [remarkGfm, remarkMath];
const REHYPE_PLUGINS: Options["rehypePlugins"] = [[rehypeKatex, { throwOnError: false }]];

const COMPONENTS: Components = {
  a({ href, children, title }) {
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
