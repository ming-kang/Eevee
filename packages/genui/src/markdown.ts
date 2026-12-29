import { isBlank } from "./blank.ts";
import { chartFields, chartNumber, rowKey, selectedRow } from "./chart-selection.ts";
import { compile } from "./compile.ts";
import { CATALOG } from "./components.ts";
import { calendarDay } from "./dates.ts";
import { isViewNode, render, type ViewNode } from "./render.ts";
import { createStateStore } from "./state.ts";
import { isTicketId, placeholderTicket } from "./ticket.ts";
import { durationText, withUnit } from "./units.ts";
import { FAILED_TAG, UNKNOWN_TAG } from "./values.ts";

type Node = Exclude<ViewNode, string>;
/** Gathers where the text really links to. */
type Links = Set<unknown>;
type Column = { key: string; label: string; unit?: string };

const INLINE = new Set(["Row", "Text", "Code", "Link", "Badge", "Ticket", "Formula"]);
const CONTROLS = new Set([
  "Select",
  "Slider",
  "Number",
  "Input",
  "DatePicker",
  "TimePicker",
  "Steps",
]);
const MISSING = "[…]";

const literal = (text: unknown) =>
  tidy(String(text ?? "")).replace(/[\\`*[\]<~]|&(?=#?\w+;)|(?<!\w)_|_(?!\w)/g, "\\$&");
const plainLine = (text: unknown) =>
  literal(text).replace(/^(?:\d{1,9}(?=[.)]\s)|(?=(?:[-+]|#{1,6})\s|>))/, "$&\\");
const image = ({ src, alt }: Node["props"]) =>
  src === undefined
    ? MISSING
    : `![${literal(alt)}](${String(src).replace(/[()&]/g, (char) => (char === "(" ? "%28" : char === ")" ? "%29" : "%26"))})`;

const tidy = (text: string) => text.replace(/\s+/g, " ").trim();
const measure = (value: unknown, unit: unknown) =>
  withUnit(String(value), typeof unit === "string" ? unit : undefined, " ");
const field = (item: unknown, key: string) =>
  item && typeof item === "object" ? (item as Record<string, unknown>)[key] : undefined;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const cell = (value: unknown, links: Links) =>
  tidy(inline(value, links)).replaceAll("|", "\\|") || " ";
const table = (heads: string[], rows: string[][]) =>
  [heads, heads.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");

function columns(value: unknown): Column[] {
  return list(value).map((item) => {
    if (typeof item !== "object") return { key: String(item), label: String(item) };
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

const cardTitle = (props: Node["props"]) =>
  props.onClick ? `${props.selected ? "☑" : "☐"} ${props.title}` : props.title;

function revision({ before, after }: Node["props"], compact = false) {
  if (before === after)
    return compact
      ? literal(before)
      : String(before)
          .split(/\r\n?|\n/)
          .map(plainLine)
          .join("\n");
  const lines = (value: unknown, mark: string) => {
    if (!value) return "";
    if (compact) return `${mark} ${literal(value)}`;
    return String(value)
      .split(/\r\n?|\n/)
      .map((line) => (line.trim() ? `> ${mark} ${literal(line)}` : ">"))
      .join("\n");
  };
  return [lines(before, "−"), lines(after, "+")].filter(Boolean).join(compact ? " · " : "\n");
}

function inline(value: unknown, links: Links = new Set()): string {
  if (
    value === undefined ||
    value === null ||
    typeof value === "boolean" ||
    typeof value === "function"
  )
    return "";
  if (typeof value === "string" || typeof value === "number") return tidy(String(value));
  if (Array.isArray(value))
    return tidy(
      value
        .map((item) => inline(item, links))
        .filter(Boolean)
        .join(" "),
    );
  if (!isViewNode(value) || typeof value === "string") return "";
  const { tag, props, children } = value;
  const text = () => {
    const content = children
      .map((child, index) => {
        if (typeof child === "string") return child;
        return `${typeof children[index - 1] === "object" ? " " : ""}${inline(child, links)}`;
      })
      .join("");
    return tag === "Text" && content.includes("\n")
      ? content.trim().split(/\r?\n/).map(tidy).join("  \n")
      : tidy(content);
  };
  if (tag === "Code") return `\`${text()}\``;
  if (tag === "Formula") return `$${tidy(String(props.tex))}$`;
  if (tag === "Link" || tag === "Ticket") links.add(props.href);
  if (tag === "Link") return `[${text() || props.href}](${props.href})`;
  if (tag === "Ticket") return `[${String(props.href).replace(/^eevee:/, "")}](${props.href})`;
  if (tag === "Image") return image(props);
  if (tag === "Svg") return drawing(value).join(" · ");
  if (tag === "Card") return [cardTitle(props), text()].filter(Boolean).join(": ");
  if (tag === "Diff") return revision(props, true);
  if (tag === "Figure") return [text(), literal(props.caption)].filter(Boolean).join(" – ");
  if (tag === "Checkbox") return `${props.checked ? "☑" : "☐"} ${props.label}`;
  if (tag === "Button") return "";
  if (tag === "Tabs")
    return children
      .map((child) =>
        isPanel(child)
          ? [panelName(value, child), inline(child, links)].filter(Boolean).join(": ")
          : inline(child, links),
      )
      .filter(Boolean)
      .join("; ");
  if (tag === FAILED_TAG || tag === UNKNOWN_TAG) return MISSING;
  if (INLINE.has(tag) || children.length > 0) return text();
  return block(value, links).join(" ");
}

function control({ tag, props }: Node): string {
  if (tag === "Steps") return `${props.label}: ${Number(props.index) + 1} / ${props.count}`;
  if (tag === "Checkbox") return `- [${props.checked ? "x" : " "}] ${props.label}`;
  const chosen = list(props.options).find(
    (option) => (typeof option === "object" ? field(option, "value") : option) === props.value,
  );
  const shown =
    tag === "Select"
      ? (field(chosen, "label") ?? props.value)
      : (props.valueText ?? measure(props.value, props.unit));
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

/** Whether a row is picked, or undefined for a row that can't be. */
function picked({ selected }: Node["props"], row: unknown): boolean | undefined {
  const id = rowKey(row, "id");
  return id !== undefined ? [selected].flat().includes(id) : undefined;
}

function chartSelection(node: Node): string[] {
  const { title, selected, unit, xLabel, yLabel } = node.props;
  if (selected == null) return [];
  const data = list(node.props.data);
  const { x, selectBy, separate, series, clock } = chartFields(data, node.props);
  const row = data[selectedRow(data, selectBy, selected) ?? -1];
  if (row === undefined) return [];
  const values = series.map(({ key, label }) => {
    const value = chartNumber(field(row, key), clock);
    const shown =
      value === undefined ? "—" : clock ? durationText(value, unit) : measure(value, unit);
    if (series.length > 1) return `${label} ${shown}`;
    return yLabel ? `${yLabel} ${shown}` : shown;
  });
  const horizontal = separate ? [`${xLabel ?? x} ${rowKey(row, x) ?? "—"}`] : [];
  return [`${title}: ${[selected, ...horizontal, ...values].join(", ")}`];
}

function handleValue({ label, valueText, axis, x, y }: Node["props"]): string {
  return `${label}: ${valueText ?? (axis === "x" ? x : axis === "y" ? y : [x, y].join(", "))}`;
}

function drawing(node: Node): string[] {
  const labels = new Set<string>();
  const controls: string[] = [];
  function visit(child: ViewNode) {
    if (typeof child === "string") return;
    if (child.tag === "Svg.Text") labels.add(literal(child.children.join("")));
    else if (child.tag === "Svg.Handle") controls.push(literal(handleValue(child.props)));
    else if (child.tag === "Svg.Region")
      controls.push(`${child.props.selected ? "☑ " : ""}${literal(child.props.label)}`);
    else if (child.tag === "Svg.Group") child.children.forEach(visit);
  }
  node.children.forEach(visit);
  return [literal(node.props.label), [...labels].join(" · "), ...controls].filter(Boolean);
}

export function viewElements(tree: ViewNode): Node[] {
  return nodesIn(tree);
}

export function controlValues(tree: ViewNode): string[] {
  return viewElements(tree).flatMap((node) => {
    const { tag, props } = node;
    if (tag === "Checkbox") return [inline(node)];
    if (tag === "Calendar" && props.selected && props.onSelect)
      return [`${props.title}: ${props.selected}`];
    if (tag === "Diff" && props.onChange) return [`${props.label}: ${props.after || "—"}`];
    if (tag === "Card" && props.selected) return [`☑ ${props.title}`];
    if (isLed(node)) return openPanel(node);
    if (tag === "Svg.Handle") return [handleValue(props)];
    if (tag === "Svg")
      return node.children.flatMap((child) =>
        typeof child === "object" && child.tag === "Svg.Region" && child.props.selected
          ? [`${props.label}: ${child.props.label}`]
          : [],
      );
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

function block(node: Node, links: Links): string[] {
  const { tag, props, children } = node;
  const titled = (title: unknown) => [
    ...(title ? [`**${title}**`] : []),
    ...blocks(children, links),
  ];
  switch (tag) {
    case FAILED_TAG:
    case UNKNOWN_TAG:
      return [MISSING];
    case "Card":
      return titled(cardTitle(props));
    case "Details":
      return titled(props.title);
    case "Tabs":
      return children.flatMap((child) =>
        isPanel(child)
          ? [`**${panelName(node, child)}**`, ...blocks(child.children, links)]
          : blocks([child], links),
      );
    case "Image":
      return [image(props)];
    case "Figure":
      return [...blocks(children, links), plainLine(props.caption)];
    case "Alert":
      return blocks(children, links).map((text) => `> ${text}`);
    case "List":
      return [
        children
          .map((child, index) => `${props.ordered ? `${index + 1}.` : "-"} ${inline(child, links)}`)
          .join("\n"),
      ];
    case "Calendar": {
      const end = calendarDay(String(props.start), Number(props.duration));
      const time = props.startHour ? ` ${props.startHour}` : "";
      const selected = props.selected ? ` · ☑ ${props.selected}` : "";
      return [`${props.title}: ${props.start}${time} → ${end}${time}${selected}`];
    }
    case "Stat":
      return [
        `${props.label}: ${measure(props.value, props.unit)}${props.note ? ` (${props.note})` : ""}`,
      ];
    case "Progress": {
      const max = Number(props.max ?? 100);
      return [
        `${props.label}: ${max > 0 ? `${Math.round((Number(props.value) / max) * 100)}%` : "—"}`,
      ];
    }
    case "Select":
    case "DatePicker":
    case "TimePicker":
    case "Steps":
    case "Slider":
    case "Number":
    case "Checkbox":
      return [control(node)];
    case "Input":
      return [
        control(node)
          .split(/\r\n?|\n/)
          .map(plainLine)
          .join("\n"),
      ];
    case "Button":
      return [];
    case "Table": {
      const heads = columns(props.columns);
      const marks = props.selected !== undefined;
      const rows = list(props.rows).map((row) => {
        const cells = heads.map(({ key, unit }) => {
          const text = cell(field(row, key), links);
          return typeof field(row, key) === "number" ? measure(text, unit) : text;
        });
        const mark = picked(props, row);
        return marks ? [mark === undefined ? " " : mark ? "☑" : "☐", ...cells] : cells;
      });
      return [table([...(marks ? [" "] : []), ...heads.map(({ label }) => label)], rows)];
    }
    case "Chart": {
      const data = list(props.data);
      const { x, selectBy, separate, series, clock, headings } = chartFields(data, props);
      const chosen = selectedRow(data, selectBy, props.selected);
      const mark = (index: number) => (chosen === undefined ? [] : [index === chosen ? "☑" : "☐"]);
      const heads = [
        ...(chosen === undefined ? [] : [" "]),
        ...(separate ? [selectBy] : []),
        String(props.xLabel ?? (props.type === "scatter" || separate ? x : "")),
        ...series.map(({ label }, index) => {
          const name = headings[index] || label;
          return props.unit ? `${name} (${props.unit})` : name;
        }),
      ];
      return [
        `**${props.title}**`,
        table(
          heads,
          data.map((row, index) => [
            ...mark(index),
            ...(separate ? [cell(field(row, selectBy), links)] : []),
            cell(field(row, x), links),
            ...series.map(({ key }) => {
              const value = field(row, key);
              const seconds = clock ? chartNumber(value, true) : undefined;
              return seconds !== undefined ? durationText(seconds, props.unit) : cell(value, links);
            }),
          ]),
        ),
      ];
    }
    case "Sparkline": {
      const values = list(props.values).map((n) =>
        typeof n === "number" ? measure(n, props.unit) : "—",
      );
      return [`${literal(props.label)}: ${values.join(", ")}`];
    }
    case "Timeline": {
      const items = list(props.items);
      const unit = typeof field(items[0], "start") === "number" ? props.unit : undefined;
      return [
        items
          .map((item) => {
            const [start, end] = [field(item, "start"), field(item, "end")];
            return `- ${field(item, "label")}: ${measure(end === undefined ? start : `${start} – ${end}`, unit)}`;
          })
          .join("\n"),
      ];
    }
    case "Mock":
      return [wireframe(node).join("\n")];
    case "Svg":
      return drawing(node);
    case "Diff":
      return [revision(props)];
    case "Formula":
      return [`$$\n${String(props.tex).trim()}\n$$`];
    case "Row":
    case "Text":
    case "Code":
    case "Link":
    case "Badge":
    case "Ticket":
      return children.some((child) => typeof child !== "string" && !INLINE.has(child.tag))
        ? blocks(children, links)
        : [inline(node, links)];
    default:
      return blocks(children, links);
  }
}

function blocks(children: readonly ViewNode[], links: Links): string[] {
  const out: string[] = [];
  for (const child of children) {
    const parts = typeof child === "string" ? [tidy(child)] : block(child, links);
    out.push(...parts.filter((part) => part.trim() !== ""));
  }
  return out;
}

const projected = (tree: ViewNode, links: Links): string =>
  (typeof tree === "string" ? [tree] : blocks(tree.children, links)).join("\n\n");

export const viewMarkdown = (tree: ViewNode): string => projected(tree, new Set());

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
  const links: Links = new Set();
  const text = projected(tree, links);
  const sources = [...tickets]
    .filter((id) => isTicketId(id) && !links.has(`eevee:${id}`))
    .map((id) => `[${id}](eevee:${id})`);
  return [text, ...sources].filter(Boolean).join("\n\n");
}
