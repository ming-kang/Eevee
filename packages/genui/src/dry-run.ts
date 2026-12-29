import type { Clash } from "./catalog.ts";
import { chartSeries, rowKey } from "./chart-selection.ts";
import { compile } from "./compile.ts";
import { calendarDay } from "./dates.ts";
import { type Diagnostic, losesContent } from "./errors.ts";
import { svgBox } from "./geometry.ts";
import { stepPoint } from "./handle.ts";
import type { Misreads } from "./interpreter.ts";
import { LIMITS } from "./limits.ts";
import { type Host, type Rendered, Renderer, type RenderOptions, type ViewNode } from "./render.ts";
import { createStateStore } from "./state.ts";
import { placeholderTicket, unknownTicket } from "./ticket.ts";
import { isRecord } from "./values.ts";

export type Interaction = {
  readonly tag: string;
  readonly kind: "selection" | "change";
  readonly diagnostic: Diagnostic;
  readonly hint?: string;
};

export type Checked = Pick<Rendered, "shown" | "diagnostics"> & {
  /** False when something is wrong, even if the user misses nothing. */
  readonly sound: boolean;
  readonly interaction?: Interaction;
};

type Bounds = ReturnType<typeof svgBox>;
type Fields = Record<string, unknown>;

function nextChoice(tag: string, props: Fields) {
  if (Array.isArray(props.selected)) return;
  const chart = tag === "Chart";
  const rows = chart ? props.data : props.rows;
  if (!Array.isArray(rows)) return;
  const series = chart ? chartSeries(props.type, props.y) : undefined;
  for (const row of rows) {
    if (series && (!isRecord(row) || !series.some(({ key }) => row[key] != null))) continue;
    const key = rowKey(row, chart ? (props.selectBy ?? props.x) : "id");
    if (key !== undefined && key !== props.selected) return key;
  }
}

function nextValue(tag: string, props: Fields, box: Bounds) {
  switch (tag) {
    case "Checkbox":
      return !props.checked;
    case "Select":
      if (!Array.isArray(props.options)) return;
      for (const option of props.options) {
        const value = isRecord(option) ? option.value : option;
        if (value !== props.value) return value;
      }
      return;
    case "Steps": {
      const { count, index } = props;
      if (typeof count !== "number" || typeof index !== "number" || count <= 1) return;
      return index + 1 < count ? index + 1 : index - 1;
    }
    case "Slider": {
      const { min = 0, max = 100, step = 1, value } = props;
      if (min !== value) return min;
      if (typeof min !== "number" || typeof max !== "number" || typeof step !== "number") return;
      return Number.isSafeInteger((max - min) / step) ? max : undefined;
    }
    case "Svg.Handle": {
      const { x, y, step = 1, axis = "both" } = props;
      if (!box || typeof x !== "number" || typeof y !== "number" || typeof step !== "number")
        return;
      if (axis !== "x" && axis !== "y" && axis !== "both") return;
      const key =
        axis === "y"
          ? y < box.y + box.height
            ? "ArrowDown"
            : "ArrowUp"
          : x < box.x + box.width
            ? "ArrowRight"
            : "ArrowLeft";
      return stepPoint(box, { x, y, step, axis }, key, false);
    }
  }
}

function chartHint(props: Fields) {
  const intro = props.selectBy
    ? "onSelect receives the key under selectBy. Look up the row by that value."
    : "onSelect receives the x value. Look up the source row by that value.";
  const x = props.selectBy ?? props.x;
  const y = chartSeries(props.type, props.y)[0]?.key;
  const field = /^[A-Za-z_][A-Za-z0-9_]{0,30}$/;
  if (typeof x !== "string" || !field.test(x) || !y || !field.test(y)) return intro;
  return [
    intro,
    `If your selected state holds that key, selected.${x} and selected.${y} cannot work. Use the matching row for every field:`,
    `const row = rows.find(r => r.${x} === selected)`,
    `{row && <Text>{row.${x}}: {row.${y}}</Text>}`,
  ].join("\n");
}

type Change = Pick<Interaction, "tag" | "kind"> & { run: () => void; hint?: () => string };

function firstChange(node: ViewNode, box?: Bounds): Change | undefined {
  if (typeof node === "string") return;
  const { tag, props, children } = node;
  const { onSelect, selected, onChange, onClick } = props;
  if (tag === "Tabs") {
    let open: ViewNode | undefined;
    for (const panel of children) {
      if (typeof panel === "string" || panel.tag !== "Tabs.Panel") continue;
      if (typeof onChange !== "function") return firstChange(panel, box);
      const { value } = panel.props;
      if (typeof value === "string" && value !== props.value)
        return { tag, kind: "change", run: () => onChange(value) };
      if (value === props.value) open = panel;
    }
    return open ? firstChange(open, box) : undefined;
  }
  if (tag === "Card" && typeof onClick === "function" && !selected)
    return { tag, kind: "change", run: () => onClick(undefined) };
  if (typeof onSelect === "function") {
    if (tag === "Calendar" && typeof props.start === "string") {
      const day = calendarDay(props.start, selected === props.start ? 1 : 0);
      if (day)
        return {
          tag,
          kind: "selection",
          run: () => onSelect(day),
          hint: () => "onSelect receives a date string in YYYY-MM-DD format.",
        };
    }
    if (tag === "Svg.Region" && !selected)
      return { tag, kind: "selection", run: () => onSelect(undefined) };
    if (tag === "Chart" || tag === "Table") {
      const key = nextChoice(tag, props);
      if (key !== undefined)
        return {
          tag,
          kind: "selection",
          run: () => onSelect(key),
          hint: () =>
            tag === "Chart"
              ? chartHint(props)
              : "onSelect receives the row id. Look up the row by that value.",
        };
    }
  }
  if (typeof onChange === "function") {
    const value = nextValue(tag, props, box);
    if (value !== undefined) return { tag, kind: "change", run: () => onChange(value) };
  }
  const bounds =
    tag === "Svg" ? svgBox(typeof props.viewBox === "string" ? props.viewBox : undefined) : box;
  for (const child of children) {
    const change = firstChange(child, bounds);
    if (change) return change;
  }
}

function tryChange(checking: Renderer, tree: ViewNode): Checked["interaction"] {
  if (checking.tickets.size) return;
  const change = firstChange(tree);
  if (!change) return;
  const { options, program } = checking;
  let diagnostic: Diagnostic | undefined;
  options.onDiagnostic = (issue) => {
    if (losesContent(issue)) diagnostic ??= issue;
  };
  change.run();
  if (!diagnostic && options.state.touched().length) {
    const next = new Renderer(program, options, checking.clash, "report").render();
    diagnostic = next.diagnostics.find(losesContent);
  }
  if (!diagnostic) return;
  const { tag, kind, hint } = change;
  return { tag, kind, diagnostic, hint: hint?.() };
}

export function interactionMessage({ diagnostic, hint }: Interaction, cause = diagnostic): string {
  const { message, phase, offset } = cause;
  if (
    !hint ||
    phase !== diagnostic.phase ||
    offset !== diagnostic.offset ||
    message !== diagnostic.message
  )
    return message;
  const room = LIMITS.messageChars - message.length - 1;
  const help = hint.length <= room ? hint : hint.split("\n", 1)[0];
  return help && help.length <= room ? `${message} ${help}` : message;
}

/**
 * Renders with the values of every Ticket unknown, so both sides of a condition on one are checked.
 * That also puts things side by side that never are, so a clash counts only if a known Ticket leads
 * to it too. What it finds is advice for the author; only a real run decides what the user sees.
 */
export function check(
  source: string,
  {
    catalog,
    replacements,
    tryInteraction,
  }: Pick<RenderOptions, "catalog" | "replacements"> & { tryInteraction?: boolean } = {},
): Checked {
  const program = compile(source);
  const prepare = (useTicket: Host["useTicket"], clash: Clash, misreads?: Misreads) => {
    const host = { useTicket, draft() {}, open() {}, copy() {} };
    const options = { state: createStateStore(), host, catalog, replacements };
    return new Renderer(program, options, clash, misreads);
  };
  let certain: Set<string> | undefined;
  const clash: Clash = (id) => {
    if (!certain) {
      const found = new Set<string>();
      prepare(placeholderTicket, (other) => {
        found.add(other);
        return false;
      }).render();
      certain = found;
    }
    return certain.has(id);
  };
  const checking = prepare(unknownTicket, clash, "report");
  const { shown, diagnostics, tree } = checking.render();
  if (shown === "whole") {
    const interaction = tryInteraction && tryChange(checking, tree);
    return { shown, sound: !interaction, diagnostics, ...(interaction && { interaction }) };
  }
  // The page goes on without the field, so only a run that does too tells what is left to see.
  const seen = checking.vm.misread.size
    ? prepare(unknownTicket, clash, "ignore").render().shown
    : shown;
  return { shown: seen, sound: false, diagnostics };
}
