import { absentTicket, type TicketView } from "@eevee/genui";
import { TicketId, type TicketSummary } from "@eevee/protocol";

export type TicketSource = {
  readonly tickets: ReadonlyMap<string, TicketSummary>;
  readonly waitingTickets?: ReadonlySet<string>;
  readonly gone: (id: TicketId) => boolean;
};

export type TicketReads = ReadonlyMap<string, TicketView>;

const ready = (ticket: TicketSummary, waitingForUser: boolean): TicketView => ({
  state: "ready",
  id: ticket.id,
  title: ticket.title,
  status: ticket.closedAt === undefined ? "open" : "closed",
  activity: ticket.closedAt === undefined ? (ticket.activity ?? "idle") : "",
  waitingForUser,
  todoProgress: ticket.todoProgress,
  preview: ticket.preview ?? "",
  lastReply: ticket.lastWorker?.text ?? "",
});

const views = new WeakMap<TicketSummary, Map<boolean, TicketView>>();
const updates = new WeakMap<TicketView, number>();

export function ticketView(source: TicketSource, id: string): TicketView {
  if (!TicketId.is(id)) return absentTicket(id, "missing");
  const ticket = source.tickets.get(id);
  if (!ticket) return absentTicket(id, source.gone(id) ? "missing" : "loading");
  const waiting = source.waitingTickets?.has(id) ?? false;
  const cached = views.get(ticket) ?? new Map<boolean, TicketView>();
  views.set(ticket, cached);
  const view = cached.get(waiting) ?? ready(ticket, waiting);
  cached.set(waiting, view);
  updates.set(view, ticket.updatedAt);
  return view;
}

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

/** What to say about the Tickets a block shows. A card says itself when its Ticket is missing. */
export function liveTickets({
  reads,
  cards,
  source,
  since,
}: {
  readonly reads: TicketReads;
  readonly cards: readonly string[];
  readonly source: TicketSource;
  readonly since: number;
}) {
  const shown = new Map([...cards.map((id) => [id, ticketView(source, id)] as const), ...reads]);
  const ready = [...shown.values()].filter(({ state }) => state === "ready");
  const readAs = (state: TicketView["state"]) =>
    [...reads].flatMap(([id, view]) => (view.state === state ? [id] : []));
  return {
    live: ready.length > 0,
    changed: ready.some((view) => (updates.get(view) ?? 0) > since),
    loading: readAs("loading"),
    missing: readAs("missing").filter((id) => !cards.includes(id)),
  };
}
