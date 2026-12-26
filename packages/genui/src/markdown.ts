import { isBlank } from "./blank.ts";
import { selectedRow } from "./chart-selection.ts";
import { compile } from "./compile.ts";
import { CATALOG } from "./components.ts";
import { isViewNode, render, type ViewNode } from "./render.ts";
import { createStateStore } from "./state.ts";
import { isTicketId, placeholderTicket } from "./ticket.ts";
import { FAILED_TAG, UNKNOWN_TAG } from "./values.ts";

type Node = Exclude<ViewNode, string>;
type Column = { key: string; label: string; unit?: string };

const INLINE = new Set(["Row", "Text", "Code", "Link", "Badge", "Ticket"]);
const CONTROLS = new Set(["Select", "Slider", "Number", "Input"]);
const MISSING = "[…]";
const PREFIX_UNIT = /^[$€£¥₹₩]$/;

const literal = (text: unknown) =>
  tidy(String(text ?? "")).replace(/[\\`*[\]<~]|&(?=#?\w+;)|(?<!\w)_|_(?!\w)/g, "\\$&");
const image = ({ src, alt }: Node["props"]) =>
  src === undefined
    ? MISSING
    : `![${literal(alt)}](${String(src).replace(/[()&]/g, (char) => (char === "(" ? "%28" : char === ")" ? "%29" : "%26"))})`;

const tidy = (text: string) => text.replace(/\s+/g, " ").trim();
const withUnit = (value: unknown, unit: unknown) => {
  if (typeof unit !== "string" || !unit) return String(value);
  return PREFIX_UNIT.test(unit) ? `${unit}${value}` : `${value}${unit === "%" ? "" : " "}${unit}`;
};
const field = (item: unknown, key: string) =>
  item && typeof item === "object" ? (item as Record<string, unknown>)[key] : undefined;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const cell = (value: unknown) => inline(value).replaceAll("|", "\\|") || " ";
const table = (heads: string[], rows: string[][]) =>
  [heads, heads.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");

function columns(value: unknown): Column[] {
  return list(value).map((item) => {
    if (typeof item === "string") return { key: item, label: item };
    const key = String(field(item, "key") ?? "");
    const unit = field(item, "unit");
    return {
      key,
      label: String(field(item, "label") ?? key),
      ...(typeof unit === "string" && { unit }),
    };
  });
}

const isPanel = (child: ViewNode): child is Node =>
  typeof child === "object" && child.tag === "Tabs.Panel";
/** Whether the program chooses the panel of these Tabs; otherwise nothing here knows which is open. */
const isLed = ({ tag, props }: Node) => tag === "Tabs" && typeof props.value === "string";
const isOpen = (tabs: Node, panel: ViewNode) =>
  isLed(tabs) && isPanel(panel) && panel.props.value === tabs.props.value;

const panelName = (tabs: Node, panel: Node) =>
  `${isOpen(tabs, panel) ? "☑ " : ""}${panel.props.label}`;

function inline(value: unknown): string {
  if (
    value === undefined ||
    value === null ||
    typeof value === "boolean" ||
    typeof value === "function"
  )
    return "";
  if (typeof value === "string" || typeof value === "number") return tidy(String(value));
  if (Array.isArray(value)) return tidy(value.map(inline).filter(Boolean).join(" "));
  if (!isViewNode(value) || typeof value === "string") return "";
  const { tag, props, children } = value;
  const text = () =>
    tidy(
      children
        .map((child, index) => {
          if (typeof child === "string") return child;
          return `${typeof children[index - 1] === "object" ? " " : ""}${inline(child)}`;
        })
        .join(""),
    );
  if (tag === "Code") return `\`${text()}\``;
  if (tag === "Link") return `[${text() || props.href}](${props.href})`;
  if (tag === "Ticket") return `[${String(props.href).replace(/^eevee:/, "")}](${props.href})`;
  if (tag === "Image") return image(props);
  if (tag === "Figure") return [text(), literal(props.caption)].filter(Boolean).join(" – ");
  if (tag === "Checkbox") return `${props.checked ? "☑" : "☐"} ${props.label}`;
  if (tag === "Button") return "";
  if (tag === "Tabs")
    return children
      .map((child) =>
        isPanel(child)
          ? [panelName(value, child), inline(child)].filter(Boolean).join(": ")
          : inline(child),
      )
      .filter(Boolean)
      .join("; ");
  if (tag === FAILED_TAG || tag === UNKNOWN_TAG) return MISSING;
  if (INLINE.has(tag) || children.length > 0) return text();
  return block(value).join(" ");
}

function control({ tag, props }: Node): string {
  if (tag === "Checkbox") return `- [${props.checked ? "x" : " "}] ${props.label}`;
  const chosen = list(props.options).find(
    (option) => (typeof option === "object" ? field(option, "value") : option) === props.value,
  );
  const shown =
    tag === "Select" ? (field(chosen, "label") ?? props.value) : withUnit(props.value, props.unit);
  return shown === "" || shown === undefined ? "" : `${props.label}: ${shown}`;
}

function openPanel(tabs: Node): string[] {
  const open = tabs.children.find((child): child is Node => isOpen(tabs, child));
  const { label } = tabs.props;
  if (label) return [`${label}: ${open?.props.label ?? "—"}`];
  return open ? [String(open.props.label)] : [];
}

/** Leaves out the panels that are known to be closed. */
function nodesIn(value: unknown): Node[] {
  if (typeof value !== "object" || value === null) return [];
  if (Array.isArray(value)) return value.flatMap(nodesIn);
  if (!isViewNode(value) || typeof value === "string") return Object.values(value).flatMap(nodesIn);
  return [
    value,
    ...Object.values(value.props).flatMap(nodesIn),
    ...value.children
      .filter((child) => !isLed(value) || !isPanel(child) || isOpen(value, child))
      .flatMap(nodesIn),
  ];
}

/** The series a chart draws. */
const chartSeries = ({ props }: Node) =>
  columns(Array.isArray(props.y) ? props.y : [props.y]).slice(0, props.type === "pie" ? 1 : 4);

/** Whether a row is picked, or undefined for a row that can't be. */
function picked({ selected }: Node["props"], row: unknown): boolean | undefined {
  const id = field(row, "id");
  return typeof id === "string" ? [selected].flat().includes(id) : undefined;
}

function chartSelection(node: Node): string[] {
  const { title, data, x, selected, unit } = node.props;
  const row = list(data)[selectedRow(list(data), x, selected) ?? -1];
  if (row === undefined) return [];
  const series = chartSeries(node);
  const values = series.map(({ key, label }) => {
    const value = field(row, key);
    const shown = typeof value === "number" ? withUnit(value, unit) : "—";
    return series.length > 1 ? `${label} ${shown}` : shown;
  });
  return [`${title}: ${[selected, ...values].join(", ")}`];
}

export function controlValues(tree: ViewNode): string[] {
  return nodesIn(tree).flatMap((node) => {
    const { tag, props } = node;
    if (tag === "Checkbox") return [inline(node)];
    if (isLed(node)) return openPanel(node);
    if (CONTROLS.has(tag)) return [control(node)].filter(Boolean);
    if (tag === "Chart") return props.onSelect ? chartSelection(node) : [];
    if (tag !== "Table" || props.selected === undefined || !props.onSelect) return [];
    const [head] = columns(props.columns);
    const names = list(props.rows)
      .filter((row) => picked(props, row))
      .map((row) => (head && inline(field(row, head.key))) || String(field(row, "id")));
    return [`${head?.label}: ${names.join(", ") || "—"}`];
  });
}

function wireframe(node: Node, depth = 0): string[] {
  const label =
    node.props.label === undefined ? [] : [`${"  ".repeat(depth)}- ${node.props.label}`];
  return [
    ...label,
    ...node.children.flatMap((child) =>
      typeof child === "string" ? [] : wireframe(child, depth + label.length),
    ),
  ];
}

function block(node: Node): string[] {
  const { tag, props, children } = node;
  const titled = (title: unknown) => [...(title ? [`**${title}**`] : []), ...blocks(children)];
  switch (tag) {
    case FAILED_TAG:
    case UNKNOWN_TAG:
      return [MISSING];
    case "Card":
    case "Details":
      return titled(props.title);
    case "Tabs":
      return children.flatMap((child) =>
        isPanel(child)
          ? [`**${panelName(node, child)}**`, ...blocks(child.children)]
          : blocks([child]),
      );
    case "Image":
      return [image(props)];
    case "Figure":
      return [
        ...blocks(children),
        literal(props.caption).replace(/^(?:\d{1,9}(?=[.)]\s)|(?=(?:[-+]|#{1,6})\s|>))/, "$&\\"),
      ];
    case "Alert":
      return blocks(children).map((text) => `> ${text}`);
    case "List":
      return [
        children
          .map((child, index) => `${props.ordered ? `${index + 1}.` : "-"} ${inline(child)}`)
          .join("\n"),
      ];
    case "Stat":
      return [
        `${props.label}: ${withUnit(props.value, props.unit)}${props.note ? ` (${props.note})` : ""}`,
      ];
    case "Progress": {
      const max = Number(props.max ?? 100);
      return [
        `${props.label}: ${max > 0 ? `${Math.round((Number(props.value) / max) * 100)}%` : "—"}`,
      ];
    }
    case "Select":
    case "Slider":
    case "Number":
    case "Checkbox":
    case "Input":
      return [control(node)];
    case "Button":
      return [];
    case "Table": {
      const heads = columns(props.columns);
      const marks = props.selected !== undefined;
      const rows = list(props.rows).map((row) => {
        const cells = heads.map(({ key, unit }) => {
          const text = cell(field(row, key));
          return typeof field(row, key) === "number" ? withUnit(text, unit) : text;
        });
        const mark = picked(props, row);
        return marks ? [mark === undefined ? " " : mark ? "☑" : "☐", ...cells] : cells;
      });
      return [table([...(marks ? [" "] : []), ...heads.map(({ label }) => label)], rows)];
    }
    case "Chart": {
      const series = chartSeries(node);
      const x = String(props.x);
      const chosen = selectedRow(list(props.data), x, props.selected);
      const mark = (index: number) => (chosen === undefined ? [] : [index === chosen ? "☑" : "☐"]);
      const heads = [
        ...(chosen === undefined ? [] : [" "]),
        "",
        ...series.map(({ label }) => (props.unit ? `${label} (${props.unit})` : label)),
      ];
      return [
        `**${props.title}**`,
        table(
          heads,
          list(props.data).map((row, index) => [
            ...mark(index),
            cell(field(row, x)),
            ...series.map(({ key }) => cell(field(row, key))),
          ]),
        ),
      ];
    }
    case "Timeline":
      return [
        list(props.items)
          .map((item) => {
            const [start, end] = [field(item, "start"), field(item, "end")];
            return `- ${field(item, "label")}: ${withUnit(end === undefined ? start : `${start} – ${end}`, props.unit)}`;
          })
          .join("\n"),
      ];
    case "Mock":
      return [wireframe(node).join("\n")];
    case "Row":
    case "Text":
    case "Code":
    case "Link":
    case "Badge":
    case "Ticket":
      return children.some((child) => typeof child !== "string" && !INLINE.has(child.tag))
        ? blocks(children)
        : [inline(node)];
    default:
      return blocks(children);
  }
}

function blocks(children: readonly ViewNode[]): string[] {
  const out: string[] = [];
  for (const child of children) {
    const parts = typeof child === "string" ? [tidy(child)] : block(child);
    out.push(...parts.filter((part) => part.trim() !== ""));
  }
  return out;
}

export const viewMarkdown = (tree: ViewNode): string =>
  (typeof tree === "string" ? [tree] : blocks(tree.children)).join("\n\n");

/**
 * A block as Markdown in its first state, with links to the Tickets it reads; undefined when only
 * its source can be shown.
 */
export function genuiMarkdown(
  source: string,
  { locale, partial = false }: { readonly locale?: string; readonly partial?: boolean } = {},
): string | undefined {
  const tickets = new Set<string>();
  const host = {
    useTicket(id: string) {
      tickets.add(id);
      return placeholderTicket(id);
    },
    draft() {},
    open() {},
    copy() {},
  };
  const { tree, shown } = render(compile(source, { partial }), {
    state: createStateStore(),
    host,
    catalog: CATALOG,
    locale,
  });
  if (shown === "source" || (partial && isBlank(tree))) return undefined;
  const text = viewMarkdown(tree);
  const sources = [...tickets]
    .filter((id) => isTicketId(id) && !text.includes(`](eevee:${id})`))
    .map((id) => `[${id}](eevee:${id})`);
  return [text, ...sources].filter(Boolean).join("\n\n");
}
