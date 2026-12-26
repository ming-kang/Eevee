import { type ComponentSpec, type FieldSpec, isGiven, MAYBE, type PropSpec } from "./catalog.ts";
import { chartKeyProblem, type RowKey, rowKey } from "./chart-selection.ts";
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
  readonly example?: string;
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
const unbounded = { type: "number", doc: "Unbounded when omitted." } as const;
const step = { type: "number", default: 1 } as const;
const mockPart = {
  label: { type: "string" },
  size: { type: "number", default: 1, doc: "Share of the parent relative to its siblings." },
} as const;

export const CATALOG = {
  Card: {
    summary:
      "Bordered group that sets related content apart from the rest. Stacks its children. Never nest Cards.",
    group: "layout",
    props: { title: { type: "string" } },
    children: "any",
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
    example: `<Tabs>
  <Tabs.Panel label="Before"><Text>The Router polls every 5 seconds.</Text></Tabs.Panel>
  <Tabs.Panel label="After"><Text>The Engine pushes each change.</Text></Tabs.Panel>
</Tabs>`,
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
      "Plain text; Markdown is not parsed. Nest Text to style part of a line. A strong Text on its own line is a subheading.",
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
  Link: {
    summary: "Opens an http(s) URL or any eevee: link.",
    group: "content",
    props: { href: { type: "link", required: true } },
    children: "text",
    topic: "eevee-objects",
    example: `<Link href="eevee:w-42/report">Worker report</Link>`,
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
        shorthand: "string",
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
    example: `<Table
  sortable
  columns={["package", { key: "size", label: "Bundle", unit: "kB" }]}
  rows={[{ package: "web", size: 812 }, { package: "cli", size: 96 }]}
/>`,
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
        shorthand: "string",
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
    props: {
      ...numeric,
      min: { type: "number", default: 0 },
      max: { type: "number", default: 100 },
      step,
      unit,
    },
    children: "none",
    topic: "inputs",
  },
  Number: {
    summary: "Enter an exact number.",
    group: "input",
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
    summary: "Short text, such as a filter or a name.",
    group: "input",
    props: {
      value: { type: "string", required: true },
      onChange: { type: "function", required: true, doc: "Receives the new string." },
      label,
      placeholder: { type: "string" },
    },
    children: "none",
    topic: "inputs",
  },
  Image: {
    summary:
      "Image file from a workspace, shown whole. The user can click it to open the file. Use it when an image belongs in a layout or follows a choice; otherwise use a Markdown image.",
    group: "visual",
    props: {
      src: {
        type: "image",
        required: true,
        doc: "eevee:file/path. Write each link out whole in the block; it can't be assembled.",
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
  Chart: {
    summary: "Bar, line, or pie chart.",
    group: "visual",
    props: {
      type: { type: "enum", values: ["bar", "line", "pie"], required: true },
      title: { type: "string", required: true, doc: "Says what is measured." },
      data: {
        type: "array",
        required: true,
        fields: {},
        shownBy: ["x", "y"],
        doc: "One flat record per category or point.",
      },
      x: {
        type: "string",
        required: true,
        doc: "Key of the category, or of the slice name in a pie.",
      },
      y: {
        type: "any",
        required: true,
        shorthand: "string",
        fields: column,
        doc: "Key of a number, or an array of up to 4 series. A pie takes one key.",
      },
      unit,
      selected: { type: "key", doc: "The x value of the row to mark, unformatted." },
      onSelect: {
        type: "function",
        doc: "Lets the user pick a row. Receives its x value, so pass the setter of selected.",
      },
    },
    children: "none",
    check({ data, x, selected, onSelect }, _, clash) {
      if (!isGiven(selected) && !isGiven(onSelect)) return undefined;
      if (!Array.isArray(data) || typeof x !== "string") return undefined;
      const problem = chartKeyProblem(data, x, clash);
      return problem === undefined ? undefined : { problem, drop: ["selected", "onSelect"] };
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
    summary: "Live Ticket card: title, status, and progress.",
    group: "eevee",
    props: { href: { type: "link", required: true, doc: "eevee:t-1" } },
    children: "none",
    topic: "eevee-objects",
    example: `<Ticket href="eevee:t-1" />`,
  },
} as const satisfies Readonly<Record<string, DocumentedComponent>>;

export type ComponentName = keyof typeof CATALOG;

export const REPLACEMENTS = {
  Divider: "Remove it; Card and Column already space their children.",
  Heading: "Use <Card title> or <Text strong>.",
  Img: "Use <Image>.",
  Icon: "Use words, or <Badge tone>.",
  Segmented: "Use <Select>; it shows a few short options as segments.",
  Switch: "Use <Checkbox>.",
  Textarea: "Use <Input> for short text; longer text belongs in the composer.",
  Worker: 'Use <Link href="eevee:w-42">.',
  File: 'Use <Link href="eevee:file/path">.',
  Delivery: "Use <Link> with the delivery link returned by ticket accept.",
} as const satisfies Readonly<Record<string, string>>;
