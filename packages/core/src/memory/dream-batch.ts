import { estimateTokens } from "@eevee/protocol";
import { excerpt } from "./excerpt.ts";
import { eventHeader, type MemoryEvent, type MemoryIndex } from "./records.ts";

const IDLE_MS = 15 * 60_000;
const BATCH_TOKENS = 6_000;
const GAP = "\n\n";

export type DreamBatch = {
  events: MemoryEvent[];
  advance: boolean;
  source: string;
};

export function nextDream(
  index: Pick<MemoryIndex, "read" | "position">,
  start: number,
  inspected: number,
  now: number,
  budget: number,
): DreamBatch | { wait: number } | undefined {
  const { count } = index.position();
  if (count <= Math.max(start, inspected)) return;
  const limit = Math.min(BATCH_TOKENS, budget);
  const events: MemoryEvent[] = [];
  const parts: string[] = [];
  let total = 0;
  let fresh = 0;
  while (start + events.length < count) {
    const offset = start + events.length;
    const page = index.read(offset, Math.min(count, offset + 16));
    if (!page.length) return;
    for (const event of page) {
      const header = eventHeader(event);
      const text = header + event.text;
      const cost = estimateTokens(parts.length ? GAP + text : text);
      if (total + cost > limit) {
        if (events.length) return { events, advance: true, source: parts.join(GAP) };
        const body = excerpt(event.text, limit - estimateTokens(header), "\n[… excerpted …]\n");
        if (!body) return;
        return { events: [event], advance: true, source: header + body };
      }
      events.push(event);
      parts.push(text);
      total += cost;
      if (event.id >= inspected) fresh += cost;
    }
  }

  const last = events.at(-1);
  if (!last) return;
  const advance = total >= limit;
  if (!advance && fresh < 3000) {
    if (total < 600) return;
    const wait = last.at + IDLE_MS - now;
    if (wait > 0) return { wait };
  }
  return { events, advance, source: parts.join(GAP) };
}
