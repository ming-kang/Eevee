import type { Annotation } from "@eevee/protocol";
import { quoteKey } from "../composer/back-layer-model.ts";
import { rangeStillMatches } from "./highlights.ts";

export function createRangeCache(maxEntries = 64) {
  const ranges = new Map<number, Range>();
  return {
    remember(item: Annotation, range?: Range) {
      if (!range) return;
      let clone: Range;
      try {
        clone = range.cloneRange();
      } catch {
        return;
      }
      const key = quoteKey(item);
      ranges.delete(key);
      ranges.set(key, clone);
      while (ranges.size > maxEntries) {
        const oldest = ranges.keys().next().value;
        if (oldest === undefined) break;
        ranges.delete(oldest);
      }
    },
    rangeFor(item: Annotation): Range | undefined {
      const key = quoteKey(item);
      const range = ranges.get(key);
      if (!range) return undefined;
      if (!rangeStillMatches(range, item.excerpt ?? "")) {
        ranges.delete(key);
        return undefined;
      }
      return range;
    },
    prune(annotations: readonly Annotation[]) {
      const live = new Set(annotations.map((item) => quoteKey(item)));
      for (const key of ranges.keys()) {
        if (!live.has(key)) ranges.delete(key);
      }
    },
    clear() {
      ranges.clear();
    },
    size() {
      return ranges.size;
    },
  };
}
