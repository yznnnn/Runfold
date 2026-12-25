import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Element } from "hast";
import { Check, Copy } from "lucide-react";
import { classNamesOf, findCodeElement } from "./code-block";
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

export function CodeBlock({ node, children }: { node?: Element; children?: ReactNode }) {
  const codeElement = findCodeElement(node);
  const langClass = classNamesOf(codeElement).find((name) => name.startsWith("language-"));
  const lang = langClass ? langClass.slice("language-".length) : "";
  const codeText = codeElement ? textOf(codeElement) : "";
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
  return (
    <div className="code-block">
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
    </div>
  );
}
