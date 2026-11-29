import type { TicketRecord as TicketDocState, TicketId, WorkerId } from "@eevee/protocol";

export type IdResolution<T> =
  | { readonly kind: "match"; readonly item: T }
  | { readonly kind: "ambiguous"; readonly matches: readonly T[] }
  | { readonly kind: "not_found" };

function idOf<T extends string | { readonly id: string }>(item: T): string {
  return typeof item === "string" ? item : item.id;
}

function resolvePrefixedId<T extends string | { readonly id: string }>(
  items: readonly T[],
  rawId: string,
  prefix: string,
): IdResolution<T> {
  const needle = rawId.trim().replace(/^@/, "");
  if (needle === "") return { kind: "not_found" };

  const exact = items.find((item) => idOf(item) === needle);
  if (exact !== undefined) return { kind: "match", item: exact };

  const lower = needle.toLowerCase();
  const exactInsensitive = items.filter((item) => idOf(item).toLowerCase() === lower);
  if (exactInsensitive.length === 1 && exactInsensitive[0] !== undefined) {
    return { kind: "match", item: exactInsensitive[0] };
  }

  const matches = items.filter((item) => {
    const idLower = idOf(item).toLowerCase();
    if (idLower.startsWith(lower)) return true;
    if (idLower.startsWith(prefix)) {
      return idLower.slice(prefix.length).startsWith(lower);
    }
    return false;
  });

  if (matches.length === 1 && matches[0] !== undefined) {
    return { kind: "match", item: matches[0] };
  }
  if (matches.length > 1) {
    return { kind: "ambiguous", matches };
  }
  return { kind: "not_found" };
}

export function resolveWorkerId<T extends WorkerId | { readonly id: WorkerId }>(
  items: readonly T[],
  rawId: string,
): IdResolution<T> {
  return resolvePrefixedId(items, rawId, "worker-");
}

export function resolveTicketId<T extends TicketId | { readonly id: TicketId }>(
  items: readonly T[],
  rawId: string,
): IdResolution<T> {
  return resolvePrefixedId(items, rawId, "ticket-");
}

export type WorkerOrTicketResolution<W = { readonly id: WorkerId; readonly ticketId: TicketId }> =
  | {
      readonly kind: "match";
      readonly worker: W;
      readonly ticket?: TicketDocState;
    }
  | {
      readonly kind: "no_worker";
      readonly ticket: TicketDocState;
      readonly message: string;
    }
  | {
      readonly kind: "ambiguous";
      readonly message: string;
    }
  | {
      readonly kind: "not_found";
      readonly message: string;
    };

export function resolveWorkerOrTicketTarget<
  W extends { readonly id: WorkerId; readonly ticketId: TicketId },
>(
  workers: readonly W[],
  tickets: readonly TicketDocState[],
  rawTarget: string,
): WorkerOrTicketResolution<W> {
  const needle = rawTarget.trim().replace(/^@/, "");
  if (needle === "") {
    return { kind: "not_found", message: `Unknown worker or ticket "${rawTarget}".` };
  }
  const lower = needle.toLowerCase();

  const resolveFromTicket = (ticket: TicketDocState): WorkerOrTicketResolution<W> => {
    if (ticket.workerId === undefined) {
      return {
        kind: "no_worker",
        ticket,
        message: `Ticket ${ticket.id} is a draft and has no assigned Worker yet.`,
      };
    }
    const worker = workers.find((candidate) => candidate.id === ticket.workerId);
    if (worker === undefined) {
      return {
        kind: "not_found",
        message: `Worker ${ticket.workerId} for ticket ${ticket.id} was not found.`,
      };
    }
    return { kind: "match", worker, ticket };
  };

  if (lower.startsWith("ticket-")) {
    const ticketRes = resolveTicketId(tickets, needle);
    if (ticketRes.kind === "not_found") {
      return { kind: "not_found", message: `Unknown ticket ${rawTarget}.` };
    }
    if (ticketRes.kind === "ambiguous") {
      return {
        kind: "ambiguous",
        message: `Ambiguous ticket id "${rawTarget}"; matches: ${ticketRes.matches.map((t) => t.id).join(", ")}.`,
      };
    }
    return resolveFromTicket(ticketRes.item);
  }

  if (lower.startsWith("worker-")) {
    const workerRes = resolveWorkerId(workers, needle);
    if (workerRes.kind === "not_found") {
      return { kind: "not_found", message: `Unknown worker ${rawTarget}.` };
    }
    if (workerRes.kind === "ambiguous") {
      return {
        kind: "ambiguous",
        message: `Ambiguous worker id "${rawTarget}"; matches: ${workerRes.matches.map((w) => w.id).join(", ")}.`,
      };
    }
    const ticket = tickets.find((candidate) => candidate.id === workerRes.item.ticketId);
    return {
      kind: "match",
      worker: workerRes.item,
      ...(ticket === undefined ? {} : { ticket }),
    };
  }

  const workerRes = resolveWorkerId(workers, needle);
  if (workerRes.kind === "match") {
    const ticket = tickets.find((candidate) => candidate.id === workerRes.item.ticketId);
    return {
      kind: "match",
      worker: workerRes.item,
      ...(ticket === undefined ? {} : { ticket }),
    };
  }
  if (workerRes.kind === "ambiguous") {
    return {
      kind: "ambiguous",
      message: `Ambiguous worker id "${rawTarget}"; matches: ${workerRes.matches.map((w) => w.id).join(", ")}.`,
    };
  }

  const ticketRes = resolveTicketId(tickets, needle);
  if (ticketRes.kind === "match") {
    return resolveFromTicket(ticketRes.item);
  }
  if (ticketRes.kind === "ambiguous") {
    return {
      kind: "ambiguous",
      message: `Ambiguous ticket id "${rawTarget}"; matches: ${ticketRes.matches.map((t) => t.id).join(", ")}.`,
    };
  }

  return { kind: "not_found", message: `Unknown worker ${rawTarget}.` };
}
