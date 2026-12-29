import {
  absentTicket,
  CATALOG,
  type Program,
  REPLACEMENTS,
  render,
  type StateStore,
  type TicketView,
} from "@eevee/genui";
import { TicketId, type TicketSummary } from "@eevee/protocol";
import type { ProjectSnapshot } from "../../store/projects-store.ts";

type Earlier = (ticketId: TicketId) => TicketSummary | null | undefined;

export function ticketView(
  snapshot: ProjectSnapshot | undefined,
  id: string,
  earlier?: Earlier,
): TicketView {
  if (!snapshot || !TicketId.is(id) || snapshot.removed) return absentTicket(id, "missing");
  const ticket =
    snapshot.tickets.find((t) => t.id === id) ?? (snapshot.history ? earlier?.(id) : undefined);
  if (!ticket) {
    const pending =
      ticket !== null && !snapshot.error && (snapshot.seq === undefined || !!snapshot.history);
    return absentTicket(id, pending ? "loading" : "missing");
  }
  const closed = ticket.closedAt !== undefined;
  return {
    id,
    state: "ready",
    title: ticket.title,
    preview: ticket.preview ?? "",
    todoProgress: ticket.todoProgress,
    status: closed ? "closed" : "open",
    activity: closed ? "" : (ticket.activity ?? "idle"),
    waitingForUser: snapshot.questions.some(
      (item) => item.ticketId === id && item.status === "pending",
    ),
  };
}

export function renderLocal(
  program: Program,
  state: StateStore,
  snapshot: ProjectSnapshot | undefined,
  locale: string,
  refused: () => void,
  failed: (message: string) => void,
  earlier?: Earlier,
) {
  return render(program, {
    state,
    catalog: CATALOG,
    replacements: REPLACEMENTS,
    locale,
    host: {
      useTicket: (id) => ticketView(snapshot, id, earlier),
      accepts: () => false,
      open: refused,
      copy: refused,
      draft: refused,
    },
    onRefused: refused,
    onDiagnostic: (problem) => failed(problem.message),
  });
}
