export function historyTerms(query: string) {
  const words = query.toLowerCase().matchAll(/"([^"]*[^"\s][^"]*)"|\S+/g);
  return [...new Set(Array.from(words, ([word, phrase]) => phrase ?? word))].sort(
    (a, b) => b.length - a.length,
  );
}

export function missingHistoryTerms(terms: string[], sections: string[]) {
  if (!terms.length) return terms;
  const text = sections.map((section) => section.toLowerCase());
  return terms.filter((term) => !text.some((part) => part.includes(term)));
}

type Hit = { start: number; end: number };

export function historyHits(text: string, query: string) {
  const hits: Hit[] = [];
  for (const term of historyTerms(query)) {
    const pattern = term.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    const match = new RegExp(pattern, "iu").exec(text);
    if (!match) continue;
    const start = match.index;
    const end = start + match[0].length;
    if (hits.every((hit) => hit.end <= start || hit.start >= end)) hits.push({ start, end });
  }
  const best = hits[0];
  return { best, hits: hits.sort((a, b) => a.start - b.start) };
}
