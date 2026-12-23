import type { TicketId } from "@eevee/protocol";
import { appendMatches } from "./ticket-search-core.ts";

type SearchableCommand = {
  label: string;
  group: string;
  keywords?: string;
  detail?: string;
  searchOnly?: boolean;
};

export type QuickOpenCandidate = {
  name: string;
  path?: string;
};

function fuzzyWord(haystack: string, word: string) {
  let position = 0;
  for (const char of word) {
    const index = haystack.indexOf(char, position);
    if (index < 0) return false;
    position = index + char.length;
  }
  return true;
}

function isSegmentPrefix(haystack: string, word: string): boolean {
  let index = haystack.indexOf(word);
  while (index >= 0) {
    if (index === 0 || /[\s/_.\-:]/.test(haystack[index - 1] ?? "")) return true;
    index = haystack.indexOf(word, index + 1);
  }
  return false;
}

function tokenRank(name: string, path: string, word: string): number | undefined {
  if (name === word) return 0;
  if (name.startsWith(word)) return 1;
  if (isSegmentPrefix(name, word)) return 2;
  if (name.includes(word)) return 3;
  if (path && isSegmentPrefix(path, word)) return 4;
  if (path?.includes(word)) return 5;
  if (fuzzyWord(name, word)) return 6;
  if (path && fuzzyWord(path, word)) return 7;
  return undefined;
}

function commandRank({ label, group, keywords, detail }: SearchableCommand, word: string) {
  if (detail?.toLowerCase() === word) return 0;
  const aliases = `${detail ?? ""} ${keywords ?? ""}`.toLowerCase();
  const rank = tokenRank(label.toLowerCase(), aliases, word);
  if (rank !== undefined && rank !== 7) return rank;
  return fuzzyWord(group.toLowerCase(), word) ? 8 : undefined;
}

export function filterCommands<T extends SearchableCommand>(items: readonly T[], query: string) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches: Array<{ item: T; score: number }> = [];
  for (const item of items) {
    if (!words.length && item.searchOnly) continue;
    let score = 0;
    for (const word of words) score += commandRank(item, word) ?? Number.POSITIVE_INFINITY;
    if (Number.isFinite(score)) matches.push({ item, score });
  }
  matches.sort((a, b) => a.score - b.score);
  return [...Map.groupBy(matches, ({ item }) => item.group).values()]
    .flat()
    .map(({ item }) => item);
}

const RECENT_LIMIT = 3;

export const rememberRecent = (recent: readonly string[], id: string) =>
  [id, ...recent.filter((item) => item !== id)].slice(0, RECENT_LIMIT);

export function withRecent<T extends { id: string; group: string; detail?: string }>(
  items: readonly T[],
  recent: readonly string[],
  group: string,
): T[] {
  const used = recent.flatMap((id) => items.filter((item) => item.id === id));
  return [
    ...used.map((item) => ({
      ...item,
      group,
      detail: item.detail ?? item.group,
      searchOnly: false,
    })),
    ...items.filter((item) => !used.includes(item)),
  ];
}

export function withFoundTickets<T extends { ticketId?: TicketId }>(
  shown: readonly T[],
  found: readonly T[],
  query: string,
): T[] {
  const lastTicket = shown.findLastIndex(({ ticketId }) => ticketId);
  const at = lastTicket < 0 ? shown.length : lastTicket + 1;
  return appendMatches(shown, found, query, ({ ticketId }) => ticketId, at);
}

export function parseQuickOpen(query: string): { search: string; line?: number } {
  const [, path, line] = /^(.*?[^\s:]):([1-9]\d{0,8})?(?::\d*)?$/.exec(query.trim()) ?? [];
  if (path === undefined || /^[a-z]$/i.test(path)) return { search: query.trim() };
  return { search: path, ...(line && { line: Number(line) }) };
}

export function filterQuickOpen<T extends QuickOpenCandidate>(
  items: readonly T[],
  query: string,
): T[] {
  if (!query.trim()) return [...items];
  const words = query.toLowerCase().trim().replaceAll("\\", "/").split(/\s+/).filter(Boolean);

  const ranked: Array<{ item: T; score: number; key: string }> = [];
  for (const item of items) {
    const lowerName = item.name.toLowerCase();
    const lowerPath = item.path?.toLowerCase().replaceAll("\\", "/") ?? "";
    let score = 0;
    let matched = true;
    for (const word of words) {
      const rank = tokenRank(lowerName, lowerPath, word);
      if (rank === undefined) {
        matched = false;
        break;
      }
      score += rank;
    }
    if (matched) {
      ranked.push({ item, score, key: lowerPath || lowerName });
    }
  }

  ranked.sort(
    (a, b) =>
      a.score - b.score || a.item.name.length - b.item.name.length || a.key.localeCompare(b.key),
  );
  return ranked.map(({ item }) => item);
}
