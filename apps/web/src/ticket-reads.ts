import type { ProjectId, TicketSummary } from "@eevee/protocol";
import { readStorageJson, removeStorage, writeStorage } from "./storage.ts";

const REMEMBERED_TICKETS = 100;

const storageKey = (projectId: ProjectId) => `eevee:ticket-reads:${projectId}`;

type PerTicket = Readonly<Record<string, number>>;

export type TicketReads = {
  readonly since: number;
  readonly finished: PerTicket;
  readonly failedTasks: PerTicket;
};

type Finished = Pick<TicketSummary, "id" | "status" | "acceptance">;
type Failing = Pick<TicketSummary, "id" | "failedTasks">;

const finishedAt = ({ status, acceptance }: Finished) =>
  status === "done" ? acceptance?.at : undefined;

function parsePerTicket(value: unknown): PerTicket {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, seen]) => typeof seen === "number" && Number.isFinite(seen)),
  );
}

export function loadTicketReads(
  projectId: ProjectId,
  storage?: Pick<Storage, "getItem" | "setItem">,
): TicketReads {
  const value = readStorageJson(storageKey(projectId), storage);
  if (value && typeof value === "object" && "since" in value && typeof value.since === "number") {
    const { finished, failedTasks } = value as Partial<Record<keyof TicketReads, unknown>>;
    return {
      since: value.since,
      finished: parsePerTicket(finished),
      failedTasks: parsePerTicket(failedTasks),
    };
  }
  const fresh = { since: Date.now(), finished: {}, failedTasks: {} };
  saveTicketReads(projectId, fresh, storage);
  return fresh;
}

export function saveTicketReads(
  projectId: ProjectId,
  reads: TicketReads,
  storage?: Pick<Storage, "setItem">,
) {
  writeStorage(storageKey(projectId), JSON.stringify(reads), storage);
}

export function clearTicketReads(projectId: ProjectId) {
  removeStorage(storageKey(projectId));
}

export function isUnseenFinish(ticket: Finished, { since, finished }: TicketReads) {
  const at = finishedAt(ticket);
  return at !== undefined && at > Math.max(since, finished[ticket.id] ?? 0);
}

export function unseenFailedTasks({ id, failedTasks }: Failing, reads: TicketReads) {
  return Math.max(0, failedTasks - (reads.failedTasks[id] ?? 0));
}

function readFinish(reads: TicketReads, ticket: Finished): TicketReads {
  const at = finishedAt(ticket);
  if (at === undefined || !isUnseenFinish(ticket, reads)) return reads;
  const finished = Object.entries({ ...reads.finished, [ticket.id]: at });
  finished.sort(([, left], [, right]) => right - left);
  const dropped = finished[REMEMBERED_TICKETS]?.[1] ?? 0;
  return {
    ...reads,
    since: Math.max(reads.since, dropped),
    finished: Object.fromEntries(finished.slice(0, REMEMBERED_TICKETS)),
  };
}

function readFailures(reads: TicketReads, ticket: Failing): TicketReads {
  if (!unseenFailedTasks(ticket, reads)) return reads;
  const { [ticket.id]: _, ...others } = reads.failedTasks;
  const failedTasks = [...Object.entries(others), [ticket.id, ticket.failedTasks] as const];
  return { ...reads, failedTasks: Object.fromEntries(failedTasks.slice(-REMEMBERED_TICKETS)) };
}

export function readTicket(reads: TicketReads, ticket: Finished & Failing): TicketReads {
  return readFailures(readFinish(reads, ticket), ticket);
}
