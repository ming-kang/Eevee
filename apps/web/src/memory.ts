import type { MemoryDreamerStatus, MemoryForestNode } from "@eevee/protocol";

export function memoryDreamerState(status: MemoryDreamerStatus) {
  if (status.failing) return "failing";
  if (!status.active) return "unavailable";
  if (status.inFlight || status.queuedLeaves || status.queuedMerges || status.retrying)
    return "busy";
  return "ready";
}

export function activeMemoryLabels(spans: readonly MemoryForestNode[]) {
  return new Set(spans.map(({ label }) => label));
}

export function memoryLeafLabel(id: number) {
  return `${id}+1`;
}

export function highlightMemorySnippet(snippet: string, query: string) {
  const patterns = new Set<string>();
  for (const term of query.match(/[\p{L}\p{N}\p{M}_-]+/gu) ?? []) {
    const parts = term
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
      .split(/[ _-]+/)
      .filter(Boolean);
    if (parts.length > 1) patterns.add(parts.join("[ _-]*"));
    for (const part of parts) patterns.add(part);
  }
  if (!patterns.size) return [{ text: snippet, highlighted: false }];
  const pattern = new RegExp([...patterns].sort((a, b) => b.length - a.length).join("|"), "giu");
  const segments: { text: string; highlighted: boolean }[] = [];
  let end = 0;
  for (const match of snippet.matchAll(pattern)) {
    if (match.index > end)
      segments.push({ text: snippet.slice(end, match.index), highlighted: false });
    segments.push({ text: match[0], highlighted: true });
    end = match.index + match[0].length;
  }
  if (end < snippet.length) segments.push({ text: snippet.slice(end), highlighted: false });
  return segments;
}
