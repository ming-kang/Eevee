import type { WorkerMessagesPage } from "@eevee/protocol";
import { clamp } from "../reading-rail/scale.ts";
import type { Viewport } from "../turn-rail/turns.ts";

export function workerReading(view: Viewport, top: number, confirmed?: number) {
  const line = view.height * 0.3;
  const bottom = Math.max(0, view.scrollHeight - view.height);
  const stop = (y: number) => clamp(Math.round(y - line + 1), 0, bottom);
  const group = view.groups.findLast((g) => g.top <= top + line) ?? view.groups[0];
  if (!group) return;
  const pinned = confirmed !== undefined && group.users.find((row) => row.entryId === confirmed);
  if (pinned && Math.abs(stop(pinned.top) - top) <= 1)
    return { entryId: pinned.entryId, ratio: 0, pinned: true };
  const index =
    top <= 0 && group.users[0] && stop(group.users[0].top) === 0
      ? 0
      : group.users.findLastIndex((row) => stop(row.top) <= top + 1);
  const current = group.users[index];
  if (!current) return group.first ? { entryId: group.first, ratio: 0, pinned: false } : undefined;
  const start = stop(current.top);
  const end = stop(group.users[index + 1]?.top ?? group.bottom);
  return {
    entryId: current.entryId,
    ratio: clamp((top - start) / Math.max(1, end - start), 0, 1),
    pinned: false,
  };
}

export type MessageWindow = { page: WorkerMessagesPage; anchor?: number };
export function messageIndex(window: MessageWindow | undefined, id: number) {
  if (!window) return;
  const { page, anchor } = window;
  if (anchor === id) return page.focus ?? undefined;
  return page.rows.find((row) => row.entryId === id)?.index;
}
