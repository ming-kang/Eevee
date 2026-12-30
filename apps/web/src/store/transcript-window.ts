import type { ConversationTranscript, EntryId, EntryRecord, TranscriptItem } from "@eevee/protocol";

type View = Parameters<ConversationTranscript["merge"]>[0];
const capacity = 300;
const radius = 90;
const tail = 90;
const maximum = 1200;
export const historyPageSize = 60;

export function canPrefetch(
  entries: readonly { id: number }[],
  reading: number | undefined,
  boundary: number | undefined,
) {
  if (entries.length + historyPageSize <= capacity || !reading || !boundary) return true;
  const current = entries.findIndex((entry) => entry.id === reading);
  const edge = entries.findIndex((entry) => entry.id === boundary);
  return Math.abs(current - edge) < capacity - tail - historyPageSize;
}

function retained(
  entries: readonly EntryRecord[],
  anchor: number | undefined,
  visible: readonly number[],
) {
  const length = entries.length;
  const focus = entries.findIndex((entry) => entry.id === anchor);
  const center = focus < 0 ? length - 1 : focus;
  const start = Math.min(length - capacity, Math.max(0, center - radius));
  const keep = new Set<number>();
  const include = (from: number, to: number) => {
    for (let i = Math.max(0, from); i < Math.min(to, length) && keep.size < maximum; i++)
      keep.add(i);
  };
  include(start, start + capacity - tail);
  include(length - tail, length);
  if (visible.length) {
    const ids = new Set(visible);
    const points = entries.flatMap((entry, i) => (ids.has(entry.id) ? [i] : []));
    const first = points[0];
    const last = points.at(-1);
    if (first !== undefined && last !== undefined) {
      for (const point of points) include(point, point + 1);
      // Protect both sides of a dense fold before spending the remaining space on its interior.
      for (let left = first, right = last; left <= right && keep.size < maximum; left++, right--) {
        keep.add(left);
        if (keep.size < maximum) keep.add(right);
      }
    }
  }
  return keep;
}

export class TranscriptWindow {
  #before = new Map<EntryId, EntryId>();
  #create: () => ConversationTranscript;
  #transcript: ConversationTranscript;
  #view?: View;
  anchor?: number;
  visible: readonly number[] = [];

  constructor(create: () => ConversationTranscript) {
    this.#create = create;
    this.#transcript = create();
  }

  get resume() {
    return this.#transcript.resume;
  }

  merge(view: View) {
    this.#view = view;
    const first = view.entries[0];
    if (first && view.before !== undefined) this.#before.set(first.id, view.before);
    return this.#transcript.merge(view).items;
  }

  async forward(...args: Parameters<ConversationTranscript["fillGap"]>) {
    const source = this.#transcript;
    const { items } = await source.fillGap(...args);
    return source === this.#transcript ? items : undefined;
  }

  bound(items: readonly TranscriptItem[], anchor = this.anchor, visible = this.visible) {
    const view = this.#view;
    if (!view || items.length <= capacity) return items;
    const entries: EntryRecord[] = [];
    const starts = new Set<number>();
    for (const item of items) {
      if (item.kind === "entry") entries.push(item.entry);
      else starts.add(entries.length);
    }
    if (entries.length <= capacity) return items;
    const keep = retained(entries, anchor, visible);
    if (keep.size === entries.length) return items;
    const newest = this.#transcript.newest;
    const old = this.#before;
    this.#before = new Map();
    this.#transcript = this.#create();
    let kept: readonly TranscriptItem[] = [];
    for (let i = 0; i < entries.length; ) {
      if (!keep.has(i)) {
        i++;
        continue;
      }
      const first = entries[i];
      if (!first) break;
      const before = starts.has(i) || i === 0 ? old.get(first.id) : entries[i - 1]?.id;
      let next = i + 1;
      while (keep.has(next) && !starts.has(next)) next++;
      kept = this.merge({ ...view, entries: entries.slice(i, next), before });
      i = next;
    }
    if (newest && newest > (this.#transcript.newest ?? 0)) {
      kept = this.merge({ ...view, entries: [], before: newest });
    }
    return kept;
  }
}
