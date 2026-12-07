import { common, createLowlight } from "lowlight";
import { Marked, Renderer } from "marked";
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

function createMarkdown(locale: Locale) {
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
  renderer.image = ({ href, text }) =>
    /^https:\/\//i.test(href)
      ? '<img src="' +
        escapeHtml(href) +
        '" alt="' +
        escapeHtml(text) +
        '" loading="lazy" referrerpolicy="no-referrer">'
      : escapeHtml(text);
  renderer.code = ({ lang, text }) => {
    const language = lang?.trim().split(/\s+/)[0];
    return `<div class="fenced-code"><div class="fence-toolbar">
      <span>${escapeHtml(language || "code")}</span>
      <button type="button" class="transcript-action" data-code-action="wrap" aria-pressed="false" aria-label="${escapeHtml(translate(locale, "Wrap code"))}">${escapeHtml(translate(locale, "Wrap"))}</button>
      <button type="button" class="transcript-action" data-code-action="copy" aria-label="${escapeHtml(translate(locale, "Copy code"))}" aria-live="polite">${escapeHtml(translate(locale, "Copy"))}</button>
    </div><pre><code>${highlightCode(text, language)}</code></pre></div>`;
  };
  return new Marked({ renderer, gfm: true });
}

const markdown = { en: createMarkdown("en"), "zh-CN": createMarkdown("zh-CN") };
export const renderMarkdown = (source: string, locale: Locale = "en") =>
  markdown[locale].parse(source, { async: false });
