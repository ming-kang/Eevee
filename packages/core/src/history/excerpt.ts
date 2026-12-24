import { estimateTokens } from "@eevee/protocol";
import { eventHeader, type HistoryHit, type RouterHistoryEvent } from "./records.ts";
import { boundary, excerpt, searchTerms } from "./text.ts";

function fit(text: string, budget: number, slice: (length: number) => string): string {
  let low = 0;
  let high = Math.min(text.length, budget * 8);
  if (high === text.length && estimateTokens(text) <= budget) return text;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(slice(mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return low ? slice(low) : "";
}

function originalOffset(text: string, lowercasedOffset: number): number {
  let offset = 0;
  let original = 0;
  for (const char of text) {
    if (offset >= lowercasedOffset) break;
    offset += char.toLowerCase().length;
    original += char.length;
  }
  return original;
}

function matchCenter(text: string, query: string): number {
  const lower = text.toLowerCase();
  const needle = [query.toLowerCase(), ...searchTerms(query)].find((term) => lower.includes(term));
  if (needle === undefined) return 0;
  const index = lower.indexOf(needle);
  const center = index + needle.length / 2;
  return lower.length === text.length ? center : originalOffset(text, center);
}

function around(text: string, center: number, length: number) {
  const left = Math.max(0, Math.min(text.length - length, Math.floor(center - length / 2)));
  return excerpt(text, left, left + length);
}

export function centeredExcerpt(text: string, query: string | undefined, length: number) {
  return around(text, query ? matchCenter(text, query) : 0, length);
}

export function searchPreview(event: HistoryHit, query?: string) {
  const preview = messagePreview(event, query);
  if (!event.marks?.length) return preview;
  const marks = event.marks.map(({ author, text, references }) => {
    const links = references.map((id) => `eevee:m-${id}`).join(" ");
    return [`[Mark by ${author}]`, text, links].filter(Boolean).join(" ");
  });
  return [preview, ...marks].join("\n");
}

function messagePreview(event: RouterHistoryEvent, query?: string): string {
  const header = eventHeader(event);
  const { text } = event;
  if (!query) {
    const end = boundary(text, Math.min(120, text.length));
    const preview = text.slice(0, end).replace(/\s+/g, " ").trim();
    return `${header.trimEnd()} ${preview}${end < text.length ? "…" : ""}`;
  }
  const center = matchCenter(text, query);
  const preview = fit(text, 200 - estimateTokens(header), (n) => around(text, center, n));
  return header + preview;
}
