import { estimateTokens } from "@eevee/protocol";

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

function boundary(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

export function excerpt(
  text: string,
  budget: number,
  marker = "\n[… use memory read for original …]\n",
) {
  return fit(text, budget, (n) => {
    const head = boundary(text, Math.ceil(n * 0.7));
    const tail = boundary(text, text.length - Math.floor(n * 0.3));
    return text.slice(0, head) + marker + text.slice(tail);
  });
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

export function matchExcerpt(text: string, needle: string, budget: number): string {
  const center = matchCenter(text, needle);
  return fit(text, budget, (n) => {
    const left = Math.max(0, Math.min(text.length - n, Math.floor(center - n / 2)));
    const start = boundary(text, left);
    const end = boundary(text, left + n);
    return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
  });
}
