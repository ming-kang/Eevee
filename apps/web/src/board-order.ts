import { type ProjectId, type TicketSummary as Ticket, TicketId } from "@eevee/protocol";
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

const byRecency = (a: Ticket, b: Ticket) =>
  b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.id.localeCompare(a.id);

export function sortByRecency(tickets: readonly Ticket[]): Ticket[] {
  return tickets.toSorted(byRecency);
}

export function sortByPlacement(
  tickets: readonly Ticket[],
  { order, pinned }: BoardOrder,
): Ticket[] {
  const pinRank = (id: TicketId) => (pinned.includes(id) ? pinned.indexOf(id) : pinned.length);
  return tickets.toSorted(
    (a, b) =>
      pinRank(a.id) - pinRank(b.id) || order.indexOf(a.id) - order.indexOf(b.id) || byRecency(a, b),
  );
}

function placeSequence(ids: readonly TicketId[], sequence: readonly TicketId[]): TicketId[] {
  const unplaced = sequence.filter((id) => !ids.includes(id));
  const next = sequence.values();
  return [...unplaced, ...ids].map((id) =>
    sequence.includes(id) ? (next.next().value ?? id) : id,
  );
}

export function moveTicket(
  boardOrder: BoardOrder,
  zone: readonly TicketId[],
  id: TicketId,
  toIndex: number,
): BoardOrder {
  const from = zone.indexOf(id);
  if (from < 0 || toIndex < 0 || toIndex >= zone.length || toIndex === from) return boardOrder;
  const sequence = zone.filter((item) => item !== id).toSpliced(toIndex, 0, id);
  return boardOrder.pinned.includes(id)
    ? { ...boardOrder, pinned: placeSequence(boardOrder.pinned, sequence) }
    : { ...boardOrder, order: placeSequence(boardOrder.order, sequence) };
}

export function togglePin(pinned: readonly TicketId[], id: TicketId): TicketId[] {
  return pinned.includes(id) ? pinned.filter((item) => item !== id) : [id, ...pinned];
}
