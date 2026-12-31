import { type ComponentSpec, type FieldSpec, isGiven, MAYBE, type PropSpec } from "./catalog.ts";
import {
  chartKeyProblem,
  chartValueProblem,
  type RowKey,
  rowKey,
  scatterProblem,
} from "./chart-selection.ts";
import { calendarDay, dateProblem, timeProblem } from "./dates.ts";
import { LIMITS } from "./limits.ts";
import { SVG_COMPONENTS } from "./svg.ts";
import { isDurationUnit } from "./units.ts";
import { type Rec, UNKNOWN } from "./values.ts";

type Documented = { readonly default?: unknown; readonly doc?: string };
export type DocumentedField = FieldSpec & Documented;
export type DocumentedProp = Omit<PropSpec, "fields"> &
  Documented & { readonly fields?: Readonly<Record<string, DocumentedField>> };
export type DocumentedComponent = Omit<ComponentSpec, "props"> & {
  readonly summary: string;
  readonly group: "layout" | "content" | "input" | "visual" | "eevee";
  readonly props: Readonly<Record<string, DocumentedProp>>;
  readonly topic?: string;
};

export const TONES = ["neutral", "success", "warning", "danger"] as const;
// Themes give accent a hue close to danger or success, so it marks a region, never a state.
export const REGION_TONES = ["neutral", "accent", "success", "warning", "danger"] as const;

const tone = { type: "enum", values: TONES, default: "neutral" } as const;
const regionTone = { type: "enum", values: REGION_TONES, default: "neutral" } as const;
const label = { type: "string", required: true } as const;
const unit = {
  type: "string",
  doc: "Shown with the number: a currency symbol goes before it, anything else after.",
} as const;
const column = {
  key: { type: "string", required: true },
  label: { type: "string", doc: "Defaults to the key." },
} as const;
const numeric = {
  value: { type: "number", required: true },
  onChange: { type: "function", required: true, doc: "Receives the new number." },
  label,
} as const;
const unbounded = { type: "number", strict: true, doc: "Unbounded when omitted." } as const;
const step = { type: "number", default: 1, strict: true } as const;

function numericCheck(slider: boolean): NonNullable<ComponentSpec["check"]> {
  return ({ value, min, max, step }) => {
    const low = min ?? (slider ? 0 : -Infinity);
    const high = max ?? (slider ? 100 : Infinity);
    const by = step ?? 1;
    if (
      typeof by !== "number" ||
      typeof low !== "number" ||
      typeof high !== "number" ||
      typeof value !== "number"
    )
      return;
    if (by <= 0 || (slider && by > high - low))
      return { problem: "step must be positive and fit the range", drop: ["value"] };
    if (value < low || value > high)
      return { problem: "value must be between min and max", drop: ["value"] };
    if (!slider) return;
    const ticks = (value - low) / by;
    if (!Number.isFinite(ticks) || Math.abs(ticks - Math.round(ticks)) > 1e-6)
      return {
        problem: "value must be reachable from min in whole steps. Use a smaller step for decimals",
        drop: ["value"],
      };
  };
}

function picker(summary: string, format: string, validate: (text: string) => string | undefined) {
  const field = { type: "string", validate, strict: true } as const;
  return {
    summary,
    group: "input",
    props: {
      label: { ...label, visible: true },
      value: { ...field, required: true, doc: `Use ${format} for value, min and max.` },
      min: field,
      max: field,
      onChange: { type: "function", required: true, doc: `Receives the new value as ${format}.` },
    },
    children: "none",
    topic: "inputs",
    check({ min, max, value }) {
      if (typeof value !== "string") return;
      if ((typeof min === "string" && value < min) || (typeof max === "string" && value > max))
        return { problem: "value must be within the given limits", drop: ["value"] };
    },
  } as const satisfies DocumentedComponent;
}
const revision = {
  ...label,
  validate: (text: string) =>
    text.length > LIMITS.revisionChars
      ? `is longer than ${LIMITS.revisionChars} characters. Compare a shorter passage`
      : undefined,
} as const;
const mockPart = {
  label: { type: "string" },
  size: { type: "number", default: 1, doc: "Share of the parent relative to its siblings." },
} as const;

export const CATALOG = {
  Card: {
    summary:
      "Group of related content. Give alternatives a title, selected and onClick to make them choices. Never nest Cards.",
    group: "layout",
    props: {
      title: { type: "string" },
      selected: { type: "boolean", awaited: true },
      onClick: {
        type: "function",
        awaited: true,
        doc: "Receives no arguments. Use a closure to choose this card.",
      },
    },
    children: "any",
    check({ title, selected, onClick }) {
      if (selected == null && onClick == null) return;
      const drop = ["selected", "onClick"];
      if (
        selected == null ||
        onClick == null ||
        title == null ||
        (typeof title === "string" && !title.trim())
      )
        return { problem: "a selectable card needs a title, selected and onClick together", drop };
      if (!isGiven(selected) || !isGiven(onClick) || !isGiven(title)) return { drop };
    },
  },
  Row: {
    summary: "Short items side by side. Wraps when narrow.",
    group: "layout",
    props: {
      justify: { type: "enum", values: ["start", "between", "end"], default: "start" },
    },
    children: "any",
  },
  Column: {
    summary: "Vertical stack inside a Row or Grid.",
    group: "layout",
    props: {},
    children: "any",
  },
  Grid: {
    summary: "Equal-width cells. Becomes one column when narrow.",
    group: "layout",
    props: { cols: { type: "number", default: 2, doc: "1 to 4." } },
    children: "any",
  },
  Tabs: {
    summary:
      "Views of the same subject, one at a time. It needs no state, unless something outside follows the view.",
    group: "layout",
    props: {
      label: { type: "string", doc: "What the tabs choose, for screen readers and quotes." },
      value: {
        type: "id",
        awaited: true,
        nullable: true,
        doc: "The value of the open panel, always text.",
      },
      onChange: {
        type: "function",
        awaited: true,
        doc: "Goes with value. Receives the value of the picked panel.",
      },
    },
    children: ["Tabs.Panel"],
    check(props, panels, clash) {
      const drop = ["value", "onChange"];
      const seen = new Set<string>();
      for (const panel of panels) {
        if (!isGiven(panel.value)) continue;
        const id = String(panel.value);
        if (seen.has(id) && clash(id))
          return {
            problem: `two panels have the value ${JSON.stringify(id.slice(0, 40))}; make each value different`,
            drop,
          };
        seen.add(id);
      }
      const { value, onChange } = props;
      const absent = (prop: unknown) => prop === undefined || prop === MAYBE;
      if (absent(value) && absent(onChange)) return undefined;
      if (value == null || onChange == null)
        return {
          problem:
            "value and onChange go together, and value is the value of a panel; leave both out if nothing else follows the view",
          drop,
        };
      if (panels.some((panel) => panel.value == null))
        return { problem: "with value, each Tabs.Panel needs its own value", drop };
      const known = isGiven(value) && isGiven(onChange);
      return known && panels.every((panel) => isGiven(panel.value)) ? undefined : { drop };
    },
  },
  "Tabs.Panel": {
    summary: "One tab.",
    group: "layout",
    props: {
      label: { type: "string", required: true, visible: true },
      value: { type: "id", awaited: true, doc: "Text that names the panel for the value of Tabs." },
    },
    children: "any",
  },
  Details: {
    summary: "Collapsed secondary content.",
    group: "layout",
    props: { title: { type: "string", required: true } },
    children: "any",
  },
  Text: {
    summary:
      "Plain text. Nest Text to style part of a line. An empty <br/> inside Text is a line break. A strong Text on its own line is a subheading.",
    group: "content",
    props: {
      strong: { type: "boolean", default: false },
      muted: { type: "boolean", default: false },
      tone,
    },
    children: "flow",
  },
  Code: {
    summary: "Inline identifier, path, or command.",
    group: "content",
    props: {},
    children: "text",
  },
  Diff: {
    summary:
      "Changes between two short passages of plain text. Readers can switch to either version.",
    group: "content",
    props: {
      before: revision,
      after: revision,
      label: { type: "string", visible: true, doc: "Name of the editable passage." },
      onChange: {
        type: "function",
        awaited: true,
        doc: "Allows editing after. Receives the revised string. Requires label.",
      },
    },
    children: "none",
    check({ before, after, label, onChange }) {
      if (onChange != null) {
        if (label == null || (typeof label === "string" && !label.trim()))
          return { problem: "an editable revision needs a label", drop: ["onChange"] };
        return;
      }
      if (
        typeof before === "string" &&
        typeof after === "string" &&
        !before.trim() &&
        !after.trim()
      )
        return { problem: "at least one version needs visible text", drop: ["before"] };
    },
  },
  Formula: {
    summary: "TeX that changes with the controls. Inline in Text, displayed on its own.",
    group: "content",
    props: {
      tex: {
        type: "string",
        required: true,
        visible: true,
        doc: "Omit dollar signs. In a JS string double each backslash.",
        validate: (tex) => {
          if (tex.length > 2048) return "is longer than 2048 characters. Split the equation";
          if (tex.includes("$")) return "takes TeX without dollar signs";
        },
      },
    },
    children: "none",
  },
  Link: {
    summary: "Opens an http(s) URL or any eevee: link.",
    group: "content",
    props: { href: { type: "link", required: true } },
    children: "text",
    topic: "eevee-objects",
  },
  List: {
    summary: "Bulleted or numbered list.",
    group: "content",
    props: { ordered: { type: "boolean", default: false } },
    children: ["List.Item"],
  },
  "List.Item": {
    summary: "One entry.",
    group: "content",
    props: {},
    children: "flow",
  },
  Table: {
    summary:
      "Rows that are computed, sortable, or selectable; up to 4 short columns fit. Otherwise use a Markdown table.",
    group: "content",
    props: {
      columns: {
        type: "array",
        required: true,
        shorthand: "key",
        fields: { ...column, unit: { type: "string" } },
      },
      rows: {
        type: "array",
        required: true,
        fields: {
          id: {
            type: "key",
            doc: "Text or a number, different on each row; a selection keeps its type. With onSelect, null marks a row that can't be picked.",
          },
        },
        shownBy: ["columns"],
        doc: "A cell is text, a number, or an element.",
      },
      sortable: { type: "boolean", default: false },
      selected: {
        type: "any",
        nullable: true,
        doc: "The id of the marked row, null for none, or an array of ids to let the user pick several. Leave it out when a click opens the row instead.",
      },
      onSelect: {
        type: "function",
        doc: "Receives the id of the row, or the new array for selected.",
      },
    },
    children: "none",
    check({ rows, selected, onSelect }, _, clash) {
      if ((!isGiven(selected) && !isGiven(onSelect)) || !Array.isArray(rows)) return undefined;
      const seen = new Set<RowKey>();
      for (const row of rows as Rec[]) {
        const id = rowKey(row, "id");
        if (id === undefined) continue;
        const name = JSON.stringify(id);
        if (seen.has(id) && clash(name))
          return {
            problem: `two rows have the id ${name.slice(0, 40)}, so a selection can't tell them apart; make each id different`,
            drop: ["selected", "onSelect"],
          };
        seen.add(id);
      }
      const says = ({ id }: Rec) => id === null || id === UNKNOWN;
      if (!isGiven(onSelect) || rows.length === 0 || seen.size > 0 || rows.some(says))
        return undefined;
      return {
        problem:
          "onSelect needs an id on each row it can pick, text or a number, and id: null on the others",
        drop: ["onSelect"],
      };
    },
  },
  Badge: {
    summary: "A state in a word or two, such as Passed. Use Code for names.",
    group: "content",
    props: { tone },
    children: "text",
  },
  Alert: {
    summary: "Notice that appears because of a control value, such as a limit exceeded.",
    group: "content",
    props: { tone: { ...tone, default: "warning" } },
    children: "flow",
  },
  Stat: {
    summary: "One headline number, such as a total the controls change.",
    group: "content",
    props: {
      label,
      value: { type: "scalar", required: true, doc: "Number or formatted string." },
      unit,
      note: { type: "string" },
      tone,
    },
    children: "none",
  },
  Progress: {
    summary: "Known share of a whole. Shows its own percentage.",
    group: "content",
    props: {
      value: { type: "number", required: true },
      max: { type: "number", default: 100 },
      label,
      tone,
    },
    children: "none",
  },
  Button: {
    summary: "Runs an action.",
    group: "input",
    props: {
      onClick: { type: "function", required: true },
      variant: { type: "enum", values: ["secondary", "primary"], default: "secondary" },
      disabled: { type: "boolean", default: false, strict: true },
    },
    children: "text",
    labelled: true,
    topic: "inputs",
  },
  Select: {
    summary: "Pick one option. Eevee shows a few short options as segments, more as a menu.",
    group: "input",
    props: {
      value: { type: "scalar", required: true, doc: "The value of one option." },
      onChange: { type: "function", required: true, doc: "Receives that option's value." },
      label,
      options: {
        type: "array",
        required: true,
        shorthand: "value",
        fields: {
          value: { type: "scalar", required: true },
          label: { type: "string", required: true },
        },
      },
    },
    children: "none",
    topic: "inputs",
  },
  Slider: {
    summary: "Explore a bounded number.",
    group: "input",
    check: numericCheck(true),
    props: {
      ...numeric,
      valueText: {
        type: "string",
        visible: true,
        doc: "Formatted reading such as 03:30, including its unit. Replaces the numeric readout.",
      },
      min: { type: "number", default: 0, strict: true },
      max: { type: "number", default: 100, strict: true },
      step,
      unit,
    },
    children: "none",
    topic: "inputs",
  },
  Steps: {
    summary: "Move through an ordered explanation or a set of exercises.",
    group: "input",
    props: {
      label: { ...label, visible: true },
      index: {
        type: "number",
        min: 0,
        required: true,
        doc: "Zero-based. Readers see 1 for index 0.",
      },
      count: { type: "number", min: 1, required: true },
      interval: {
        type: "number",
        min: 250,
        max: 10_000,
        strict: true,
        doc: "Show a play button for a timed demonstration. Milliseconds per step, 250 to 10000. Plays once on request.",
      },
      onChange: { type: "function", required: true, doc: "Receives the new zero-based index." },
    },
    children: "none",
    topic: "inputs",
    check({ index, count }) {
      if (typeof index !== "number" || typeof count !== "number") return;
      if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index >= count)
        return {
          problem: "index and count must be integers with 0 <= index < count",
          drop: ["index"],
        };
    },
  },
  Calendar: {
    group: "visual",
    topic: "inputs",
    summary: "Show the weeks spanned by a short schedule. Finish is addDays(start, duration).",
    props: {
      title: { ...label, visible: true },
      start: { ...label, validate: dateProblem, doc: "YYYY-MM-DD." },
      duration: {
        type: "number",
        required: true,
        min: 1,
        max: 31,
        doc: "Whole days from start to finish.",
      },
      startHour: {
        type: "string",
        validate: timeProblem,
        strict: true,
        doc: "Optional HH:mm, unchanged on the finish date.",
      },
      selected: {
        type: "string",
        validate: dateProblem,
        strict: true,
        doc: "Highlight one date from start through finish.",
      },
      onSelect: { type: "function", doc: "Receives a YYYY-MM-DD date in that range." },
    },
    children: "none",
    check({ start, duration, selected }) {
      if (typeof start !== "string" || typeof duration !== "number") return;
      if (!Number.isInteger(duration))
        return { problem: "duration must be a whole number of days", drop: ["duration"] };
      const end = calendarDay(start, duration);
      if (!end) return { problem: "the finish must be within years 1000 to 9999", drop: ["start"] };
      if (typeof selected === "string" && (selected < start || selected > end))
        return { problem: "selected must be between start and finish", drop: ["selected"] };
    },
  },
  DatePicker: picker(
    "Pick a calendar day, with optional inclusive limits.",
    "YYYY-MM-DD",
    dateProblem,
  ),
  TimePicker: picker(
    "Pick a local time within a day, with optional inclusive limits.",
    "HH:mm",
    timeProblem,
  ),
  Number: {
    summary: "Enter an exact number.",
    group: "input",
    check: numericCheck(false),
    props: { ...numeric, min: unbounded, max: unbounded, step, unit },
    children: "none",
    topic: "inputs",
  },
  Checkbox: {
    summary: "Turn one thing on or off.",
    group: "input",
    props: {
      checked: { type: "boolean", required: true },
      onChange: { type: "function", required: true, doc: "Receives the new boolean." },
      label,
    },
    children: "none",
    topic: "inputs",
  },
  Input: {
    summary: "Short text, such as a filter, name or note.",
    group: "input",
    props: {
      value: { type: "string", required: true },
      onChange: { type: "function", required: true, doc: "Receives the new string." },
      label,
      placeholder: { type: "string" },
      rows: { type: "number", min: 2, max: 8, doc: "Use 2 to 8 rows for a multiline note." },
    },
    children: "none",
    topic: "inputs",
    check({ rows }) {
      if (typeof rows === "number" && !Number.isInteger(rows))
        return { problem: "rows must be an integer from 2 to 8", drop: ["rows"] };
    },
  },
  Image: {
    summary:
      "Image file from a workspace, shown whole. The user can click it to open the file. Use it when an image belongs in a layout or follows a choice; otherwise use a Markdown image.",
    group: "visual",
    props: {
      src: {
        type: "image",
        required: true,
        doc: "eevee:work/shots/home.png or eevee:ws-2/shots/home.png. Write each link out whole in the block; it can't be assembled.",
      },
      alt: {
        type: "string",
        required: true,
        visible: true,
        doc: "What can be seen in it that matters here.",
      },
    },
    children: "none",
    topic: "images",
  },
  Figure: {
    summary: "Something to look at, such as an Image, Chart, or Mock, with a caption below it.",
    group: "visual",
    props: {
      caption: {
        type: "string",
        required: true,
        visible: true,
        doc: "Why it is worth a look; don't repeat alt or a chart's title.",
      },
    },
    children: "any",
    remark: true,
    topic: "images",
  },
  Sparkline: {
    summary:
      "A small trend for a table cell or next to a number. Use Chart for axes and interaction.",
    group: "visual",
    props: {
      label: { ...label, visible: true, doc: "Description for screen readers and text exports." },
      values: {
        type: "series",
        required: true,
        doc: "2 to 256 equally spaced numbers. A null breaks the line.",
      },
      unit,
      min: {
        type: "number",
        strict: true,
        doc: "Lower bound. Use the same bounds across rows to compare heights.",
      },
      max: { type: "number", strict: true, doc: "Upper bound. Without bounds, fits this series." },
      tone,
    },
    children: "none",
    topic: "charts",
    check({ values, min, max }) {
      if (!Array.isArray(values)) return;
      if (typeof min === "number" && typeof max === "number" && min >= max)
        return { problem: "min must be less than max", drop: ["values"] };
      if (
        values.some(
          (n) =>
            typeof n === "number" &&
            ((typeof min === "number" && n < min) || (typeof max === "number" && n > max)),
        )
      )
        return { problem: "min and max must cover all readings", drop: ["values"] };
    },
  },
  Chart: {
    summary: "Bar, line, scatter, or pie chart.",
    group: "visual",
    props: {
      type: { type: "enum", values: ["bar", "line", "scatter", "pie"], required: true },
      title: { type: "string", required: true, doc: "Says what is measured." },
      data: {
        type: "array",
        required: true,
        fields: {},
        shownBy: ["x", "y", "selectBy"],
        doc: "One flat record per category or point.",
      },
      x: {
        type: "string",
        required: true,
        doc: "Key of the category, of the numeric position in a scatter plot, or of the slice name in a pie.",
      },
      xLabel: {
        type: "string",
        doc: "Horizontal axis label. Include its unit for a scatter plot.",
      },
      yLabel: { type: "string", doc: "Vertical axis label. Put the unit in unit." },
      y: {
        type: "any",
        required: true,
        shorthand: "key",
        fields: column,
        doc: "Key of a number, or an array of up to 4 series. A pie takes one key.",
      },
      unit,
      format: {
        type: "enum",
        values: ["duration"],
        doc: "Show elapsed time from seconds, m:ss or h:mm:ss. For fixed fields set unit to m:ss, mm:ss, h:mm:ss or hh:mm:ss.",
      },
      selectBy: {
        type: "string",
        doc: "Key of a unique text or numeric field, for example a place name when x is not unique. Defaults to x.",
      },
      selected: { type: "key", doc: "The row's value under selectBy, or x by default." },
      onSelect: {
        type: "function",
        doc: "Lets the user pick a row. Receives the unformatted selection key. Pass the setter of selected.",
      },
    },
    children: "none",
    unknownProp: (name) =>
      name === "tooltip"
        ? "Remove tooltip from <Chart>. Point values are built in. For more detail, use onSelect to store the key and find the matching row. See eevee:guide/genui/charts."
        : undefined,
    check({ data, x, y, type, selected, onSelect, selectBy, format, unit }, _, clash) {
      if (type === "scatter" && Array.isArray(data) && typeof x === "string") {
        const problem = scatterProblem(data, x);
        if (problem) return { problem, drop: ["data"] };
      }
      const field = selectBy ?? x;
      if (
        (isGiven(selected) || isGiven(onSelect) || isGiven(selectBy)) &&
        Array.isArray(data) &&
        typeof field === "string"
      ) {
        const problem = chartKeyProblem(data, field, clash);
        if (problem) return { problem, drop: ["selected", "onSelect", "selectBy"] };
      }
      if (format === "duration" && isGiven(unit) && !isDurationUnit(unit))
        return {
          problem:
            'use seconds and omit unit or choose a pattern such as "m:ss" with format="duration"',
          drop: ["unit"],
        };
      if (Array.isArray(data) && isGiven(y)) {
        const problem = chartValueProblem(data, type, y, format, unit);
        if (problem) return { problem, drop: [] };
      }
    },
    topic: "charts",
  },
  Timeline: {
    summary: "Spans and moments on one time axis.",
    group: "visual",
    props: {
      items: {
        type: "array",
        required: true,
        fields: {
          label: { type: "string", required: true },
          start: { type: "moment", required: true },
          end: {
            type: "moment",
            doc: "Omit for a single moment. An end date includes that whole day.",
          },
          tone: { type: "enum", values: REGION_TONES },
        },
        doc: "One row each, in display order.",
      },
      unit: { type: "string", doc: 'For numeric positions, such as "week".' },
    },
    children: "none",
    topic: "charts",
  },
  ...SVG_COMPONENTS,
  Mock: {
    summary: "Wireframe for discussing a layout.",
    group: "visual",
    props: { frame: { type: "enum", values: ["desktop", "phone"], default: "desktop" } },
    children: ["Mock.Row", "Mock.Col", "Mock.Box", "Mock.Overlay"],
    topic: "mock",
  },
  "Mock.Row": {
    summary: "Places its parts left to right.",
    group: "visual",
    props: mockPart,
    children: ["Mock.Row", "Mock.Col", "Mock.Box"],
    topic: "mock",
  },
  "Mock.Col": {
    summary: "Places its parts top to bottom.",
    group: "visual",
    props: mockPart,
    children: ["Mock.Row", "Mock.Col", "Mock.Box"],
    topic: "mock",
  },
  "Mock.Box": {
    summary: "One labeled region.",
    group: "visual",
    props: { ...mockPart, tone: regionTone },
    children: "none",
    topic: "mock",
  },
  "Mock.Overlay": {
    summary: "Panel drawn over the rest, such as a sheet or dialog.",
    group: "visual",
    props: {
      label: { type: "string" },
      side: { type: "enum", values: ["bottom", "right", "center"], default: "bottom" },
      cover: { type: "number", default: 50, doc: "Percent of the frame it covers." },
      tone: regionTone,
    },
    children: ["Mock.Row", "Mock.Col", "Mock.Box"],
    topic: "mock",
  },
  Ticket: {
    summary: "Live Ticket card: title, body preview, and status.",
    group: "eevee",
    props: { href: { type: "link", required: true, doc: "eevee:t-1" } },
    children: "none",
    topic: "eevee-objects",
  },
} as const satisfies Readonly<Record<string, DocumentedComponent>>;

export type ComponentName = keyof typeof CATALOG;

export const REPLACEMENTS = {
  br: "Start another <Text> for a new line.",
  strong: "Use <Text strong>.",
  div: "Use <Column> for a stack or <Row> for a row.",
  svg: "Use <Svg> with a label and viewBox. See eevee:guide/genui/svg.",
  "Svg.Rectangle": "Use <Svg.Rect> with x, y, width and height. See eevee:guide/genui/svg.",
  Draggable: "Use <Svg.Handle> inside <Svg>. See eevee:guide/genui/svg.",
  LineChart: 'Use <Chart type="line" ... />. See eevee:guide/genui/charts.',
  BarChart: 'Use <Chart type="bar" ... />. See eevee:guide/genui/charts.',
  PieChart: 'Use <Chart type="pie" ... />. See eevee:guide/genui/charts.',
  Divider: "Remove it; Card and Column already space their children.",
  Heading: "Use <Card title> or <Text strong>.",
  Note: "Use <Text muted>.",
  Label: "Set the control's label prop or use a separate <Text>.",
  Img: "Use <Image>.",
  Icon: "Use words, or <Badge tone>.",
  Segmented: "Use <Select>; it shows a few short options as segments.",
  Switch: "Use <Checkbox>.",
  Textarea: "Use <Input rows={3}> for short notes. Longer text belongs in the composer.",
  Worker: 'Use <Link href="eevee:w-42">.',
  File: 'Use <Link href="eevee:work/src/main.ts">.',
  Delivery: 'Use <Link href="eevee:w-42/m-318"> to the Worker message that reports it.',
} as const satisfies Readonly<Record<string, string>>;
