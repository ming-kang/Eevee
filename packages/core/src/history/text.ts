export function searchTerms(query = ""): string[] {
  const words = query.toLowerCase().matchAll(/"([^"]*[^"\s][^"]*)"|\S+/g);
  return [...new Set(Array.from(words, ([word, phrase]) => phrase ?? word))];
}

export function boundary(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

export function excerpt(text: string, from: number, to: number): string {
  const start = boundary(text, from);
  const end = boundary(text, to);
  return `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
