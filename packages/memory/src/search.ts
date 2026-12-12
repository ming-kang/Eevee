import {
  type CallField,
  isTurnLeaf,
  type Leaf,
  type LeafFieldKind,
  type LeafKind,
  leafCalls,
} from "./leaf.ts";
import { oneLine } from "./text.ts";

export type MemorySearchMatch = "all" | "any";

export type MemorySearchOrder = "relevance" | "recent";

export type MemorySearchMatchOffset = {
  readonly term: string;
  readonly entry?: number;
  readonly field?: Exclude<LeafFieldKind, "prose">;
  readonly fieldOffset?: number;
  readonly tool?: string;
  readonly call?: number;
  readonly offset: number;
  readonly length: number;
};

export type MemorySearchOptions = {
  readonly query: string;
  readonly limit: number;
  readonly order?: MemorySearchOrder;
  readonly before?: number;
  readonly snapshot?: number;
  readonly offset?: number;
  readonly kind?: LeafKind;
  readonly tool?: string;
  readonly since?: number;
  readonly until?: number;
  readonly match?: MemorySearchMatch;
};

export type ZoomHint = {
  readonly call?: number;
  readonly field?: CallField;
  readonly offset: number;
  readonly length: number;
};

export type SearchHit = Leaf & {
  readonly snippet: string;
  readonly zoom?: ZoomHint;
  readonly matches: MemorySearchMatchOffset[];
  readonly snapshot: number;
};

export type MemorySearchPage = {
  readonly hits: SearchHit[];
  readonly ranked: boolean;
  readonly order: MemorySearchOrder;
  readonly more: boolean;
  readonly snapshot?: number;
  readonly nextBefore?: number;
  readonly nextOffset?: number;
};

function orderOf(options: MemorySearchOptions): MemorySearchOrder {
  if (options.order !== undefined) return options.order;
  return options.before !== undefined &&
    options.snapshot === undefined &&
    (options.offset ?? 0) === 0
    ? "recent"
    : "relevance";
}

const SNIPPET_CHARS = 240;
const ZOOM_WINDOW = 512;
const DAY_MS = 86_400_000;
const TERM_PATTERN = /[\p{L}\p{N}\p{M}_@#$%./\\:-]+/gu;
const HAS_WORD = /[\p{L}\p{N}]/u;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ZONELESS_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
const EPOCH_MS = /^\d+$/;

export function queryTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of query.match(TERM_PATTERN) ?? []) {
    const term = raw.replace(/^:+/, "").replace(/[.:]+$/, "");
    const lower = term.toLowerCase();
    if (!HAS_WORD.test(term) || seen.has(lower)) continue;
    seen.add(lower);
    terms.push(term);
  }
  return terms;
}

function originalRange(text: string, at: number, length: number): { at: number; length: number } {
  let raw = 0;
  let normalized = 0;
  let start = -1;
  for (const ch of text) {
    const width = ch.toLowerCase().length;
    if (start < 0 && normalized + width > at) start = raw;
    raw += ch.length;
    normalized += width;
    if (normalized >= at + length) break;
  }
  return { at: start, length: raw - start };
}

const zoomWindow = (total: number, at: number, length: number) => ({
  offset: Math.max(
    0,
    Math.min(Math.max(0, at) + Math.floor(length / 2) - ZOOM_WINDOW / 2, total - ZOOM_WINDOW),
  ),
  length: ZOOM_WINDOW,
});

function snippetAround(text: string, at: number, length: number) {
  const center = Math.max(0, at) + Math.floor(length / 2);
  const latest = Math.max(0, text.length - SNIPPET_CHARS);
  const start = Math.min(latest, Math.max(0, center - Math.floor(SNIPPET_CHARS / 2)));
  const slice = text.slice(start, start + SNIPPET_CHARS);
  return `${start > 0 ? "…" : ""}${oneLine(slice)}${start + SNIPPET_CHARS < text.length ? "…" : ""}`;
}

function zoomHint(leaf: Leaf, focus: MemorySearchMatchOffset): ZoomHint | undefined {
  if (!isTurnLeaf(leaf)) {
    return leaf.text.length > ZOOM_WINDOW
      ? zoomWindow(leaf.text.length, focus.offset, focus.length)
      : undefined;
  }
  if (focus.call === undefined || focus.field === undefined) {
    const prose = leaf.prose?.length ?? 0;
    return prose > ZOOM_WINDOW ? zoomWindow(prose, focus.offset, focus.length) : undefined;
  }
  const opened = leafCalls(leaf)[focus.call - 1];
  if (focus.field === "path") {
    const args = opened?.arguments ?? "";
    const term = leaf.text.slice(focus.offset, focus.offset + focus.length).toLowerCase();
    return {
      call: focus.call,
      field: "arguments",
      ...zoomWindow(args.length, Math.max(0, args.toLowerCase().indexOf(term)), focus.length),
    };
  }
  const total = opened?.[focus.field]?.length ?? 0;
  return {
    call: focus.call,
    field: focus.field,
    ...zoomWindow(total, focus.fieldOffset ?? 0, focus.length),
  };
}

export function searchLeaves(leaves: readonly Leaf[], options: MemorySearchOptions): SearchHit[] {
  return searchCandidates(
    leaves,
    options,
    Math.min(leaves.length, options.snapshot ?? options.before ?? leaves.length),
  );
}

type RankedHit = { hit: SearchHit; score: number; coverage: number };

export function searchCandidates(
  leaves: Iterable<Leaf>,
  options: MemorySearchOptions,
  snapshot: number,
): SearchHit[] {
  const terms = queryTerms(options.query).map((term) => term.toLowerCase());
  if (!terms.length || options.limit <= 0) return [];
  const phrase = terms.join(" ");
  const recent = orderOf(options) === "recent";
  const offset = Math.max(0, options.offset ?? 0);
  const ranked: RankedHit[] = [];
  const keep = offset + options.limit;
  const compare = (a: RankedHit, b: RankedHit) =>
    (recent ? 0 : b.coverage - a.coverage || b.score - a.score) || b.hit.index - a.hit.index;
  for (const leaf of leaves) {
    if (
      leaf.index >= snapshot ||
      leaf.at < (options.since ?? -Infinity) ||
      leaf.at > (options.until ?? Infinity)
    )
      continue;
    const fields = leaf.fields?.length
      ? leaf.fields
      : [{ entry: leaf.entry, field: "prose" as const, text: leaf.text, tool: undefined }];
    const matches: MemorySearchMatchOffset[] = [];
    const seen = new Set<string>();
    const turn = isTurnLeaf(leaf);
    let best = -Infinity;
    let cursor = 0;
    let argsStart = 0;
    let call = 0;
    for (const field of fields) {
      if (field.field === "arguments") call++;
      const path = field.field === "path";
      const base = leaf.text.indexOf(field.text, path ? argsStart : cursor);
      if (base < 0) continue;
      if (!path) cursor = base + field.text.length;
      if (field.field === "arguments") argsStart = base;
      const kind = field.field === "prose" ? leaf.kind : "tool";
      if (options.kind !== undefined && options.kind !== kind) continue;
      if (options.tool !== undefined && options.tool !== field.tool) continue;
      const lower = field.text.toLowerCase();
      const found = terms.map((term) => lower.indexOf(term));
      const score =
        (field.field === "arguments" ? -2 : 0) +
        found.filter((pos) => pos >= 0).length +
        Number(lower.includes(phrase)) +
        1 / (1 + lower.length);
      for (const [index, term] of terms.entries()) {
        const pos = found[index] ?? -1;
        if (pos < 0) continue;
        seen.add(term);
        const range =
          lower.length === field.text.length
            ? { at: pos, length: term.length }
            : originalRange(field.text, pos, term.length);
        const match = {
          term,
          offset: base + range.at,
          length: range.length,
          ...(field.field === "prose"
            ? {}
            : {
                entry: field.entry,
                field: field.field,
                fieldOffset: range.at,
                ...(field.tool ? { tool: field.tool } : {}),
                ...(turn && call > 0 ? { call } : {}),
              }),
        };
        if (score > best) {
          best = score;
          matches.unshift(match);
        } else matches.push(match);
      }
    }
    const first = matches[0];
    if (!first || (options.match !== "any" && seen.size !== terms.length)) continue;
    const focus = matches.reduce(
      (a, b) => (a.field === b.field && b.length > a.length ? b : a),
      first,
    );
    const echo =
      leaf.kind === "user" &&
      /^(?:please\s+)?(?:search|check|look in)\s+(?:my\s+)?memory\b/i.test(leaf.text);
    const zoom = zoomHint(leaf, focus);
    ranked.push({
      hit: {
        ...leaf,
        snapshot,
        matches,
        snippet: snippetAround(leaf.text, focus.offset, focus.length),
        ...(zoom === undefined ? {} : { zoom }),
      },
      score: best - (echo ? 5 : 0),
      coverage: seen.size,
    });
    if (ranked.length >= keep * 2) {
      ranked.sort(compare);
      ranked.length = keep;
    }
  }
  ranked.sort(compare);
  return ranked.slice(offset, offset + options.limit).map(({ hit }) => hit);
}

export function pageSearch(
  search: (options: MemorySearchOptions) => SearchHit[],
  options: MemorySearchOptions,
): MemorySearchPage {
  const order = orderOf(options);
  const ranked = order === "relevance";
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const found = search({ ...options, limit: options.limit + 1 });
  const more = found.length > options.limit;
  const hits = more ? found.slice(0, options.limit) : found;
  const snapshot =
    found[0]?.snapshot ??
    Math.min(
      options.snapshot ?? options.before ?? Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER,
    );
  const oldest = hits.at(-1)?.index;
  const nextBefore = !ranked && more && oldest !== undefined && oldest > 0 ? oldest : undefined;
  const nextOffset = ranked && more ? offset + hits.length : undefined;
  return {
    hits,
    ranked,
    order,
    more,
    ...(ranked && Number.isFinite(snapshot) ? { snapshot } : {}),
    ...(nextBefore === undefined ? {} : { nextBefore }),
    ...(nextOffset === undefined ? {} : { nextOffset }),
  };
}

export function parseTimeBound(
  value: string | number,
  edge: "since" | "until",
): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  const text = value.trim();
  if (EPOCH_MS.test(text)) return Number(text);
  const date = DATE_ONLY.exec(text);
  if (date !== null) {
    const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
    const start = Date.UTC(year, month - 1, day);
    const check = new Date(start);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      return undefined;
    }
    return edge === "since" ? start : start + DAY_MS - 1;
  }
  const parsed = Date.parse(ZONELESS_DATETIME.test(text) ? `${text.replace(" ", "T")}Z` : text);
  return Number.isNaN(parsed) ? undefined : parsed;
}
