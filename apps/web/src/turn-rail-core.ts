import { plainText } from "@eevee/protocol";
import { plainReply, type ReadReply, replyText } from "./genui/readable.ts";
import type { Prose, TranscriptItem } from "./transcript.ts";

type TurnPreview = { key: string; question: string; answer: string };

const QUESTION_CHARS = 160;
const ANSWER_CHARS = 280;
export const USER_TURN_SELECTOR = ".user-message[data-transcript-key]";
const READING_ANCHOR = 0.3;
const START_SLACK_PX = 1;
const END_SLACK_PX = 8;

type RailPanel = Pick<
  HTMLElement,
  "scrollTop" | "scrollHeight" | "clientHeight" | "getBoundingClientRect" | "querySelectorAll"
>;

const previews = new WeakMap<Prose, { read: ReadReply; text: string }>();

function previewText(item: Prose, read: ReadReply) {
  const cached = previews.get(item);
  if (cached?.read === read) return cached.text;
  const first = item.annotations?.[0];
  const text =
    item.kind === "user"
      ? plainText(item.text.trim() || first?.feedback || first?.excerpt || "").slice(
          0,
          QUESTION_CHARS,
        )
      : plainText(replyText(read, item)).slice(0, ANSWER_CHARS);
  previews.set(item, { read, text });
  return text;
}

export function turnPreviews(
  items: readonly TranscriptItem[],
  read: ReadReply = plainReply,
): TurnPreview[] {
  const turns: TurnPreview[] = [];
  let current: TurnPreview | undefined;
  for (const item of items) {
    if (item.kind === "gap") current = undefined;
    if (item.kind === "user") {
      const question = previewText(item, read);
      current = question ? { key: item.key, question, answer: "" } : undefined;
      if (current) turns.push(current);
      continue;
    }
    if (!current || current.answer || item.kind !== "assistant" || item.interim) continue;
    current.answer = previewText(item, read);
  }
  return turns;
}

export const RAIL_FADE_LENGTH_PX = 44;
export const RAIL_FADE_RAMP_PX = 24;

export type RailEdgeFades = { top: number; bottom: number };

export function railEdgeFades(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
): RailEdgeFades {
  if (clientHeight <= 0 || scrollHeight - clientHeight <= 2) return { top: 0, bottom: 0 };
  const ratio = (remaining: number) => Math.min(1, Math.max(0, remaining) / RAIL_FADE_RAMP_PX);
  const round = (value: number) => Math.round(value * 100) / 100;
  return {
    top: round(ratio(scrollTop) * RAIL_FADE_LENGTH_PX),
    bottom: round(ratio(scrollHeight - clientHeight - scrollTop) * RAIL_FADE_LENGTH_PX),
  };
}

export type EdgeTurn = { readonly key: string; readonly top: number };

export function turnDestination(
  rowTop: number,
  height: number,
  {
    clientHeight,
    scrollHeight,
    scrollTop,
  }: Pick<RailPanel, "clientHeight" | "scrollHeight" | "scrollTop">,
) {
  const end = Math.max(0, scrollHeight - clientHeight);
  const offset = Math.max(0, clientHeight * READING_ANCHOR - height / 2);
  const top = Math.min(end, Math.max(0, rowTop - offset));
  const clamped = top <= START_SLACK_PX || end - top < END_SLACK_PX;
  return { top, clamped, instant: clamped || Math.abs(top - scrollTop) > clientHeight * 2 };
}

export function revealScrollTop(
  scrollTop: number,
  viewHeight: number,
  top: number,
  height: number,
) {
  const margin = Math.min(RAIL_FADE_LENGTH_PX, Math.max(0, (viewHeight - height) / 2));
  if (top < scrollTop + margin) return Math.max(0, top - margin);
  return Math.max(scrollTop, top + height + margin - viewHeight);
}

export function prependedTicks(
  previous: readonly { key: string }[],
  next: readonly { key: string }[],
): number {
  const first = previous[0]?.key;
  if (!first || next[0]?.key === first) return 0;
  return Math.max(
    0,
    next.findIndex((tick) => tick.key === first),
  );
}

export function sameKeys(previous: readonly string[], next: readonly string[]): boolean {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i++) {
    if (previous[i] !== next[i]) return false;
  }
  return true;
}

export function sameTickItems<T extends { readonly key: string; readonly question: string }>(
  previous: readonly T[],
  next: readonly T[],
): boolean {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i++) {
    const a = previous[i];
    const b = next[i];
    if (a?.key !== b?.key || a?.question !== b?.question) return false;
  }
  return true;
}

function lastAtOrBefore(
  anchor: number,
  lo: number,
  hi: number,
  fallback: number,
  topAt: (position: number) => number,
): number {
  let best = fallback;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (topAt(mid) <= anchor) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function locateTurnPosition(
  anchor: number,
  count: number,
  topAt: (position: number) => number,
  hint = 0,
): number {
  if (count <= 0) return -1;
  if (count === 1) return 0;
  const current = Math.min(Math.max(hint, 0), count - 1);
  if (topAt(current) > anchor) {
    if (!current || topAt(current - 1) <= anchor) return Math.max(0, current - 1);
    return lastAtOrBefore(anchor, 0, current - 2, 0, topAt);
  }
  if (current + 1 === count || topAt(current + 1) > anchor) return current;
  if (current + 2 === count || topAt(current + 2) > anchor) return current + 1;
  return lastAtOrBefore(anchor, current + 3, count - 1, current + 2, topAt);
}

export class TurnPositionIndex {
  private keys: string[] = [];
  private rows = new Map<string, HTMLElement>();
  private present: number[] = [];
  private synced = false;
  private hint = 0;

  setKeys(keys: readonly string[]): boolean {
    if (sameKeys(this.keys, keys)) return false;
    this.keys = keys.slice();
    this.synced = false;
    this.hint = 0;
    return true;
  }

  markRowsChanged(): void {
    this.synced = false;
  }

  private syncRows(panel: RailPanel): void {
    const list = panel.querySelectorAll<HTMLElement>(USER_TURN_SELECTOR);
    const rows = new Map<string, HTMLElement>();
    for (let i = 0; i < list.length; i++) {
      const row = list[i];
      const key = row?.getAttribute("data-transcript-key");
      if (row && key && !rows.has(key)) rows.set(key, row);
    }
    const present: number[] = [];
    for (let i = 0; i < this.keys.length; i++) {
      const key = this.keys[i];
      if (key !== undefined && rows.has(key)) present.push(i);
    }
    this.rows = rows;
    this.present = present;
    this.synced = true;
  }

  keyAt(index: number): string | undefined {
    return index >= 0 ? this.keys[index] : undefined;
  }

  active(panel: RailPanel, edgeTurn?: EdgeTurn): number {
    const count = this.keys.length;
    if (count === 0) return -1;
    const { scrollTop, clientHeight, scrollHeight } = panel;
    if (edgeTurn && Math.abs(scrollTop - edgeTurn.top) < 1) {
      const chosen = this.keys.indexOf(edgeTurn.key);
      if (chosen >= 0) return chosen;
    }
    if (clientHeight <= 0) {
      return Math.min(Math.max(this.hint, 0), count - 1);
    }
    if (scrollHeight - scrollTop - clientHeight < END_SLACK_PX) {
      this.hint = count - 1;
      return this.hint;
    }
    if (scrollTop <= START_SLACK_PX) {
      this.hint = 0;
      return 0;
    }
    if (!this.synced) this.syncRows(panel);

    for (let attempt = 0; attempt < 2; attempt++) {
      const list = this.present;
      if (list.length === 0) return Math.min(Math.max(this.hint, 0), count - 1);
      const panelTop = panel.getBoundingClientRect().top;
      const anchor = clientHeight * READING_ANCHOR;
      let disconnected = false;
      const topAt = (position: number): number => {
        const keyIndex = list[position] ?? 0;
        const key = this.keys[keyIndex];
        const row = key !== undefined ? this.rows.get(key) : undefined;
        if (!row?.isConnected) {
          disconnected = true;
          return Number.POSITIVE_INFINITY;
        }
        return row.getBoundingClientRect().top - panelTop;
      };
      const pos = locateTurnPosition(anchor, list.length, topAt, this.hint);
      if (disconnected && attempt === 0) {
        this.syncRows(panel);
        continue;
      }
      const index = pos >= 0 ? (list[pos] ?? 0) : 0;
      this.hint = Math.max(pos, 0);
      return index;
    }
    return Math.min(Math.max(this.hint, 0), count - 1);
  }
}

export type TickFocus = { active: number; focus: number };
export type TickState = { distance: number; current: boolean; tabIndex: number };

export function tickStateAt(index: number, active: number, focus: number): TickState {
  return {
    distance: Math.min(Math.abs(index - focus), 3),
    current: index === active,
    tabIndex: index === Math.max(0, active) ? 0 : -1,
  };
}

export function tickIndicesToUpdate(previous: TickFocus, next: TickFocus, count: number): number[] {
  if (count <= 0) return [];
  const indices = new Set<number>();
  const addRange = (center: number) => {
    for (let i = Math.max(0, center - 3); i <= Math.min(count - 1, center + 3); i++) {
      indices.add(i);
    }
  };
  addRange(previous.focus);
  addRange(next.focus);
  if (previous.active >= 0 && previous.active < count) indices.add(previous.active);
  if (next.active >= 0 && next.active < count) indices.add(next.active);
  if (previous.active !== next.active) indices.add(0);
  return Array.from(indices).sort((a, b) => a - b);
}
