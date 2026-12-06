import { common, createLowlight } from "lowlight";
import { Marked, Renderer } from "marked";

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

renderer.code = ({ lang, text }) =>
  `<pre><code>${highlightCode(text, lang?.split(/\s+/)[0])}</code></pre>`;

const marked = new Marked({ renderer, gfm: true });
export const renderMarkdown = (source: string) => marked.parse(source, { async: false });
