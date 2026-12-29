import { type ProjectId, TicketId, type TicketSummary } from "@eevee/protocol";
import { onProjectRemoved } from "../../store/project-removal.ts";
import { forget, recall, remember } from "../../workbench/storage.ts";

export type Placement = { pinned: TicketId[]; order: TicketId[] };
export const pageSizes = [10, 15, 20, 50];
export type BoardPreferences = Placement & { size: number };

const key = (id: ProjectId) => `eevee:board:${id}`;
onProjectRemoved((id) => forget(key(id)));

function ids(input: unknown): TicketId[] {
  return Array.isArray(input) ? [...new Set(input.filter(TicketId.is))] : [];
}

export function readPreferences(projectId: ProjectId): BoardPreferences {
  let saved: Partial<BoardPreferences> | undefined;
  try {
    saved = JSON.parse(recall(key(projectId)) ?? "{}");
  } catch {}
  return {
    size: saved?.size && pageSizes.includes(saved.size) ? saved.size : 15,
    pinned: ids(saved?.pinned),
    order: ids(saved?.order),
  };
}

export function savePreferences(projectId: ProjectId, next: BoardPreferences) {
  remember(key(projectId), JSON.stringify(next));
}

export function placeTickets(tickets: readonly TicketSummary[], placement: Placement) {
  const pins = new Map(placement.pinned.map((id, index) => [id, index]));
  const order = new Map(placement.order.map((id, index) => [id, index]));
  return tickets.toSorted(
    (a, b) =>
      (pins.get(a.id) ?? pins.size) - (pins.get(b.id) ?? pins.size) ||
      (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1) ||
      b.createdAt - a.createdAt ||
      TicketId.number(b.id) - TicketId.number(a.id),
  );
}

export function togglePin(placement: Placement, id: TicketId): Placement {
  const { pinned } = placement;
  return {
    ...placement,
    pinned: pinned.includes(id) ? pinned.filter((item) => item !== id) : [id, ...pinned],
  };
}

export function moveTicket(
  placement: Placement,
  tickets: readonly TicketSummary[],
  from: TicketId,
  to: TicketId,
): Placement {
  const pins = new Set(placement.pinned);
  if (from === to || pins.has(from) !== pins.has(to)) return placement;
  const zone = tickets.map(({ id }) => id).filter((id) => pins.has(id) === pins.has(from));
  const index = zone.indexOf(to);
  if (index < 0 || !zone.includes(from)) return placement;
  const moved = zone.filter((id) => id !== from).toSpliced(index, 0, from);
  const field = pins.has(from) ? "pinned" : "order";
  const visible = new Set(zone);
  const hidden = placement[field].filter((id) => !visible.has(id));
  return { ...placement, [field]: [...moved, ...hidden] };
}
