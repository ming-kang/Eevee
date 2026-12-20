import { estimateTokens } from "@eevee/protocol";
import { eventHeader, type MemoryEvent } from "./records.ts";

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

export function boundary(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

function matchCenter(text: string, needle: string): number {
  const lower = text.toLowerCase();
  const center = lower.indexOf(needle) + needle.length / 2;
  if (lower.length === text.length) return center;
  // Lowercasing can expand a character, e.g. İ → i + combining dot.
  let offset = 0;
  let original = 0;
  for (const char of text) {
    if (offset >= center) break;
    offset += char.toLowerCase().length;
    original += char.length;
  }
  return original;
}

export function searchPreview(event: MemoryEvent, query?: string): string {
  const header = eventHeader(event);
  const { text } = event;
  if (!query) {
    const end = boundary(text, Math.min(120, text.length));
    const preview = text.slice(0, end).replace(/\s+/g, " ").trim();
    return `${header.trimEnd()} ${preview}${end < text.length ? "…" : ""}`;
  }
  const center = matchCenter(text, query.toLowerCase());
  const excerpt = fit(text, 200 - estimateTokens(header), (n) => {
    const left = Math.max(0, Math.min(text.length - n, Math.floor(center - n / 2)));
    const start = boundary(text, left);
    const end = boundary(text, left + n);
    return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
  });
  return header + excerpt;
}
