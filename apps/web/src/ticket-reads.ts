import type { ProjectId, TicketId, TicketSummary } from "@eevee/protocol";
import { readStorageJson, removeStorage, writeStorage } from "./storage.ts";

const OPENED_LIMIT = 100;

const storageKey = (projectId: ProjectId) => `eevee:finished-seen:${projectId}`;

export type FinishedReads = {
  readonly since: number;
  readonly opened: Readonly<Record<string, number>>;
};

type Finished = Pick<TicketSummary, "id" | "status" | "acceptance">;

const finishedAt = ({ status, acceptance }: Finished) =>
  status === "done" ? acceptance?.at : undefined;

export function loadFinishedReads(
  projectId: ProjectId,
  storage?: Pick<Storage, "getItem" | "setItem">,
): FinishedReads {
  const value = readStorageJson(storageKey(projectId), storage);
  if (value && typeof value === "object" && "since" in value && typeof value.since === "number") {
    const opened = "opened" in value && typeof value.opened === "object" ? value.opened : {};
    return { since: value.since, opened: { ...(opened as Record<string, number>) } };
  }
  const fresh = { since: Date.now(), opened: {} };
  saveFinishedReads(projectId, fresh, storage);
  return fresh;
}

export function saveFinishedReads(
  projectId: ProjectId,
  reads: FinishedReads,
  storage?: Pick<Storage, "setItem">,
) {
  writeStorage(storageKey(projectId), JSON.stringify(reads), storage);
}

export function clearFinishedReads(projectId: ProjectId) {
  removeStorage(storageKey(projectId));
}

export function isUnseenFinish(ticket: Finished, { since, opened }: FinishedReads) {
  const at = finishedAt(ticket);
  return at !== undefined && at > Math.max(since, opened[ticket.id] ?? 0);
}

export function openFinished(reads: FinishedReads, ticket: Finished): FinishedReads {
  const at = finishedAt(ticket);
  if (at === undefined || !isUnseenFinish(ticket, reads)) return reads;
  const opened: [TicketId | string, number][] = Object.entries({
    ...reads.opened,
    [ticket.id]: at,
  });
  opened.sort(([, left], [, right]) => right - left);
  const dropped = opened[OPENED_LIMIT]?.[1];
  return {
    since: Math.max(reads.since, dropped ?? 0),
    opened: Object.fromEntries(opened.slice(0, OPENED_LIMIT)),
  };
}
