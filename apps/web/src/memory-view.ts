import type { MemoryForestNode, MemoryLeafKind } from "@eevee/protocol";

export type MemoryRange = Pick<MemoryForestNode, "id" | "n" | "label">;
type MemoryChapters<T> = { activeView: readonly T[]; roots: readonly T[] };

export function memoryChapters<T extends MemoryRange>({ activeView, roots }: MemoryChapters<T>) {
  return [...(activeView.length ? activeView : roots)].sort((a, b) => b.id - a.id);
}

export function memoryContextPath<T extends MemoryRange>(data: MemoryChapters<T>, id: number) {
  const contains = (range: MemoryRange) => id >= range.id && id < range.id + range.n;
  const chapter = memoryChapters(data).find(contains) ?? data.roots.find(contains);
  if (!chapter) return [];
  const path: MemoryRange[] = [chapter];
  let start = chapter.id;
  let size = chapter.n;
  while (size > 2) {
    size /= 2;
    if (id >= start + size) start += size;
    path.push({ id: start, n: size, label: `${start}+${size}` });
  }
  return path;
}

export function memoryRibbonRange({ id, n }: MemoryRange, total: number) {
  const start = total > 0 ? Math.min(id / total, 1) : 0;
  const end = total > 0 ? Math.min((id + n) / total, 1) : 0;
  return { left: `${start * 100}%`, width: `${(end - start) * 100}%` };
}

export function memoryText(source: string) {
  const text = source.replace(/^\(not summarized yet: zoom it\)\s*/, "").trim();
  const prefix = /^(user|assistant|tool):\s*/i.exec(text);
  if (!prefix) return { text };
  return {
    text: text.replace(/^(?:(?:user|assistant|tool):\s*)+/i, ""),
    role: prefix[1]?.toLowerCase() as MemoryLeafKind,
  };
}

export function memoryHeadline(text: string) {
  const line =
    text
      .replace(/^(?:#+|[-*])\s+/, "")
      .split(/\r?\n|[。！？；，]|[.!?;,:](?=\s|$)/, 1)[0]
      ?.trim() ?? "";
  const characters = [...line];
  return characters.length > 85 ? `${characters.slice(0, 84).join("").trimEnd()}…` : line;
}

export function highlightMemoryMatches(text: string, query: string) {
  const words = [...new Set(query.trim().split(/\s+/).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  if (!words.length) return [{ text, match: false, offset: 0 }];
  const pattern = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  let offset = 0;
  return text
    .split(new RegExp(`(${pattern})`, "giu"))
    .map((part, index) => {
      const fragment = { text: part, match: index % 2 === 1, offset };
      offset += part.length;
      return fragment;
    })
    .filter(({ text }) => text.length > 0);
}
