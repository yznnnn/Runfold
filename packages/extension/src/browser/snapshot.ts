import type { Page } from "playwright-core";

export interface SnapshotRef {
  ref: string;
  label: string;
}

export interface TakenSnapshot {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  refs: SnapshotRef[];
  /** 本次返回的节点行数（查找模式下为匹配结果数） */
  matched: number;
}

export interface SnapshotFindOptions {
  text: string;
  regex?: boolean;
  maxResults?: number;
}

const MAX_SNAPSHOT_CHARS = 16000;
const MAX_FIND_CHARS = 12000;
const MAX_SNAPSHOT_NODES = 240;
const DEFAULT_FIND_RESULTS = 20;
const MIN_FIND_RESULTS = 1;
const MAX_FIND_RESULTS = 50;

interface RawSnapshot {
  lines: string[];
  refs: SnapshotRef[];
  truncated: boolean;
}

/**
 * 读取当前页面并生成带 [ref=eN] 的页面结构快照。
 * 每次调用都会清除旧 ref 并重建，ref 只对最近一次快照有效。
 * 传入 find 选项时只返回匹配的节点行，ref 也按匹配结果重建。
 */
export async function takePageSnapshot(
  page: Page,
  options: { find?: SnapshotFindOptions } = {},
): Promise<TakenSnapshot> {
  const find = options.find;
  const findText = find?.text.trim() ?? "";
  const findRegex = find?.regex === true;
  const findMax = find
    ? Math.min(
        MAX_FIND_RESULTS,
        Math.max(MIN_FIND_RESULTS, Math.floor(find.maxResults ?? DEFAULT_FIND_RESULTS)),
      )
    : MAX_SNAPSHOT_NODES;
  const raw = (await page.evaluate(
    ({ maxChars, maxNodes, findText, findRegex }) => {
      const clean = (value: string): string => (value ?? "").replace(/\s+/g, " ").trim();
      const truncate = (value: string, max: number): string =>
        value.length > max ? `${value.slice(0, max)}…` : value;
      const escapeAttr = (value: string): string => value.replace(/"/g, "'");

      const INTERACTIVE_ROLES = new Set([
        "button",
        "link",
        "textbox",
        "searchbox",
        "checkbox",
        "radio",
        "combobox",
        "listbox",
        "option",
        "menuitem",
        "menuitemcheckbox",
        "menuitemradio",
        "tab",
        "slider",
        "spinbutton",
        "switch",
        "treeitem",
      ]);
      const STRUCTURAL_ROLES = new Set([
        "dialog",
        "alertdialog",
        "alert",
        "status",
        "navigation",
        "main",
        "banner",
        "contentinfo",
        "form",
        "search",
        "region",
        "article",
        "table",
        "row",
        "cell",
        "columnheader",
        "rowheader",
        "tablist",
        "menu",
        "menubar",
        "tree",
        "toolbar",
        "progressbar",
        "meter",
      ]);
      const SKIP_TAGS = new Set([
        "script",
        "style",
        "noscript",
        "template",
        "meta",
        "link",
        "head",
        "svg",
        "canvas",
      ]);
      const SEMANTIC_SELECTOR =
        'a[href],button,input,textarea,select,summary,[contenteditable="true"],[role],h1,h2,h3,h4,h5,h6,img[alt]';

      let matcher: ((text: string) => boolean) | null = null;
      if (findText) {
        if (findRegex) {
          try {
            const regex = new RegExp(findText, "i");
            matcher = (text: string) => regex.test(text);
          } catch {
            const needle = findText.toLowerCase();
            matcher = (text: string) => text.toLowerCase().includes(needle);
          }
        } else {
          const needle = findText.toLowerCase();
          matcher = (text: string) => text.toLowerCase().includes(needle);
        }
      }
      const matches = (text: string): boolean => !matcher || matcher(text);

      document
        .querySelectorAll("[data-native-agent-ref]")
        .forEach((el) => el.removeAttribute("data-native-agent-ref"));

      const isVisible = (el: Element): boolean => {
        if (el.closest('[aria-hidden="true"]')) {
          return false;
        }
        const htmlEl = el as HTMLElement;
        if (htmlEl.hidden) {
          return false;
        }
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const resolveRole = (
        el: Element,
        tag: string,
        explicitRole: string,
        inputType: string,
      ): string => {
        if (explicitRole) {
          return explicitRole;
        }
        if (tag === "a") {
          return el.hasAttribute("href") ? "link" : "";
        }
        if (tag === "button" || tag === "summary") {
          return "button";
        }
        if (tag === "select") {
          return "combobox";
        }
        if (tag === "textarea") {
          return "textbox";
        }
        if (tag === "input") {
          if (inputType === "checkbox") {
            return "checkbox";
          }
          if (inputType === "radio") {
            return "radio";
          }
          if (
            inputType === "submit" ||
            inputType === "button" ||
            inputType === "reset" ||
            inputType === "image"
          ) {
            return "button";
          }
          if (inputType === "range") {
            return "slider";
          }
          return "textbox";
        }
        if (tag === "img") {
          return el.getAttribute("alt") ? "img" : "";
        }
        if (/^h[1-6]$/.test(tag)) {
          return "heading";
        }
        if ((el as HTMLElement).isContentEditable) {
          return "textbox";
        }
        return "";
      };

      const elementName = (el: Element, tag: string, inputType: string): string => {
        const direct = ["aria-label", "title", "placeholder"]
          .map((attr) => el.getAttribute(attr) ?? "")
          .find((value) => value.trim().length > 0);
        if (direct) {
          return clean(direct);
        }
        if (tag === "img") {
          return clean(el.getAttribute("alt") ?? "");
        }
        const formEl = el as HTMLInputElement;
        if (formEl.labels && formEl.labels.length > 0) {
          const labelText = clean(formEl.labels[0]?.innerText || formEl.labels[0]?.textContent || "");
          if (labelText) {
            return labelText;
          }
        }
        if (tag === "input" || tag === "textarea" || tag === "select") {
          if (tag === "input" && ["submit", "button", "reset"].includes(inputType)) {
            const value = clean((el as HTMLInputElement).value || "");
            if (value) {
              return value;
            }
          }
          const nameAttr = clean(el.getAttribute("name") ?? "");
          if (nameAttr) {
            return nameAttr;
          }
        }
        return clean((el as HTMLElement).innerText || el.textContent || "").slice(0, 80);
      };

      const lines: string[] = [];
      const refs: Array<{ ref: string; label: string }> = [];
      let counter = 0;
      let textCount = 0;
      let nodeCount = 0;
      let totalChars = 0;
      let truncated = false;

      const tryPush = (line: string, refEl?: Element, label?: string): boolean => {
        if (nodeCount >= maxNodes || totalChars + line.length > maxChars) {
          truncated = true;
          return false;
        }
        if (refEl) {
          counter += 1;
          const ref = `e${counter}`;
          refEl.setAttribute("data-native-agent-ref", ref);
          refs.push({ ref, label: label ?? "" });
        }
        lines.push(line);
        nodeCount += 1;
        totalChars += line.length + 1;
        return true;
      };

      const pushText = (rawText: string): void => {
        if (truncated) {
          return;
        }
        const snippet = truncate(clean(rawText), 200);
        if (!snippet) {
          return;
        }
        if (!matches(snippet)) {
          return;
        }
        if (textCount >= 100) {
          truncated = true;
          return;
        }
        textCount += 1;
        tryPush(`- text: ${snippet}`);
      };

      const hasSemanticDescendant = (el: Element): boolean =>
        Boolean(el.querySelector(SEMANTIC_SELECTOR));

      const serializeInteractive = (el: Element, tag: string, role: string, inputType: string): void => {
        const label = elementName(el, tag, inputType);
        let extras = "";
        if (role === "link" || tag === "a") {
          const href = (el as HTMLAnchorElement).href || el.getAttribute("href") || "";
          if (href) {
            extras += ` url=${truncate(href, 140)}`;
          }
        }
        if ((role === "textbox" || role === "searchbox" || role === "spinbutton") && tag === "input") {
          if (inputType !== "password") {
            const value = clean((el as HTMLInputElement).value || "");
            extras += ` value="${escapeAttr(truncate(value, 60))}"`;
          } else {
            extras += " [password]";
          }
        } else if (tag === "textarea") {
          const value = clean((el as HTMLTextAreaElement).value || "");
          extras += ` value="${escapeAttr(truncate(value, 60))}"`;
        }
        if ((el as HTMLInputElement).disabled) {
          extras += " [disabled]";
        }
        if (inputType === "checkbox" || inputType === "radio") {
          if ((el as HTMLInputElement).checked) {
            extras += " [checked]";
          }
        }
        if (tag === "select") {
          const select = el as HTMLSelectElement;
          const options = Array.from(select.options)
            .slice(0, 10)
            .map((option) => clean(option.label || option.value))
            .filter(Boolean);
          const selected = Array.from(select.selectedOptions)
            .map((option) => clean(option.label || option.value))
            .filter(Boolean);
          extras += ` options=[${options
            .map((item) => `"${escapeAttr(truncate(item, 40))}"`)
            .join(", ")}]`;
          if (selected.length > 0) {
            extras += ` selected="${escapeAttr(truncate(selected.join(", "), 80))}"`;
          }
        }
        const namePart = label ? ` "${escapeAttr(truncate(label, 80))}"` : "";
        if (!matches(`${role} ${label} ${extras}`)) {
          return;
        }
        const nextRef = `e${counter + 1}`;
        tryPush(`- ${role}${namePart}${extras} [ref=${nextRef}]`, el, label);
      };

      const walk = (el: Element): void => {
        if (truncated) {
          return;
        }
        if (!(el instanceof HTMLElement)) {
          return;
        }
        const tag = el.tagName.toLowerCase();
        if (SKIP_TAGS.has(tag)) {
          return;
        }
        if (!isVisible(el)) {
          return;
        }
        const inputType = tag === "input" ? (el as HTMLInputElement).type.toLowerCase() : "";
        if (tag === "input" && (inputType === "hidden" || inputType === "file")) {
          return;
        }
        const explicitRole =
          (el.getAttribute("role") ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        const role = resolveRole(el, tag, explicitRole, inputType);

        if (role && INTERACTIVE_ROLES.has(role)) {
          serializeInteractive(el, tag, role, inputType);
          return;
        }
        if (role === "heading") {
          const text = clean((el as HTMLElement).innerText || el.textContent || "");
          if (text && matches(text)) {
            tryPush(`- heading "${escapeAttr(truncate(text, 80))}" [level=${tag[1]}]`);
          }
          return;
        }
        if (role === "img") {
          const alt = clean(el.getAttribute("alt") ?? "");
          if (alt && matches(alt)) {
            tryPush(`- img "${escapeAttr(truncate(alt, 80))}"`);
          }
          return;
        }
        if (role && STRUCTURAL_ROLES.has(role)) {
          const name = clean(el.getAttribute("aria-label") || el.getAttribute("title") || "");
          if (matches(`${role} ${name}`)) {
            tryPush(`- ${role}${name ? ` "${escapeAttr(truncate(name, 80))}"` : ""}`);
          }
        }
        if (!hasSemanticDescendant(el)) {
          pushText((el as HTMLElement).innerText || el.textContent || "");
          return;
        }
        for (const child of Array.from(el.childNodes)) {
          if (truncated) {
            break;
          }
          if (child.nodeType === Node.TEXT_NODE) {
            pushText(child.textContent ?? "");
          } else if (child.nodeType === Node.ELEMENT_NODE) {
            walk(child as Element);
          }
        }
      };

      if (document.body) {
        walk(document.body);
      }

      return { lines, refs, truncated };
    },
    {
      maxChars: find ? MAX_FIND_CHARS : MAX_SNAPSHOT_CHARS,
      maxNodes: findMax,
      findText,
      findRegex,
    },
  )) as RawSnapshot;

  const [url, title] = await Promise.all([
    Promise.resolve(page.url()),
    page.title().catch(() => ""),
  ]);
  const bodyLines =
    raw.lines.length > 0
      ? raw.lines
      : [find ? "（未找到匹配内容）" : "（页面没有可识别的交互元素或文本）"];
  if (raw.truncated) {
    bodyLines.push(
      find
        ? "…（匹配结果较多或页面较大，已截断；可换更精确的关键词）"
        : "…（页面结构较大，已截断；请优先关注当前可见区域或使用 browser_find 精确查找）",
    );
  }
  return {
    url,
    title,
    text: bodyLines.join("\n"),
    truncated: raw.truncated,
    refs: Array.isArray(raw.refs) ? raw.refs : [],
    matched: raw.lines.length,
  };
}
