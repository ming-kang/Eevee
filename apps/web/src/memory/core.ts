import {
  MEMORY_SOURCES,
  type MemoryOrder,
  type MemorySearchQuery,
  type MemorySource,
  type MemoryZoomNode,
  type RouterMemoryStatus,
} from "@eevee/protocol";

export { MEMORY_SOURCES };

export type HighlightPart = { readonly text: string; readonly hit: boolean };

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function boundary(text: string, index: number, direction: -1 | 1): number {
  const at = Math.min(Math.max(index, 0), text.length);
  if (at > 0 && at < text.length && isHigh(text.charCodeAt(at - 1)) && isLow(text.charCodeAt(at)))
    return at + direction;
  return at;
}

export function highlightParts(
  text: string,
  start: number,
  matches: readonly (readonly [number, number])[],
): HighlightPart[] {
  const parts: HighlightPart[] = [];
  let at = 0;
  for (const [from, to] of [...matches].sort((a, b) => a[0] - b[0])) {
    const begin = Math.max(boundary(text, from - start, -1), at);
    const end = boundary(text, to - start, 1);
    if (end <= begin) continue;
    if (begin > at) parts.push({ text: text.slice(at, begin), hit: false });
    parts.push({ text: text.slice(begin, end), hit: true });
    at = end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}

export type MemoryNotice = "rebuilding" | "no-dreamer" | "failing";

export function memoryNotice(status: RouterMemoryStatus): MemoryNotice | undefined {
  if (!status.ready) return "rebuilding";
  if (!status.active) return "no-dreamer";
  if (status.failed > 0 || status.lastError !== undefined) return "failing";
  return undefined;
}

export type NodeKind = "raw" | "concat" | "summary" | "pending" | "blocked";

export const nodeKind = (node: Pick<MemoryZoomNode, "state" | "form">): NodeKind =>
  node.state === "ready" ? (node.form ?? "raw") : node.state;

export const isReadyKind = (kind: NodeKind | undefined): boolean =>
  kind === "raw" || kind === "concat" || kind === "summary";

export function needsRefresh(
  kind: NodeKind | undefined,
  children: readonly Pick<MemoryZoomNode, "state">[] | undefined,
): boolean {
  if (children === undefined || !isReadyKind(kind)) return true;
  return children.some((child) => child.state !== "ready");
}

const LABEL = /^(\d+)(?:\+(\d+))?$/;

export type SpanLabel = { readonly label: string; readonly start: number; readonly size: number };

export function spanLabel(label: string): SpanLabel | undefined {
  const match = LABEL.exec(label);
  if (match === null) return undefined;
  const start = Number(match[1]);
  const size = match[2] === undefined ? 1 : Number(match[2]);
  return { label: `${start}+${size}`, start, size };
}

export type ViewLine = { readonly span?: SpanLabel; readonly head: string; readonly text: string };

export function viewLine(line: string): ViewLine {
  const split = line.indexOf(" | ");
  const head = split === -1 ? line : line.slice(0, split);
  const text = split === -1 ? "" : line.slice(split + 3);
  const span = spanLabel(head.split(" ")[0] ?? "");
  return span === undefined ? { head, text } : { span, head, text };
}

export type SearchForm = {
  readonly query: string;
  readonly sources: readonly MemorySource[];
  readonly ticketId: string;
  readonly since: string;
  readonly until: string;
  readonly order: MemoryOrder;
};

export const EMPTY_SEARCH: SearchForm = {
  query: "",
  sources: [],
  ticketId: "",
  since: "",
  until: "",
  order: "newest",
};

export function searchQuery(form: SearchForm, cursor?: number): MemorySearchQuery {
  const query = form.query.trim();
  const ticketId = form.ticketId.trim();
  return {
    ...(query === "" ? {} : { query }),
    ...(form.sources.length === 0 || form.sources.length === MEMORY_SOURCES.length
      ? {}
      : { sources: MEMORY_SOURCES.filter((source) => form.sources.includes(source)) }),
    ...(ticketId === "" ? {} : { ticketId }),
    ...(form.since === "" ? {} : { since: form.since }),
    ...(form.until === "" ? {} : { until: form.until }),
    ...(form.order === "newest" ? {} : { order: form.order }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export function toggleSource(
  sources: readonly MemorySource[],
  source: MemorySource,
): MemorySource[] {
  return sources.includes(source)
    ? sources.filter((item) => item !== source)
    : MEMORY_SOURCES.filter((item) => item === source || sources.includes(item));
}
