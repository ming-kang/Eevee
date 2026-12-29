import { type ProjectId, QuestionId } from "@eevee/protocol";
import { localDate } from "./conversation-date-core.ts";
import { readStorageJson, removeStorage, removeStoragePrefix, writeStorage } from "./storage.ts";
import type { TranscriptItem } from "./transcript.ts";
import { entryIdFromKey } from "./transcript-history.ts";

export type ReadingAnchor = { key: string; offset: number };
export type TranscriptFocus = {
  key: string;
  conversationId: number;
  offset?: number;
  turn?: boolean;
};

export function questionIdFromKey(key: string) {
  const id = key.startsWith("question:") && key.slice("question:".length);
  return QuestionId.is(id) ? id : undefined;
}

export function positionKey(project: ProjectId, conversation: number) {
  return `eevee:reading:${project}:${conversation}`;
}

export function clearProjectPositions(project: ProjectId) {
  removeStoragePrefix(`eevee:reading:${project}:`);
}

function stable(key: string) {
  return entryIdFromKey(key) !== undefined || questionIdFromKey(key) !== undefined;
}

export function readPosition(storageKey: string): ReadingAnchor | undefined {
  const value = readStorageJson(storageKey);
  if (
    value &&
    typeof value === "object" &&
    "key" in value &&
    typeof value.key === "string" &&
    stable(value.key) &&
    "offset" in value &&
    typeof value.offset === "number" &&
    Number.isFinite(value.offset)
  )
    return { key: value.key, offset: value.offset };
  return;
}

export function savePosition(storageKey: string, anchor?: ReadingAnchor) {
  if (anchor) writeStorage(storageKey, JSON.stringify(anchor));
  else removeStorage(storageKey);
}

function firstRowAfter(rows: HTMLCollection, top: number) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const node = rows[mid];
    if (node && node.getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  return low;
}

type Day = number | string;

function rowDate(item: TranscriptItem) {
  if (item.kind === "date") return item.date;
  if (item.kind === "question") return item.item.createdAt;
  if (item.kind === "worked") return item.startedAt;
  if ("at" in item) return item.at;
}

function indexDates(items: readonly TranscriptItem[], day?: Day) {
  const days = new Map<string, Day>();
  for (const item of items) {
    day = item.kind === "gap" ? undefined : (rowDate(item) ?? day);
    if (day !== undefined) days.set(item.key, day);
  }
  return { days, day };
}

export function transcriptDates(prefix: readonly TranscriptItem[]) {
  const settled = indexDates(prefix);
  let tail: readonly TranscriptItem[] = [];
  let live = new Map<string, Day>();
  return {
    get(key: string) {
      return live.get(key) ?? settled.days.get(key);
    },
    updateTail(rows: readonly TranscriptItem[]) {
      if (
        tail.length === rows.length &&
        rows.every((item, i) => {
          const previous = tail[i];
          return (
            previous &&
            previous.kind === item.kind &&
            previous.key === item.key &&
            rowDate(previous) === rowDate(item)
          );
        })
      )
        return false;
      tail = rows;
      live = indexDates(rows, settled.day).days;
      return true;
    },
  };
}

export function readingDate(
  panel: HTMLElement,
  dates: ReturnType<typeof transcriptDates>,
  selected?: string,
) {
  const rows = panel.firstElementChild?.children;
  if (!rows?.length) return;
  const top = panel.getBoundingClientRect().top;
  const bottom = top + panel.clientHeight;
  const latest = panel.scrollHeight - panel.clientHeight - panel.scrollTop <= 1;
  const line = latest ? bottom : top + (panel.scrollTop <= 1 ? 0 : panel.clientHeight * 0.3);
  let day: Day | undefined;
  let crossed = false;
  for (let i = firstRowAfter(rows, top); i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const rect = row.getBoundingClientRect();
    if (rect.top >= bottom) break;
    const key = row.getAttribute("data-transcript-key");
    if (!key) continue;
    const value = dates.get(key);
    if (value === undefined) continue;
    if (key === selected) {
      day = value;
      break;
    }
    if (!crossed) day = value;
    if (rect.bottom > line) {
      if (!selected) break;
      crossed = true;
    }
  }
  return typeof day === "number" ? localDate(new Date(day)) : day;
}

export function readingAnchor(panel: HTMLElement): ReadingAnchor | undefined {
  const rows = panel.firstElementChild?.children;
  if (!rows) return;
  const top = panel.getBoundingClientRect().top;
  let low = firstRowAfter(rows, top);
  if (low && rows[low]?.classList.contains("history-gap")) low--;
  for (let i = low; i < rows.length; i++) {
    const node = rows[i];
    const key = node?.getAttribute("data-reading-key") ?? node?.getAttribute("data-transcript-key");
    if (node && key && stable(key)) return { key, offset: node.getBoundingClientRect().top - top };
  }
  return;
}

export function rowOnScreen(pane: Element, key: string) {
  const panel = pane.querySelector(".transcript");
  const row = panel?.querySelector(`[data-transcript-key="${CSS.escape(key)}"]`);
  if (!panel || !row) return false;
  const view = panel.getBoundingClientRect();
  const { top, bottom, height } = row.getBoundingClientRect();
  return height > 0 && top >= view.top && Math.min(bottom, top + 48) <= view.bottom;
}

export function placeAnchor(panel: HTMLElement, anchor: ReadingAnchor) {
  const key = CSS.escape(anchor.key);
  const row = panel.querySelector<HTMLElement>(
    `.transcript-inner > :is([data-transcript-key="${key}"],[data-reading-key="${key}"])`,
  );
  if (!row) return false;
  const delta = row.getBoundingClientRect().top - panel.getBoundingClientRect().top - anchor.offset;
  if (Math.abs(delta) >= 1) panel.scrollTop += delta;
  return true;
}
