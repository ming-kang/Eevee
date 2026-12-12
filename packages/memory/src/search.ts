import type { Leaf, LeafKind } from "./leaf.ts";
import { estimateTokens, oneLine } from "./text.ts";

export type MemorySearchMatch = "all" | "any";

export type MemorySearchOrder = "relevance" | "recent";

export type MemorySearchMatchOffset = {
  readonly term: string;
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
  readonly since?: number;
  readonly until?: number;
  readonly match?: MemorySearchMatch;
};

export type SearchHit = Leaf & {
  readonly snippet: string;
  readonly zoom?: { readonly offset: number; readonly length: number };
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

type Term = {
  readonly text: string;
  readonly compact: string;
  readonly parts: readonly string[];
};

type TermMatch = {
  readonly level: 0 | 1 | 2;
  readonly tf: number;
  readonly at: number;
  readonly length: number;
};

type Candidate = {
  readonly leaf: Leaf;
  readonly lower: string;
  readonly length: number;
  readonly matches: readonly TermMatch[];
  readonly offsets: MemorySearchMatchOffset[];
  readonly phraseAt: number;
};

type Ranked = Candidate & {
  readonly queryEcho: boolean;
  readonly coverage: number;
  readonly exact: number;
  readonly score: number;
};

const SNIPPET_CHARS = 240;
const ZOOM_WINDOW = 512;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const LOOSE_WEIGHT = 0.5;
const DAY_MS = 86_400_000;
const TERM_PATTERN = /[\p{L}\p{N}\p{M}_@#$./\\:-]+/gu;
const HAS_WORD = /[\p{L}\p{N}]/u;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ZONELESS_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
const EPOCH_MS = /^\d+$/;

const compactOf = (lower: string): string => lower.replace(/[_-]/g, "");

export function subwordsOf(term: string): string[] {
  return term
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .map((part) => part.toLowerCase())
    .filter(Boolean);
}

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

function termOf(raw: string): Term {
  const text = raw.toLowerCase();
  return { text, compact: compactOf(text), parts: subwordsOf(raw) };
}

function countOf(haystack: string, needle: string, from: number): number {
  let count = 0;
  for (let at = from; at !== -1; at = haystack.indexOf(needle, at + needle.length)) count++;
  return count;
}

type LeafMeta = {
  readonly lower: string;
  readonly tokens: number;
  readonly hasSep: boolean;
  compact?: string;
};

const leafMetaCache = new WeakMap<Leaf, LeafMeta>();

function leafMetaOf(leaf: Leaf): LeafMeta {
  let meta = leafMetaCache.get(leaf);
  if (meta === undefined) {
    const lower = leaf.text.toLowerCase();
    meta = {
      lower,
      tokens: Math.max(1, estimateTokens(leaf.text)),
      hasSep: lower.includes("_") || lower.includes("-"),
    };
    leafMetaCache.set(leaf, meta);
  }
  return meta;
}

const NO_MATCH: TermMatch = { level: 0, tf: 0, at: -1, length: 0 };

function originalRange(
  text: string,
  at: number,
  length: number,
  compact: boolean,
): { at: number; length: number } {
  let raw = 0;
  let normalized = 0;
  let start = -1;
  for (const ch of text) {
    const width = compact && (ch === "_" || ch === "-") ? 0 : ch.toLowerCase().length;
    if (start < 0 && normalized + width > at) start = raw;
    raw += ch.length;
    normalized += width;
    if (normalized >= at + length) break;
  }
  return { at: start, length: raw - start };
}

function matchTerm(meta: LeafMeta, term: Term, text: string): TermMatch {
  const lower = meta.lower;
  const at = lower.indexOf(term.text);
  if (at !== -1) {
    const range =
      lower.length === text.length
        ? { at, length: term.text.length }
        : originalRange(text, at, term.text.length, false);
    return { level: 2, tf: countOf(lower, term.text, at), ...range };
  }
  const first = term.parts[0];
  if (first === undefined) return NO_MATCH;
  let loose = false;
  if (term.compact !== "" && (meta.hasSep || term.compact !== term.text)) {
    meta.compact ??= meta.hasSep ? compactOf(lower) : lower;
    const index = meta.compact.indexOf(term.compact);
    if (index !== -1)
      return { level: 1, tf: 1, ...originalRange(text, index, term.compact.length, true) };
  }
  if (!loose && term.parts.length > 1) {
    loose = true;
    for (let i = 0; i < term.parts.length; i++) {
      if (!lower.includes(term.parts[i] as string)) {
        loose = false;
        break;
      }
    }
  }
  if (!loose) return NO_MATCH;
  return { level: 1, tf: 1, ...originalRange(text, lower.indexOf(first), first.length, false) };
}

function snippetAround(text: string, at: number, length: number) {
  const center = Math.max(0, at) + Math.floor(length / 2);
  const latest = Math.max(0, text.length - SNIPPET_CHARS);
  const start = Math.min(latest, Math.max(0, center - Math.floor(SNIPPET_CHARS / 2)));
  const slice = text.slice(start, start + SNIPPET_CHARS);
  return {
    ...(text.length > ZOOM_WINDOW
      ? {
          zoom: {
            offset: Math.max(0, Math.min(center - ZOOM_WINDOW / 2, text.length - ZOOM_WINDOW)),
            length: ZOOM_WINDOW,
          },
        }
      : {}),
    snippet: `${start > 0 ? "…" : ""}${oneLine(slice)}${start + SNIPPET_CHARS < text.length ? "…" : ""}`,
  };
}

export class SearchIndex {
  readonly blocks: { bits: Uint32Array; tokens: number; lastUser?: number }[] = [];

  append(leaf: Leaf): void {
    const slot = Math.floor(leaf.index / BLOCK);
    this.blocks[slot] ??= { bits: new Uint32Array(512), tokens: 0 };
    const block = this.blocks[slot];
    const meta = leafMetaOf(leaf);
    block.tokens += meta.tokens;
    if (leaf.kind === "user") block.lastUser = leaf.index;
    const text = compactOf(meta.lower);
    for (let i = 1; i < text.length; i++) {
      const bit = pairHash(text, i);
      const word = bit >>> 5;
      block.bits[word] = (block.bits[word] ?? 0) | (1 << (bit & 31));
    }
  }
}

const BLOCK = 64;
const pairHash = (s: string, i: number) =>
  Math.imul(s.charCodeAt(i - 1) * 65536 + s.charCodeAt(i), 2654435761) >>> 18;

function mayContain(bits: Uint32Array, text: string): boolean {
  for (let i = 1; i < text.length; i++) {
    const bit = pairHash(text, i);
    if (!((bits[bit >>> 5] ?? 0) & (1 << (bit & 31)))) return false;
  }
  return true;
}

export function searchLeaves(
  leaves: readonly Leaf[],
  options: MemorySearchOptions,
  indexData?: SearchIndex,
): SearchHit[] {
  const terms = queryTerms(options.query).map(termOf);
  if (terms.length === 0 || options.limit <= 0) return [];
  const termCount = terms.length;
  const requireAll = (options.match ?? "all") === "all";
  const phrase = termCount > 1 ? oneLine(options.query).toLowerCase() : "";
  const order = orderOf(options);
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const end = Math.min(leaves.length, options.snapshot ?? options.before ?? leaves.length);
  const pagedEarlyStop = order === "recent" && termCount === 1;
  const hits: Candidate[] = [];
  const df = new Array<number>(termCount).fill(0);
  let corpus = 0;
  let totalLength = 0;
  let latestUser: Leaf | undefined;
  const unfiltered =
    options.kind === undefined && options.since === undefined && options.until === undefined;
  for (let index = end - 1; index >= 0; index--) {
    const block = indexData?.blocks[Math.floor(index / BLOCK)];
    if (
      block &&
      unfiltered &&
      index % BLOCK === BLOCK - 1 &&
      !terms.some(
        (term) =>
          mayContain(block.bits, term.compact) ||
          (term.parts.length > 1 && term.parts.every((part) => mayContain(block.bits, part))),
      )
    ) {
      corpus += BLOCK;
      totalLength += block.tokens;
      if (block.lastUser !== undefined) latestUser ??= leaves[block.lastUser];
      index -= BLOCK - 1;
      continue;
    }
    const leaf = leaves[index] as Leaf;
    if (leaf.kind === "user") latestUser ??= leaf;
    if (options.kind !== undefined && leaf.kind !== options.kind) continue;
    if (options.since !== undefined && leaf.at < options.since) continue;
    if (options.until !== undefined && leaf.at > options.until) continue;
    const meta = leafMetaOf(leaf);
    corpus++;
    totalLength += meta.tokens;
    const matches = new Array<TermMatch>(termCount);
    let matchedCount = 0;
    for (let at = 0; at < termCount; at++) {
      const match = matchTerm(meta, terms[at] as Term, leaf.text);
      matches[at] = match;
      if (match.level > 0) {
        df[at] = (df[at] ?? 0) + 1;
        matchedCount++;
      }
    }
    const isHit = requireAll ? matchedCount === termCount : matchedCount > 0;
    if (!isHit) continue;
    hits.push({
      leaf,
      lower: meta.lower,
      length: meta.tokens,
      matches,
      offsets: matches.flatMap((match, at) =>
        match.level === 0
          ? []
          : [
              {
                term: (terms[at] as Term).text,
                offset: match.at,
                length: match.length,
              },
            ],
      ),
      phraseAt: phrase === "" ? -1 : meta.lower.indexOf(phrase),
    });
    if (pagedEarlyStop && hits.length >= offset + options.limit) break;
  }
  const idf = df.map((count) => Math.log(1 + (corpus - count + 0.5) / (count + 0.5)));
  const averageLength = corpus === 0 ? 1 : totalLength / corpus;
  const toHit = (candidate: Candidate): SearchHit => ({
    ...candidate.leaf,
    ...snippetOf(candidate, terms, idf, phrase),
    matches: candidate.offsets,
    snapshot: end,
  });
  if (order === "recent") return hits.slice(offset, offset + options.limit).map(toHit);
  const queryText = terms.map((term) => term.text).join(" ");
  const ranked = hits.map((candidate): Ranked => {
    let coverage = 0;
    let exactTerms = 0;
    let score = 0;
    const norm = BM25_K1 * (1 - BM25_B + (BM25_B * candidate.length) / averageLength);
    for (let at = 0; at < termCount; at++) {
      const match = candidate.matches[at] as TermMatch;
      if (match.level === 0) continue;
      coverage++;
      if (match.level === 2) exactTerms++;
      const weight = match.level === 2 ? 1 : LOOSE_WEIGHT;
      score += weight * (idf[at] ?? 0) * ((match.tf * (BM25_K1 + 1)) / (match.tf + norm));
    }
    const exact = candidate.phraseAt !== -1 ? termCount + 1 : exactTerms;
    const queryEcho =
      candidate.leaf === latestUser &&
      (queryTerms(candidate.lower).join(" ") === queryText ||
        /^(?:please\s+)?(?:search|check|look in)\s+(?:my\s+)?memory\b/i.test(candidate.lower));
    return { ...candidate, queryEcho, coverage, exact, score };
  });
  ranked.sort(
    (a, b) =>
      Number(a.queryEcho) - Number(b.queryEcho) ||
      b.coverage - a.coverage ||
      b.exact - a.exact ||
      b.score - a.score ||
      b.leaf.index - a.leaf.index,
  );
  return ranked.slice(offset, offset + options.limit).map(toHit);
}

function snippetOf(
  candidate: Candidate,
  terms: readonly Term[],
  idf: readonly number[],
  phrase: string,
) {
  const text = candidate.leaf.text;
  if (candidate.phraseAt !== -1) {
    const range =
      candidate.lower.length === text.length
        ? { at: candidate.phraseAt, length: phrase.length }
        : originalRange(text, candidate.phraseAt, phrase.length, false);
    return snippetAround(text, range.at, range.length);
  }
  let best: { match: TermMatch; weight: number; length: number } | undefined;
  candidate.matches.forEach((match, at) => {
    if (match.level === 0) return;
    const weight = (idf[at] ?? 0) * (match.level === 2 ? 1 : LOOSE_WEIGHT);
    const length = terms[at]?.text.length ?? 0;
    if (
      best === undefined ||
      weight > best.weight ||
      (weight === best.weight && length > best.length)
    ) {
      best = { match, weight, length };
    }
  });
  return best === undefined
    ? snippetAround(text, 0, 0)
    : snippetAround(text, best.match.at, best.match.length);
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
