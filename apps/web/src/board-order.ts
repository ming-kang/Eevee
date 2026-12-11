import type { TicketSummary as Ticket } from "@eevee/protocol";
import { isClosedTicket } from "./board.ts";
import { readStorageJson, removeStorage, writeStorage } from "./storage.ts";

export type BoardOrder = {
  readonly order: readonly string[];
  readonly pinned: readonly string[];
};

export const EMPTY_BOARD_ORDER: BoardOrder = { order: [], pinned: [] };

const boardOrderKey = (projectId: string) => `eevee:board-order:${projectId}`;
const limit = 500;

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
    if (result.length >= limit) break;
  }
  return result;
}

export function loadBoardOrder(projectId: string, storage?: Pick<Storage, "getItem">): BoardOrder {
  const raw = readStorageJson(boardOrderKey(projectId), storage) as
    | { order?: unknown; pinned?: unknown }
    | undefined;
  if (!raw || typeof raw !== "object") return EMPTY_BOARD_ORDER;
  return { order: stringList(raw.order), pinned: stringList(raw.pinned) };
}

export function saveBoardOrder(
  projectId: string,
  order: BoardOrder,
  storage?: Pick<Storage, "setItem">,
) {
  writeStorage(boardOrderKey(projectId), JSON.stringify(order), storage);
}

export function clearBoardOrder(projectId: string) {
  removeStorage(boardOrderKey(projectId));
}

export function pruneBoardOrder(order: BoardOrder, validIds: ReadonlySet<string>): BoardOrder {
  const keep = (ids: readonly string[]) => ids.filter((id) => validIds.has(id));
  return { order: keep(order.order), pinned: keep(order.pinned) };
}

function rank(ids: readonly string[], id: string): number {
  const index = ids.indexOf(id);
  return index >= 0 ? index : Number.MAX_SAFE_INTEGER;
}

export function sortOpenTickets(
  tickets: readonly Ticket[],
  { order, pinned }: BoardOrder,
): Ticket[] {
  return tickets
    .filter((ticket) => !isClosedTicket(ticket))
    .sort((a, b) => {
      const pinA = rank(pinned, a.id);
      const pinB = rank(pinned, b.id);
      if (pinA !== pinB) return pinA - pinB;
      const orderA = rank(order, a.id);
      const orderB = rank(order, b.id);
      if (orderA !== orderB) return orderA - orderB;
      return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id);
    });
}

export function sortDoneTickets(tickets: readonly Ticket[]): Ticket[] {
  return tickets
    .filter(isClosedTicket)
    .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
}

export function moveTicket(order: readonly string[], id: string, toIndex: number): string[] {
  const rest = order.filter((item) => item !== id);
  const index = Math.max(0, Math.min(toIndex, rest.length));
  return [...rest.slice(0, index), id, ...rest.slice(index)];
}

export function stepTicket(
  boardOrder: BoardOrder,
  visibleIds: readonly string[],
  id: string,
  step: -1 | 1,
): BoardOrder {
  const pinned = boardOrder.pinned.includes(id);
  const zone = visibleIds.filter((item) => boardOrder.pinned.includes(item) === pinned);
  const index = zone.indexOf(id);
  const neighbor = index < 0 ? undefined : zone[index + step];
  if (neighbor === undefined) return boardOrder;
  const swap = (ids: readonly string[]) =>
    ids.map((item) => (item === id ? neighbor : item === neighbor ? id : item));
  return pinned
    ? { order: boardOrder.order, pinned: swap(boardOrder.pinned) }
    : { order: swap(visibleIds), pinned: boardOrder.pinned };
}

export function togglePin(pinned: readonly string[], id: string): string[] {
  return pinned.includes(id) ? pinned.filter((item) => item !== id) : [id, ...pinned];
}
