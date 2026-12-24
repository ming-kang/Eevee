import { type TicketActivity, TicketId, type TicketSummary } from "@eevee/protocol";

export type TicketView = {
  readonly state: "ready" | "loading" | "missing";
  readonly id: string;
  readonly title: string;
  readonly status: TicketSummary["status"] | "unknown";
  readonly blockedReason: string;
  readonly activity: TicketActivity | "";
  readonly waitingForUser: boolean;
  readonly todos: readonly { readonly text: string; readonly done: boolean }[];
  readonly doneCount: number;
  readonly workers: readonly {
    readonly id: string;
    readonly title: string;
    readonly phase: "running" | "queued" | "waiting";
    readonly progress: string;
  }[];
  readonly conclusion: string;
};

export type TicketSource = {
  readonly tickets: ReadonlyMap<string, TicketSummary>;
  readonly waitingTickets?: ReadonlySet<string>;
  readonly gone: (id: TicketId) => boolean;
};

export type TicketReads = ReadonlyMap<string, TicketView>;

const absent = (id: string, state: "loading" | "missing"): TicketView => ({
  state,
  id,
  title: id,
  status: "unknown",
  blockedReason: "",
  activity: "",
  waitingForUser: false,
  todos: [],
  doneCount: 0,
  workers: [],
  conclusion: "",
});

const ready = (ticket: TicketSummary, waitingForUser: boolean): TicketView => ({
  state: "ready",
  id: ticket.id,
  title: ticket.title,
  status: ticket.status,
  blockedReason: ticket.blockedReason ?? "",
  activity: ticket.activity ?? "",
  waitingForUser,
  todos: ticket.todos.map(({ text, done }) => ({ text, done })),
  doneCount: ticket.todos.filter(({ done }) => done).length,
  workers: (ticket.workerProgress ?? []).map(({ workerId, title, phase, progress }) => ({
    id: workerId,
    title,
    phase: phase ?? "running",
    progress: progress ?? "",
  })),
  conclusion: ticket.acceptance?.conclusion ?? "",
});

const views = new WeakMap<TicketSummary, Map<boolean, TicketView>>();

export function ticketView(source: TicketSource, id: string): TicketView {
  if (!TicketId.is(id)) return absent(id, "missing");
  const ticket = source.tickets.get(id);
  if (!ticket) return absent(id, source.gone(id) ? "missing" : "loading");
  if (ticket.partial) return absent(id, "loading");
  const waiting = source.waitingTickets?.has(id) ?? false;
  const cached = views.get(ticket) ?? new Map<boolean, TicketView>();
  views.set(ticket, cached);
  const view = cached.get(waiting) ?? ready(ticket, waiting);
  cached.set(waiting, view);
  return view;
}

/** Remembers what one evaluation read. A Ticket being fetched again keeps the view it had. */
export function trackTickets(source: TicketSource, before?: TicketReads) {
  const reads = new Map<string, TicketView>();
  return {
    reads: reads as TicketReads,
    useTicket(id: string): TicketView {
      const now = ticketView(source, id);
      const last = before?.get(id);
      const view = now.state === "loading" && last?.state === "ready" ? last : now;
      reads.set(id, view);
      return view;
    },
  };
}

export function readsChanged(reads: TicketReads, source: TicketSource): boolean {
  for (const [id, before] of reads) {
    const now = ticketView(source, id);
    if (
      now.state === "ready" ? now !== before : now.state === "missing" && now.state !== before.state
    )
      return true;
  }
  return false;
}

export const unresolvedTickets = (ids: Iterable<string>, source: TicketSource): TicketId[] =>
  [...ids].filter((id): id is TicketId => ticketView(source, id).state === "loading");
