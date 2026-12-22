import { showDiagramSource } from "./diagrams.ts";
import type { Translate } from "./i18n-core.ts";
import { showError, showToast } from "./toast.tsx";

function toggleCollapsed(button: HTMLButtonElement, fence: Element, t: Translate) {
  const collapsed = fence.getAttribute("data-collapsed") !== "true";
  fence.setAttribute("data-collapsed", String(collapsed));
  button.setAttribute("aria-expanded", String(!collapsed));
  button.textContent = collapsed
    ? t("Show {count} more lines", { count: Number(button.dataset.hiddenLines) })
    : t("Collapse");
  if (collapsed) fence.scrollIntoView({ block: "nearest" });
}

async function copyCode(button: HTMLButtonElement, fence: Element, t: Translate) {
  const code = fence.querySelector("pre code")?.textContent;
  if (code === undefined || code === null) return;
  try {
    await navigator.clipboard.writeText(code);
    button.textContent = `✓ ${t("Copied")}`;
    showToast("Code copied");
  } catch {
    button.textContent = t("Copy failed");
    showError("Copy failed");
  }
  button.setAttribute("aria-label", button.textContent);
  window.setTimeout(() => {
    button.textContent = t("Copy");
    button.setAttribute("aria-label", t("Copy code"));
  }, 1500);
}

export function tableMarkdown(rows: readonly (readonly string[])[]): string {
  const [header = [], ...body] = rows.map((cells) =>
    cells.map((cell) => cell.trim().replace(/\s+/g, " ").replaceAll("|", "\\|")),
  );
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...body.map(line)].join("\n");
}

function tableHtml(rows: readonly (readonly string[])[]): string {
  const table = document.createElement("table");
  rows.forEach((cells, index) => {
    const row = table.insertRow();
    for (const cell of cells) {
      const node = document.createElement(index ? "td" : "th");
      node.textContent = cell.trim();
      row.append(node);
    }
  });
  return table.outerHTML;
}

async function copyTable(table: HTMLTableElement) {
  const rows = Array.from(table.rows, (row) =>
    Array.from(row.cells, (cell) => cell.textContent ?? ""),
  );
  const markdown = tableMarkdown(rows);
  const blob = (type: string, text: string) => new Blob([text], { type });
  try {
    if (typeof ClipboardItem === "undefined") await navigator.clipboard.writeText(markdown);
    else
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": blob("text/plain", markdown),
          "text/html": blob("text/html", tableHtml(rows)),
        }),
      ]);
    showToast("Table copied");
  } catch {
    showError("Copy failed");
  }
}

export function markdownAction(
  target: EventTarget,
  t: Translate,
  preview: (src: string, name: string) => void,
) {
  if (!(target instanceof Element)) return;
  const button = target.closest<HTMLButtonElement>("button[data-code-action]");
  if (!button) return;
  const action = button.dataset.codeAction;
  if (action === "image") {
    const image = button.querySelector("img");
    if (image) preview(image.src, button.dataset.name ?? (image.alt || t("Image")));
    return;
  }
  if (action === "copy-table") {
    const table = button.parentElement?.querySelector("table");
    if (table) void copyTable(table);
    return;
  }
  const fence = button.closest(".fenced-code");
  if (!fence) return;
  if (action === "expand") toggleCollapsed(button, fence, t);
  else if (action === "diagram")
    showDiagramSource(fence, fence.getAttribute("data-diagram") === "shown");
  else if (action === "wrap")
    button.setAttribute("aria-pressed", String(fence.classList.toggle("is-wrapped")));
  else void copyCode(button, fence, t);
}
