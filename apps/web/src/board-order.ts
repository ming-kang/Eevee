import {
  isClosedTicket,
  type ProjectId,
  type TicketSummary as Ticket,
  TicketId,
} from "@eevee/protocol";
import { readStorageJson, removeStorage, writeStorage } from "./storage.ts";

export type BoardOrder = {
  readonly order: readonly TicketId[];
  readonly pinned: readonly TicketId[];
};

const EMPTY_BOARD_ORDER: BoardOrder = { order: [], pinned: [] };

const boardOrderKey = (projectId: ProjectId) => `eevee:board-order:${projectId}`;
const limit = 500;

function ticketList(value: unknown): TicketId[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<TicketId>();
  const result: TicketId[] = [];
  for (const item of value) {
    if (!TicketId.is(item) || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
    if (result.length >= limit) break;
  }
  return result;
}

export function loadBoardOrder(
  projectId: ProjectId,
  storage?: Pick<Storage, "getItem">,
): BoardOrder {
  const raw = readStorageJson(boardOrderKey(projectId), storage) as
    | { order?: unknown; pinned?: unknown }
    | undefined;
  if (!raw || typeof raw !== "object") return EMPTY_BOARD_ORDER;
  return { order: ticketList(raw.order), pinned: ticketList(raw.pinned) };
}

export function saveBoardOrder(
  projectId: ProjectId,
  order: BoardOrder,
  storage?: Pick<Storage, "setItem">,
) {
  writeStorage(boardOrderKey(projectId), JSON.stringify(order), storage);
}

export function clearBoardOrder(projectId: ProjectId, storage?: Pick<Storage, "removeItem">) {
  removeStorage(boardOrderKey(projectId), storage);
}

function rank(ids: readonly TicketId[], id: TicketId): number {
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

export function moveTicket(order: readonly TicketId[], id: TicketId, toIndex: number): TicketId[] {
  const rest = order.filter((item) => item !== id);
  const index = Math.max(0, Math.min(toIndex, rest.length));
  return [...rest.slice(0, index), id, ...rest.slice(index)];
}

export function stepTicket(
  boardOrder: BoardOrder,
  visibleIds: readonly TicketId[],
  id: TicketId,
  step: -1 | 1,
): BoardOrder {
  const pinned = boardOrder.pinned.includes(id);
  const zone = visibleIds.filter((item) => boardOrder.pinned.includes(item) === pinned);
  const index = zone.indexOf(id);
  const neighbor = index < 0 ? undefined : zone[index + step];
  if (neighbor === undefined) return boardOrder;
  const swap = (ids: readonly TicketId[]) =>
    ids.map((item) => (item === id ? neighbor : item === neighbor ? id : item));
  return pinned
    ? { order: boardOrder.order, pinned: swap(boardOrder.pinned) }
    : { order: swap(visibleIds), pinned: boardOrder.pinned };
}

export function togglePin(pinned: readonly TicketId[], id: TicketId): TicketId[] {
  return pinned.includes(id) ? pinned.filter((item) => item !== id) : [id, ...pinned];
}
