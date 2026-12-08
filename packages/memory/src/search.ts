import type { Leaf, LeafKind } from "./leaf.ts";
import { estimateTokens, oneLine } from "./text.ts";

export type MemorySearchMatch = "all" | "any";

export type MemorySearchOptions = {
  readonly query: string;
  readonly limit: number;
  readonly before?: number;
  readonly kind?: LeafKind;
  readonly since?: number;
  readonly until?: number;
  readonly match?: MemorySearchMatch;
};

export type SearchHit = Leaf & {
  readonly snippet: string;
};

export type MemorySearchPage = {
  readonly hits: SearchHit[];
  readonly ranked: boolean;
  readonly more: boolean;
  readonly nextBefore?: number;
};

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
  readonly phraseAt: number;
};

type Ranked = Candidate & {
  readonly coverage: number;
  readonly exact: number;
  readonly score: number;
};

const SNIPPET_CHARS = 240;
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

const NO_MATCH: TermMatch = { level: 0, tf: 0, at: -1, length: 0 };

function matchTerm(lower: string, compact: () => string, term: Term): TermMatch {
  const at = lower.indexOf(term.text);
  if (at !== -1) {
    return { level: 2, tf: countOf(lower, term.text, at), at, length: term.text.length };
  }
  const first = term.parts[0];
  if (first === undefined) return NO_MATCH;
  const loose =
    (term.compact !== "" && compact().includes(term.compact)) ||
    (term.parts.length > 1 && term.parts.every((part) => lower.includes(part)));
  if (!loose) return NO_MATCH;
  return { level: 1, tf: 1, at: Math.max(0, lower.indexOf(first)), length: first.length };
}

function snippetAround(text: string, at: number, length: number): string {
  const center = Math.max(0, at) + Math.floor(length / 2);
  const latest = Math.max(0, text.length - SNIPPET_CHARS);
  const start = Math.min(latest, Math.max(0, center - Math.floor(SNIPPET_CHARS / 2)));
  const slice = text.slice(start, start + SNIPPET_CHARS);
  return `${start > 0 ? "…" : ""}${oneLine(slice)}${start + SNIPPET_CHARS < text.length ? "…" : ""}`;
}

export function searchLeaves(leaves: readonly Leaf[], options: MemorySearchOptions): SearchHit[] {
  const terms = queryTerms(options.query).map(termOf);
  if (terms.length === 0 || options.limit <= 0) return [];
  const requireAll = (options.match ?? "all") === "all";
  const phrase = terms.length > 1 ? oneLine(options.query).toLowerCase() : "";
  const end = Math.min(leaves.length, options.before ?? leaves.length);
  const candidates: Candidate[] = [];
  const df = terms.map(() => 0);
  let totalLength = 0;
  for (let index = end - 1; index >= 0; index--) {
    const leaf = leaves[index] as Leaf;
    if (options.kind !== undefined && leaf.kind !== options.kind) continue;
    if (options.since !== undefined && leaf.at < options.since) continue;
    if (options.until !== undefined && leaf.at > options.until) continue;
    const lower = leaf.text.toLowerCase();
    let compact: string | undefined;
    const lazyCompact = () => {
      compact ??= compactOf(lower);
      return compact;
    };
    const matches = terms.map((term) => matchTerm(lower, lazyCompact, term));
    matches.forEach((match, at) => {
      if (match.level > 0) df[at] = (df[at] ?? 0) + 1;
    });
    const length = Math.max(1, estimateTokens(leaf.text));
    totalLength += length;
    candidates.push({
      leaf,
      lower,
      length,
      matches,
      phraseAt: phrase === "" ? -1 : lower.indexOf(phrase),
    });
  }
  const corpus = candidates.length;
  const idf = df.map((count) => Math.log(1 + (corpus - count + 0.5) / (count + 0.5)));
  const averageLength = corpus === 0 ? 1 : totalLength / corpus;
  const hits = candidates.filter((candidate) =>
    requireAll
      ? candidate.matches.every((match) => match.level > 0)
      : candidate.matches.some((match) => match.level > 0),
  );
  const toHit = (candidate: Candidate): SearchHit => ({
    ...candidate.leaf,
    snippet: snippetOf(candidate, terms, idf, phrase),
  });
  if (options.before !== undefined) return hits.slice(0, options.limit).map(toHit);
  const ranked = hits.map((candidate): Ranked => {
    let coverage = 0;
    let exactTerms = 0;
    let score = 0;
    candidate.matches.forEach((match, at) => {
      if (match.level === 0) return;
      coverage++;
      if (match.level === 2) exactTerms++;
      const norm = BM25_K1 * (1 - BM25_B + (BM25_B * candidate.length) / averageLength);
      const weight = match.level === 2 ? 1 : LOOSE_WEIGHT;
      score += weight * (idf[at] ?? 0) * ((match.tf * (BM25_K1 + 1)) / (match.tf + norm));
    });
    const exact = candidate.phraseAt !== -1 ? terms.length + 1 : exactTerms;
    return { ...candidate, coverage, exact, score };
  });
  ranked.sort(
    (a, b) =>
      b.coverage - a.coverage ||
      b.exact - a.exact ||
      b.score - a.score ||
      b.leaf.index - a.leaf.index,
  );
  return ranked.slice(0, options.limit).map(toHit);
}

function snippetOf(
  candidate: Candidate,
  terms: readonly Term[],
  idf: readonly number[],
  phrase: string,
): string {
  const text = candidate.leaf.text;
  if (candidate.phraseAt !== -1) return snippetAround(text, candidate.phraseAt, phrase.length);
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
  const found = search({ ...options, limit: options.limit + 1 });
  const more = found.length > options.limit;
  const hits = more ? found.slice(0, options.limit) : found;
  const ranked = options.before === undefined;
  const oldest = hits.at(-1)?.index;
  const nextBefore = !ranked && more && oldest !== undefined && oldest > 0 ? oldest : undefined;
  return { hits, ranked, more, ...(nextBefore === undefined ? {} : { nextBefore }) };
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
