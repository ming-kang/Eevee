export function matchedCharacters(text: string, query: string): ReadonlySet<number> {
  const haystack = text.toLowerCase();
  const hits = new Set<number>();
  for (const word of query.toLowerCase().trim().split(/\s+/).filter(Boolean)) {
    const at = haystack.indexOf(word);
    if (at >= 0) {
      for (let index = at; index < at + word.length; index++) hits.add(index);
      continue;
    }
    const scattered: number[] = [];
    let from = 0;
    for (const char of word) {
      const found = haystack.indexOf(char, from);
      if (found < 0) break;
      scattered.push(found);
      from = found + char.length;
    }
    if (scattered.length === [...word].length) for (const index of scattered) hits.add(index);
  }
  return hits;
}
