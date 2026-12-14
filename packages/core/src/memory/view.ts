import { estimateTokens } from "@eevee/protocol";
import { excerpt, matchExcerpt } from "./excerpt.ts";
import {
  type Episode,
  episodeRange,
  eventHeader,
  eventText,
  type MemoryEvent,
  type MemoryIndex,
  memoryDay,
} from "./records.ts";

const START = "<memory>\n";
const END = "\n</memory>";
const GAP = "\n\n";
const MAX_AGE = 90;

export function historyBudget(usable: number): number {
  return Math.min(40_000, Math.floor(usable / 10));
}

export function searchPreview(hit: MemoryEvent | Episode, query: string): string {
  const needle = query.toLowerCase();
  const raw = "source" in hit;
  const header = raw
    ? eventHeader(hit)
    : `[${episodeRange(hit)} ${memoryDay(hit.toAt)}] ${hit.title}\n`;
  const budget = 200 - estimateTokens(header);
  if (raw) return header + matchExcerpt(hit.text, needle, budget);
  if (hit.title.toLowerCase().includes(needle) || hit.brief.toLowerCase().includes(needle)) {
    return header + hit.brief;
  }
  return header + matchExcerpt(hit.detailed, needle, budget);
}

type Tier = "detailed" | "brief" | "title";

function clarity(importance: Episode["importance"], age: number): Tier | undefined {
  if (age < 0) return;
  if (importance === "low") return age === 0 ? "brief" : undefined;
  if (importance === "high") return age <= 7 ? "detailed" : age <= 30 ? "brief" : "title";
  if (age === 0) return "detailed";
  return age <= 7 ? "brief" : age <= 30 ? "title" : undefined;
}

function historyText(text: string): string {
  return text.replace(/<(\/?(?:memory|opening|summary|directions))>/gi, "‹$1›");
}

export function renderMemory(
  index: Pick<MemoryIndex, "read" | "activeDays">,
  episodes: readonly Episode[],
  count: number,
  budget: number,
  partial = "",
): string {
  const blocks = new Map<number, string>();
  let remaining = budget - estimateTokens(START + END);
  function put(id: number, block: string): boolean {
    const previous = blocks.get(id);
    const delta =
      estimateTokens(block) - (previous ? estimateTokens(previous) : -estimateTokens(GAP));
    if (delta > remaining) return false;
    remaining -= delta;
    blocks.set(id, block);
    return true;
  }

  if (partial) {
    const text = excerpt(`[assistant]\n${historyText(partial)}`, Math.min(1024, remaining - 1));
    if (text) put(count, text);
  }
  const last = episodes.findLastIndex((episode) => episode.end <= count);
  const tail = episodes[last]?.end ?? 0;
  for (let end = count; end > tail && remaining > 16; ) {
    const start = Math.max(tail, end - 16);
    for (const event of index.read(start, end).reverse()) {
      const text = historyText(eventText(event));
      if (!put(event.id, text)) {
        const preview = excerpt(text, Math.min(1024, remaining - 1));
        if (preview) put(event.id, preview);
      }
    }
    end = start;
  }

  const days = index.activeDays(MAX_AGE + 1);
  const recent: Episode[] = [];
  for (const importance of ["high", "normal", "low"] as const) {
    for (let i = last; i >= 0 && remaining > 8; i--) {
      const episode = episodes[i];
      if (episode?.importance !== importance) continue;
      const day = memoryDay(episode.toAt);
      const age = days.indexOf(day);
      const tier = clarity(importance, age);
      if (!tier) continue;
      const header = `[${episodeRange(episode)} ${day}] ${historyText(episode.title)}`;
      if (age === 0 && tier === "detailed") recent.push(episode);
      if (tier === "detailed" && put(episode.start, `${header}\n${historyText(episode.detailed)}`))
        continue;
      if (tier !== "title" && put(episode.start, `${header}\n${historyText(episode.brief)}`))
        continue;
      put(episode.start, header);
    }
  }

  for (const episode of recent) {
    if (remaining <= 0) break;
    if (!blocks.has(episode.start)) continue;
    const raw = index.read(episode.start, episode.end).map(eventText).join(GAP);
    if (raw && !put(episode.start, historyText(raw))) break;
  }
  if (!blocks.size) return "";
  const ordered = [...blocks].sort(([a], [b]) => a - b).map(([, text]) => text);
  return START + ordered.join(GAP) + END;
}
