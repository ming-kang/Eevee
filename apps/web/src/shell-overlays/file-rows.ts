import { fileNameParts } from "../lib/file-name.ts";
import { type FileResultDetail, fileLocation } from "./command-results.ts";

export function fileHighlightWords(input: string): string[] {
  const { path } = fileLocation(input);
  const tokens = Array.from(path.toLowerCase().matchAll(/"([^"]+)"|\S+/g), (m) => m[1] || m[0]);
  const unique = [...new Set(tokens)].sort((a, b) => b.length - a.length);
  return unique.flatMap((token) => token.split("/")).filter(Boolean);
}

export type HighlightPart = { text: string; hit: boolean };
export type HighlightFn = (text: string) => HighlightPart[];

export function createHighlighter(words: readonly string[]): HighlightFn {
  const terms = [...new Set(words.filter(Boolean))];
  if (!terms.length) {
    return (text) => (text ? [{ text, hit: false }] : []);
  }
  const pattern = terms.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(pattern, "giu");
  return (text) => {
    const parts: HighlightPart[] = [];
    let cursor = 0;
    for (const match of text.matchAll(re)) {
      const index = match.index;
      if (index > cursor) parts.push({ text: text.slice(cursor, index), hit: false });
      parts.push({ text: match[0], hit: true });
      cursor = index + match[0].length;
    }
    if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
    return parts;
  };
}

export function highlightParts(text: string, words: readonly string[]): HighlightPart[] {
  return createHighlighter(words)(text);
}

function appendPart(target: HighlightPart[], text: string, hit: boolean) {
  if (!text) return;
  const last = target.at(-1);
  if (last && last.hit === hit) last.text += text;
  else target.push({ text, hit });
}

export function highlightFilename(name: string, highlight: HighlightFn) {
  const { head } = fileNameParts(name);
  const boundary = head.length;
  const headParts: HighlightPart[] = [];
  const tailParts: HighlightPart[] = [];
  let cursor = 0;
  for (const part of highlight(name)) {
    const end = cursor + part.text.length;
    if (cursor < boundary) appendPart(headParts, part.text.slice(0, boundary - cursor), part.hit);
    if (end > boundary) {
      appendPart(tailParts, part.text.slice(Math.max(0, boundary - cursor)), part.hit);
    }
    cursor = end;
  }
  return { head: headParts, tail: tailParts };
}

export function fileAccessibleLabel(
  file: Pick<FileResultDetail, "rootLabel" | "segments">,
  label: string,
): string {
  const fullDetail = [file.rootLabel, file.segments.join("/")].filter(Boolean).join(" · ");
  return [label, fullDetail].filter(Boolean).join(" · ");
}

export type TrailEntry = {
  key: string;
  segment: string;
  separator: boolean;
  keyDir: boolean;
};

export function trailEntries(
  segments: readonly string[],
  keySegments: readonly boolean[],
): TrailEntry[] {
  let prefix = "";
  return segments.map((segment, index) => {
    prefix = prefix ? `${prefix}/${segment}` : segment;
    return { key: prefix, segment, separator: index > 0, keyDir: keySegments[index] === true };
  });
}
