import type { ProjectId, TicketSummary } from "@eevee/protocol";
import { useEffect, useSyncExternalStore } from "react";
import {
  type FinishedReads,
  loadFinishedReads,
  openFinished,
  saveFinishedReads,
} from "./ticket-reads.ts";

const listeners = new Set<() => void>();
const loaded = new Map<ProjectId, FinishedReads>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function current(projectId: ProjectId) {
  const known = loaded.get(projectId) ?? loadFinishedReads(projectId);
  loaded.set(projectId, known);
  return known;
}

export const useFinishedReads = (projectId: ProjectId) =>
  useSyncExternalStore(subscribe, () => current(projectId));

export function useOpenedFinish(projectId: ProjectId, ticket: TicketSummary, shown: boolean) {
  useEffect(() => {
    if (!shown) return;
    const next = openFinished(current(projectId), ticket);
    if (next === loaded.get(projectId)) return;
    loaded.set(projectId, next);
    saveFinishedReads(projectId, next);
    for (const listener of listeners) listener();
  }, [projectId, ticket, shown]);
}
