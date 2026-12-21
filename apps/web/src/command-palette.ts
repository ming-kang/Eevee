import type { NoteId, NotePreview } from "@eevee/protocol";
import { noteTitle } from "./note-tree.ts";

type SearchableCommand = {
  label: string;
  group: string;
  keywords?: string;
};

export type QuickOpenCandidate = {
  kind: "file";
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

export function filterCommands<T extends SearchableCommand>(items: readonly T[], query: string) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = items.filter(({ label, group, keywords }) => {
    const fields = [label.toLowerCase(), group.toLowerCase(), keywords?.toLowerCase() ?? ""];
    return words.every((word) => fields.some((field) => fuzzyWord(field, word)));
  });
  return [...Map.groupBy(matches, (item) => item.group).values()].flat();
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

export type QuickOpenNote = { kind: "note"; id: NoteId; name: string };

export function filterQuickOpen<T extends QuickOpenCandidate>(
  files: readonly T[],
  query: string,
  matches: readonly NotePreview[] = [],
): (T | QuickOpenNote)[] {
  if (!query.trim()) return [...files];
  const notes = matches.map<QuickOpenNote>(({ id, preview }) => {
    const firstLine = noteTitle(preview);
    return { kind: "note", id, name: firstLine ? `${id} · ${firstLine}` : id };
  });
  return [...filterFiles(files, query), ...notes];
}

function filterFiles<T extends QuickOpenCandidate>(items: readonly T[], query: string): T[] {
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
