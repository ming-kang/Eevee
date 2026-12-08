import katex from "katex";
import { common, createLowlight } from "lowlight";
import { Marked, type MarkedExtension, Renderer } from "marked";
import { isMap, parseDocument } from "yaml";
import { type Locale, translate } from "./i18n-core.ts";

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char] ?? char,
  );

const highlighter = createLowlight(common);

export function highlightCode(text: string, language?: string) {
  if (!language || !highlighter.registered(language)) return escapeHtml(text);
  const tree = highlighter.highlight(language, text);
  function render(nodes: typeof tree.children): string {
    return nodes
      .map((node) => {
        if (node.type === "text") return escapeHtml(node.value);
        if (node.type !== "element") return "";
        const classes = node.properties.className;
        return (
          '<span class="' +
          escapeHtml(Array.isArray(classes) ? classes.join(" ") : "") +
          '">' +
          render(node.children) +
          "</span>"
        );
      })
      .join("");
  }
  return render(tree.children);
}

const inlineMath = /^(?:\$([^\s$](?:\\[^\n]|[^$\\\n])*?)(?<!\s)\$(?![\d$])|\\\(([^\n]+?)\\\))/;
const displayMath = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/;

function math(
  level: "inline" | "block",
  pattern: RegExp,
): NonNullable<MarkedExtension["extensions"]>[number] {
  return {
    name: `${level}Math`,
    level,
    start: (source) => source.search(level === "inline" ? /\$|\\\(/ : /(?:^|\n)(?=\$\$|\\\[)/),
    tokenizer(source) {
      const result = pattern.exec(source);
      const content = result?.[1] ?? result?.[2];
      if (content?.trim() && result) {
        return { type: `${level}Math`, raw: result[0], text: content.trim() };
      }
    },
    renderer(token) {
      return katex.renderToString(token.text, {
        displayMode: level === "block",
        throwOnError: false,
        trust: false,
        maxExpand: 100,
      });
    },
  };
}

export function parseFrontmatter(source: string): {
  body: string;
  metadata: [string, string][];
} {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(source);
  if (match?.index !== 0) return { body: source, metadata: [] };
  const document = parseDocument(match[1] ?? "", { logLevel: "silent" });
  if (document.errors.length || (document.contents && !isMap(document.contents))) {
    return { body: source, metadata: [] };
  }
  try {
    const values = document.toJS({ maxAliasCount: 0 }) as Record<string, unknown> | null;
    const metadata = Object.entries(values ?? {}).map(([key, value]): [string, string] => [
      key,
      value === null ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value),
    ]);
    return { metadata, body: source.slice(match[0].length) };
  } catch {
    return { body: source, metadata: [] };
  }
}

function createMarkdown(locale: Locale, resolveImage?: (href: string) => string | undefined) {
  const renderer = new Renderer();
  const renderTable = renderer.table;
  renderer.table = function (table) {
    return `<div class="markdown-table">${renderTable.call(this, table)}</div>`;
  };
  renderer.html = ({ text }) => escapeHtml(text);
  renderer.link = function ({ href, tokens }) {
    const label = this.parser.parseInline(tokens);
    return /^(https?:\/\/|mailto:)/i.test(href)
      ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label;
  };
  renderer.image = ({ href, text }) => {
    const src = /^https:\/\//i.test(href) ? href : resolveImage?.(href);
    return src
      ? '<img src="' +
          escapeHtml(src) +
          '" alt="' +
          escapeHtml(text) +
          '" loading="lazy" referrerpolicy="no-referrer">'
      : escapeHtml(text);
  };
  renderer.code = ({ lang, text }) => {
    const language = lang?.trim().split(/\s+/)[0];
    return `<div class="fenced-code"><div class="fence-toolbar">
      <span>${escapeHtml(language || "code")}</span>
      <button type="button" class="transcript-action" data-code-action="wrap" aria-pressed="false" aria-label="${escapeHtml(translate(locale, "Wrap code"))}">${escapeHtml(translate(locale, "Wrap"))}</button>
      <button type="button" class="transcript-action" data-code-action="copy" aria-label="${escapeHtml(translate(locale, "Copy code"))}" aria-live="polite">${escapeHtml(translate(locale, "Copy"))}</button>
    </div><pre><code>${highlightCode(text, language)}</code></pre></div>`;
  };
  return new Marked(
    { renderer, gfm: true },
    {
      extensions: [math("block", displayMath), math("inline", inlineMath)],
    },
  );
}

const markdown = { en: createMarkdown("en"), "zh-CN": createMarkdown("zh-CN") };
export const renderMarkdown = (
  source: string,
  locale: Locale = "en",
  resolveImage?: (href: string) => string | undefined,
) =>
  (resolveImage ? createMarkdown(locale, resolveImage) : markdown[locale]).parse(source, {
    async: false,
  });
