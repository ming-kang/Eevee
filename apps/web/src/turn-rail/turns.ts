import type { RouterTurnsPage } from "@eevee/protocol";
import { clamp, type Position } from "../reading-rail/scale.ts";

export function tickWidth(length: number) {
  return 4 + 14 * (1 - Math.exp(-Math.log1p(length) / 5.5));
}

type Anchor = { entryId: number; top: number };
type Group = { first?: number; top: number; bottom: number; users: Anchor[] };
export type Viewport = {
  height: number;
  width: number;
  scrollHeight: number;
  partial?: boolean;
  groups: Group[];
};
export type TurnIndex = { page: RouterTurnsPage; byEntry: ReadonlyMap<number, number> };
type Slot = { turn: number; entryId?: number; start: number; end: number };
type Reading = { position?: Position; request?: number; pinned?: boolean };

export function mergeWindow(
  previous: TurnIndex | undefined,
  page: RouterTurnsPage,
  entryId?: number,
): TurnIndex {
  if (previous && previous.page.through > page.through) return previous;
  const retain =
    previous &&
    previous.page.firstEntryId === page.firstEntryId &&
    previous.page.total <= page.total;
  const byEntry = new Map(retain ? previous.byEntry : undefined);
  while (byEntry.size > 384) {
    const oldest = byEntry.keys().next().value;
    if (oldest === undefined) break;
    byEntry.delete(oldest);
  }
  if (page.firstEntryId !== null) byEntry.set(page.firstEntryId, 0);
  for (const row of page.rows) byEntry.set(row.entryId, row.turn);
  if (entryId && page.focus !== null) byEntry.set(entryId, page.focus);
  return { page, byEntry };
}

export function measureViewport(panel: HTMLElement): Viewport {
  const { clientHeight: height, clientWidth: width, scrollHeight, scrollTop } = panel;
  const origin = scrollTop - panel.getBoundingClientRect().top;
  let group: Group = { top: 0, bottom: scrollHeight, users: [] };
  const groups = [group];
  for (const row of panel.querySelectorAll<HTMLElement>(
    '[data-user-entry], [data-entry-id], [data-kind="gap"]',
  )) {
    if (row.dataset.kind === "gap") {
      const top = origin + row.getBoundingClientRect().bottom;
      group.bottom = top;
      group = { top, bottom: scrollHeight, users: [] };
      groups.push(group);
      continue;
    }
    const entryId = Number(row.dataset.userEntry ?? row.dataset.entryId);
    if (!Number.isSafeInteger(entryId) || entryId < 1) continue;
    group.first ??= entryId;
    if (
      (row.dataset.userEntry || row.dataset.railEntry) &&
      group.users.at(-1)?.entryId !== entryId
    ) {
      group.users.push({ entryId, top: origin + row.getBoundingClientRect().top });
    }
  }
  const partial = groups.length > 1 || !!panel.querySelector('[data-kind="earlier"]');
  return {
    height,
    width,
    scrollHeight,
    partial,
    groups: groups.filter((g) => g.first !== undefined),
  };
}

function firstOrdinal(group: Group, index: TurnIndex) {
  for (const [i, user] of group.users.entries()) {
    const turn = index.byEntry.get(user.entryId);
    if (turn !== undefined) return turn - i;
  }
  if (group.users.length || !group.first) return;
  const id = group.first;
  const exact = index.byEntry.get(id);
  if (exact !== undefined) return exact;
  const { page } = index;
  if (id > page.through) return;
  const row = page.rows.findLast((row) => row.entryId <= id);
  if (row && (row.turn === page.total - 1 || row !== page.rows.at(-1))) return row.turn;
}

export function bindTurns(view: Viewport, index?: TurnIndex) {
  const { height, scrollHeight } = view;
  const line = height * 0.3;
  const bottom = Math.max(0, scrollHeight - height);
  const stop = (top: number) => clamp(Math.round(top - line), 0, bottom);
  const total = index?.page.total ?? 0;
  const slots = new Map<number, Slot>();
  const regions = view.groups.map((group) => {
    const rows: Slot[] = [];
    const first = index && firstOrdinal(group, index);
    const request = group.users.at(-1)?.entryId ?? group.first;
    const top = stop(group.top);
    if (first === undefined) return { top, rows, request };
    const add = (turn: number, from: number, to: number, entryId?: number) => {
      if (turn < 0 || turn >= total) return;
      const row = slots.get(turn) ?? { turn, entryId, start: stop(from), end: stop(to) };
      row.end = stop(to);
      row.entryId ??= entryId;
      rows.push(row);
      slots.set(turn, row);
    };
    const user = group.users[0];
    if (!user) add(first, group.top, group.bottom);
    else if (first > 0 && group.first !== user.entryId) add(first - 1, group.top, user.top);
    for (const [i, anchor] of group.users.entries()) {
      add(first + i, anchor.top, group.users[i + 1]?.top ?? group.bottom, anchor.entryId);
    }
    return { top, rows };
  });
  const newest = view.groups.at(-1)?.users.at(-1)?.entryId;
  const update = newest && index && newest > index.page.through ? newest : undefined;
  return {
    slots,
    total,
    read(scrollTop: number, confirmed?: number): Reading {
      const selected = confirmed !== undefined && slots.get(confirmed);
      if (selected && Math.abs(selected.start - scrollTop) < 1) {
        return { position: { turn: selected.turn, ratio: 0 }, pinned: true, request: update };
      }
      const region = regions.findLast((r) => r.top <= scrollTop) ?? regions[0];
      if (!region) return {};
      if (region.request) return { request: region.request };
      const first = region.rows[0];
      const row =
        scrollTop <= 0 ? first : (region.rows.findLast((r) => r.start <= scrollTop) ?? first);
      if (!row) return { request: update };
      const ratio =
        scrollTop >= bottom
          ? 1
          : clamp((scrollTop - row.start) / Math.max(1, row.end - row.start), 0, 1);
      return { position: { turn: row.turn, ratio }, request: update };
    },
  };
}
