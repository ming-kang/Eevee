import {
  formatEeveeRef,
  type ProjectId,
  type ProjectSummary,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import { useCallback, useEffect, useRef } from "react";
import { api } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import { type BoardRef, resolveBoardRef } from "./eevee-links.ts";
import { navigation } from "./navigation.ts";
import { type EnterPlace, type Place, ticketPlace, UNPOINTED } from "./place.ts";
import type { useProjectFeed } from "./project-events.tsx";
import { showError, showToast } from "./toast.ts";

const { update, pending } = navigation;

export function useWorkbenchTickets({
  projectId,
  projects,
  tickets,
  feed: { state, removed, ensureTicket, isTicketGone, watchTicket },
  openTickets,
  place: { selection, worker },
  enter,
  select,
  forgetTicket,
}: {
  projectId: ProjectId;
  projects: readonly ProjectSummary[];
  tickets: readonly TicketSummary[];
  feed: ReturnType<typeof useProjectFeed>;
  openTickets: readonly TicketId[];
  place: Place;
  enter: EnterPlace;
  select: (id: ProjectId, selection?: BoardSelection) => void;
  forgetTicket: (id: TicketId) => void;
}) {
  const loaded = state !== undefined;
  const applyBoardSelection = useCallback(
    (selection: BoardSelection, push = true) => {
      if (push) enter(ticketPlace(selection));
      else update({ ...UNPOINTED, ...ticketPlace(selection) });
    },
    [enter],
  );

  const openBoardItem = useCallback(
    (next: BoardSelection, push = true) => {
      if (tickets.some((ticket) => ticket.id === next.id)) {
        applyBoardSelection(next, push);
        return;
      }
      const current = pending();
      void ensureTicket(next.id).then((found) => {
        if (!current()) return;
        if (!found) {
          if (isTicketGone(next.id)) showError("Ticket {message} no longer exists", next.id);
          else showError("Quoted source is unavailable", next.id);
          return;
        }
        applyBoardSelection(next, push);
      });
    },
    [tickets, applyBoardSelection, ensureTicket, isTicketGone],
  );

  const openBoardRef = useCallback(
    (ref: BoardRef) => {
      const current = pending();
      const unavailable = () => {
        if (current()) showError("Quoted source is unavailable", formatEeveeRef(ref));
      };
      if (ref.projectId && !projects.some((p) => p.id === ref.projectId)) return unavailable();
      void resolveBoardRef(ref, projectId, api.getWorkerTicket)
        .then(async ({ projectId: target, selection }) => {
          if (!current()) return;
          if (target === projectId) return openBoardItem(selection);
          const { ticket } = await api.getTicket(target, selection.id);
          if (ticket.id !== selection.id) return unavailable();
          if (current()) select(target, selection);
        })
        .catch(unavailable);
    },
    [projects, projectId, openBoardItem, select],
  );

  const leaveWorker = useCallback(
    (id: TicketId) => navigation.leave({ ...UNPOINTED, ...ticketPlace({ id }) }),
    [],
  );

  const seenTicket = useRef<TicketId>(undefined);
  useEffect(() => {
    if (!loaded || removed || !openTickets.length) return;
    const visible = new Set(tickets.map((ticket) => ticket.id));
    if (selection && visible.has(selection.id)) seenTicket.current = selection.id;
    const stop = openTickets
      .filter((id) => !visible.has(id))
      .map((id) =>
        watchTicket(id, () => {
          if (!isTicketGone(id)) return;
          if (navigation.current.place.selection?.id === id) {
            if (seenTicket.current === id) showToast("Ticket deleted");
            else showError("Ticket {message} no longer exists", id);
          }
          forgetTicket(id);
        }),
      );
    return () => {
      for (const unsubscribe of stop) unsubscribe();
    };
  }, [loaded, removed, selection, tickets, openTickets, isTicketGone, watchTicket, forgetTicket]);

  useEffect(() => {
    if (!worker) return;
    let active = true;
    const ref: BoardRef =
      worker.entryId === undefined
        ? { kind: "worker", workerId: worker.workerId }
        : { kind: "message", workerId: worker.workerId, entryId: worker.entryId };
    resolveBoardRef(ref, projectId, api.getWorkerTicket).then(
      ({ selection }) => {
        if (active) update({ worker: undefined, ...ticketPlace(selection) });
      },
      () => {
        if (!active) return;
        showError("Worker {message} no longer exists", worker.workerId);
        update({ worker: undefined });
      },
    );
    return () => {
      active = false;
    };
  }, [worker, projectId]);

  return { applyBoardSelection, openBoardItem, openBoardRef, leaveWorker };
}
