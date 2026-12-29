import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Element } from "hast";
import { Check, Copy } from "lucide-react";
import { FoldChevron } from "../components/FoldChevron";
import { VisualBlock } from "../visual/VisualBlock";
import { getRenderer, isVisualLanguage } from "../visual/registry";
import "../visual/renderers";
import { CODE_BLOCK_COLLAPSE_LINES, classNamesOf, findCodeElement } from "./code-block";
import { textOf } from "./hast";
import { LANGUAGE_LABELS } from "./highlight";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }
}

function PlainCodeBlock({
  children,
  lang,
  codeText,
}: {
  children?: ReactNode;
  lang: string;
  codeText: string;
}) {
  const lineCount = codeText ? codeText.split("\n").length : 0;
  const hiddenLines = Math.max(0, lineCount - CODE_BLOCK_COLLAPSE_LINES);
  // 默认折叠，用户手动展开后保持展开（流式输出越过阈值时也会自动收起）
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const handleCopy = async () => {
    if (!codeText) return;
    if (!(await copyText(codeText))) return;
    setCopied(true);
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  const label = lang ? (LANGUAGE_LABELS[lang.toLowerCase()] ?? lang) : "";
  const collapsible = hiddenLines > 0;
  const collapsed = collapsible && !expanded;
  return (
    <div className={collapsed ? "code-block is-collapsed" : "code-block"}>
      <div className="code-block-header">
        <span className="code-block-lang">{label}</span>
        <button
          type="button"
          className="code-block-copy"
          onClick={handleCopy}
          title={copied ? "已复制" : "复制代码"}
          aria-label={copied ? "已复制" : "复制代码"}
        >
          {copied ? <Check size={12} strokeWidth={2} aria-hidden="true" /> : <Copy size={12} strokeWidth={1.75} aria-hidden="true" />}
        </button>
      </div>
      {children}
      {collapsible && (
        <button
          type="button"
          className="code-block-fold"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <FoldChevron />
          <span>{collapsed ? `展开剩余 ${hiddenLines} 行` : "收起"}</span>
        </button>
      )}
    </div>
  );
}

export function CodeBlock({ node, children }: { node?: Element; children?: ReactNode }) {
  const codeElement = findCodeElement(node);
  const langClass = classNamesOf(codeElement).find((name) => name.startsWith("language-"));
  const lang = langClass ? langClass.slice("language-".length) : "";
  const codeText = codeElement ? textOf(codeElement) : "";
  if (isVisualLanguage(lang)) {
    const renderer = getRenderer(lang);
    if (renderer) {
      return <VisualBlock renderer={renderer} code={codeText} />;
    }
  }
  return (
    <PlainCodeBlock lang={lang} codeText={codeText}>
      {children}
    </PlainCodeBlock>
  );
}
