import type { Ticket, Worker } from "@eevee/protocol";

export type BoardSelection = { kind: "ticket" | "worker"; id: string };

export function workerNoticeSelection(
  workerId: string,
  tickets: Ticket[],
  workers: Worker[],
): BoardSelection | undefined {
  const worker = workers.find((item) => item.id === workerId);
  const ticket = tickets.find((item) => item.id === worker?.ticketId || item.workerId === workerId);
  if (ticket) return { kind: "ticket", id: ticket.id };
  if (worker) return { kind: "worker", id: worker.id };
}

export function resolveBoardSelection(
  selection: BoardSelection,
  tickets: Ticket[],
  workers: Worker[],
) {
  if (selection.kind === "worker") {
    const worker = workers.find((item) => item.id === selection.id);
    return worker && { worker, ticket: undefined };
  }
  const ticket = tickets.find((item) => item.id === selection.id);
  return ticket && { ticket, worker: workers.find((worker) => worker.id === ticket.workerId) };
}

export function activeBoardWork(tickets: Ticket[], workers: Worker[]) {
  const active = workers.filter(({ status }) => status === "running" || status === "stopping");
  if (!active.length) return undefined;

  const activeIds = new Set(active.map(({ id }) => id));
  const ticket = tickets.reduce<Ticket | undefined>((latest, item) => {
    if (!item.workerId || !activeIds.has(item.workerId)) return latest;
    return !latest || item.updatedAt > latest.updatedAt ? item : latest;
  }, undefined);
  const count = active.length;
  if (ticket) {
    return {
      count,
      selection: { kind: "ticket", id: ticket.id } satisfies BoardSelection,
      title: ticket.title,
      progress: ticket.progress,
    };
  }
  const worker = active.reduce((latest, item) =>
    item.updatedAt > latest.updatedAt ? item : latest,
  );
  return {
    count,
    selection: { kind: "worker", id: worker.id } satisfies BoardSelection,
    title: worker.description || worker.id,
    progress: undefined,
  };
}
