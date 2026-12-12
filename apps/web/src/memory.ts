import type {
  MemoryDreamerStatus,
  MemoryForestNode,
  MemoryForestResponse,
  MemoryPulse,
  MemorySearchHit,
  MemoryTurnCall,
} from "@eevee/protocol";
import { plainText } from "./markdown-text.ts";
import type { ToolStep } from "./transcript.ts";

export function memoryDreamerState(status: MemoryDreamerStatus) {
  if (status.failing) return "failing";
  if (!status.active) return "unavailable";
  if (status.inFlight || status.queuedLeaves || status.queuedMerges || status.retrying)
    return "busy";
  return "ready";
}

export function memoryLeafLabel(id: number) {
  return `${id}+1`;
}

export function highlightMemorySnippet(snippet: string, query: string) {
  const patterns = new Set<string>();
  for (const raw of query.match(/[\p{L}\p{N}\p{M}_@#$%./\\:-]+/gu) ?? []) {
    const literal = raw.replace(/^:+/, "").replace(/[.:]+$/, "");
    if (!/[\p{L}\p{N}]/u.test(literal)) continue;
    if (/[@#$%./\\:]/.test(literal)) {
      patterns.add(literal.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"));
      continue;
    }
    const parts = literal
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
      .split(/[ _-]+/)
      .filter(Boolean);
    if (parts.length > 1) patterns.add(parts.join("[ _-]*"));
    for (const part of parts) patterns.add(part);
  }
  if (!patterns.size) return [{ text: snippet, highlighted: false }];
  const pattern = new RegExp([...patterns].sort((a, b) => b.length - a.length).join("|"), "giu");
  const segments: { text: string; highlighted: boolean }[] = [];
  let end = 0;
  for (const match of snippet.matchAll(pattern)) {
    if (match.index > end)
      segments.push({ text: snippet.slice(end, match.index), highlighted: false });
    segments.push({ text: match[0], highlighted: true });
    end = match.index + match[0].length;
  }
  if (end < snippet.length) segments.push({ text: snippet.slice(end), highlighted: false });
  return segments;
}

const SNIPPET_LEAD_CHARS = 24;

export function focusMemorySnippet(
  segments: readonly { text: string; highlighted: boolean }[],
): { text: string; highlighted: boolean }[] {
  const first = segments.findIndex(({ highlighted }) => highlighted);
  const lead = first > 0 ? (segments[0]?.text ?? "") : "";
  if (lead.length <= SNIPPET_LEAD_CHARS) return [...segments];
  const tail = lead.slice(-SNIPPET_LEAD_CHARS);
  const space = tail.search(/\s/);
  const kept = space < 0 ? tail : tail.slice(space + 1);
  return [{ text: `…${kept}`, highlighted: false }, ...segments.slice(first)];
}

const CALL_STATUS = {
  done: "done",
  failed: "failed",
  unknown: "unpaired",
} as const satisfies Record<MemoryTurnCall["status"], ToolStep["status"]>;

/** A turn's calls as transcript steps, so Memory shows them the way the conversation did. */
export function memoryCallSteps(label: string, calls: readonly MemoryTurnCall[]): ToolStep[] {
  return calls.map((call, index) => ({
    key: `${label}:${index}`,
    name: call.tool,
    args: call.args,
    output: call.output ?? "",
    ...(call.details === undefined ? {} : { details: call.details }),
    status: CALL_STATUS[call.status],
  }));
}

/** The tool whose call or result holds a hit's best match; undefined when the words matched. */
export function memoryHitTool(hit: Pick<MemorySearchHit, "matches">) {
  return hit.matches[0]?.tool;
}

/**
 * How many sheets sit under a span's card: one message is a single sheet, and each level of the
 * forest roughly doubles the messages, so two levels add one sheet, capped at three.
 */
export function stackDepth(n: number) {
  return Math.min(3, Math.ceil(Math.log2(Math.max(1, n)) / 2));
}

const KIND_PREFIX = /^(?:user|assistant|tool):\s*/i;
const FIRST_SENTENCE = /^[\s\S]*?(?:[。！？；]|[.!?](?=\s|$))/u;

/** A row's title: plain text of the first sentence, without the kind prefix or Markdown marks. */
export function memoryTitle(text: string, max = 120) {
  const line = plainText(text.replace(KIND_PREFIX, ""));
  if (!line) return "";
  const first = (FIRST_SENTENCE.exec(line)?.[0] ?? line).trim().replace(/[。；：.;:]$/u, "");
  const chars = [...first];
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : first;
}

/** Prose for the detail view: the line without its kind prefix. */
export function memoryBody(text: string) {
  return text.replace(KIND_PREFIX, "").trim();
}

type MemoryRowGroup =
  | { readonly kind: "raw"; readonly key: "raw"; readonly items: readonly MemoryForestNode[] }
  | {
      readonly kind: "day";
      readonly key: string;
      readonly at: number;
      readonly items: readonly MemoryForestNode[];
    };

export function memoryDayKey(at: number) {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const spanAt = (span: MemoryForestNode) => span.endAt ?? span.at ?? span.startAt;

/**
 * What Router reads right now, oldest first: the compacted view, then the raw messages after it.
 * Together they cover the conversation once, so this is the only list the page needs.
 */
export function memoryRouterView(
  forest: Pick<MemoryForestResponse, "activeView" | "recent">,
): MemoryForestNode[] {
  return [...forest.activeView, ...forest.recent];
}

/** Newest first: the raw tail as one group, then the summarized spans by the day they end. */
export function groupMemoryRows(
  forest: Pick<MemoryForestResponse, "activeView" | "recent">,
): MemoryRowGroup[] {
  const groups: MemoryRowGroup[] = [];
  if (forest.recent.length) {
    groups.push({ kind: "raw", key: "raw", items: [...forest.recent].reverse() });
  }
  let current: { kind: "day"; key: string; at: number; items: MemoryForestNode[] } | undefined;
  for (const span of [...forest.activeView].reverse()) {
    const at = spanAt(span);
    const key = at === undefined ? "unknown" : memoryDayKey(at);
    if (current?.key !== key) {
      current = { kind: "day", key, at: at ?? 0, items: [] };
      groups.push(current);
    }
    current.items.push(span);
  }
  return groups;
}

type MemorySpanRef = { readonly start: number; readonly n: number; readonly label: string };

export function parseMemoryLabel(label: string): MemorySpanRef | undefined {
  const match = /^(\d+)\+(\d+)$/.exec(label);
  if (!match) return undefined;
  const start = Number(match[1]);
  const n = Number(match[2]);
  if (n < 1 || (n & (n - 1)) !== 0 || start % n !== 0) return undefined;
  return { start, n, label };
}

const ref = (start: number, n: number): MemorySpanRef => ({ start, n, label: `${start}+${n}` });

/**
 * The chain from a Router-view span down to `label`, outermost first and excluding `label`
 * itself. Empty when `label` is itself in the view, or when no view span contains it.
 */
export function memoryAncestors(label: string, view: ReadonlySet<string>): MemorySpanRef[] {
  const span = parseMemoryLabel(label);
  if (span === undefined || view.has(label)) return [];
  const chain: MemorySpanRef[] = [];
  let n = span.n;
  let start = span.start;
  while (n < 2 ** 30) {
    n *= 2;
    start -= start % n;
    const parent = ref(start, n);
    chain.unshift(parent);
    if (view.has(parent.label)) return chain;
  }
  return [];
}

/**
 * Earlier and later neighbours: along the Router view for spans in it, otherwise the
 * same-sized sibling spans of the forest.
 */
export function memoryNeighbours(
  label: string,
  order: readonly string[],
  leafCount: number,
): { readonly earlier?: string; readonly later?: string } {
  const index = order.indexOf(label);
  if (index >= 0) {
    return {
      ...(index > 0 ? { earlier: order[index - 1] } : {}),
      ...(index < order.length - 1 ? { later: order[index + 1] } : {}),
    };
  }
  const span = parseMemoryLabel(label);
  if (span === undefined) return {};
  const earlier = span.start - span.n;
  const later = span.start + span.n;
  return {
    ...(earlier >= 0 ? { earlier: ref(earlier, span.n).label } : {}),
    ...(later + span.n <= leafCount ? { later: ref(later, span.n).label } : {}),
  };
}

/** Changes whenever the forest's shape does, so the panel refetches only then. */
export function memoryPulseKey(pulse: MemoryPulse | undefined) {
  if (pulse === undefined) return "";
  return [
    pulse.leafCount,
    pulse.nodeCount,
    pulse.pendingLeaves,
    pulse.pendingMerges,
    pulse.viewId ?? -1,
    pulse.inFlight,
    pulse.retrying,
    pulse.failing ? 1 : 0,
  ].join(":");
}
