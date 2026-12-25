import type { ProjectId, TicketSummary } from "@eevee/protocol";
import { useSyncExternalStore } from "react";
import { loadTicketReads, readTicket, saveTicketReads, type TicketReads } from "./ticket-reads.ts";

const listeners = new Set<() => void>();
const loaded = new Map<ProjectId, TicketReads>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function current(projectId: ProjectId) {
  const known = loaded.get(projectId) ?? loadTicketReads(projectId);
  loaded.set(projectId, known);
  return known;
}

export const useTicketReads = (projectId: ProjectId) =>
  useSyncExternalStore(subscribe, () => current(projectId));

export function markTicketRead(projectId: ProjectId, ticket: TicketSummary) {
  const next = readTicket(current(projectId), ticket);
  if (next === loaded.get(projectId)) return;
  loaded.set(projectId, next);
  saveTicketReads(projectId, next);
  for (const listener of listeners) listener();
}
