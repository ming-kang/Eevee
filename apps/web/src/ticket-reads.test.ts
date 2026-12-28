import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, type TicketSummary } from "@eevee/protocol";
import { projectA } from "./test-projects.ts";
import {
  isUnseenFinish,
  loadTicketReads,
  readTicket,
  saveTicketReads,
  type TicketReads,
} from "./ticket-reads.ts";

type Row = Pick<TicketSummary, "id" | "closedAt">;

const finished = (serial: number, at: number): Row => ({
  id: TicketId.from(serial),
  closedAt: at,
});
const reads = (since: number): TicketReads => ({ since, finished: {} });

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

test("a finished ticket stays unread until explicitly marked read, and is new again when it finishes again", () => {
  const start = reads(100);
  const ticket = finished(1, 200);
  assert.equal(isUnseenFinish(finished(1, 90), start), false);
  assert.equal(isUnseenFinish({ id: ticket.id }, start), false);
  assert.equal(isUnseenFinish(ticket, start), true);
  const opened = readTicket(start, ticket);
  assert.equal(isUnseenFinish(ticket, opened), false);
  assert.equal(isUnseenFinish(finished(2, 200), opened), true);
  assert.equal(isUnseenFinish(finished(1, 300), opened), true);
  assert.equal(readTicket(opened, ticket), opened);
});

test("only the newest opened tickets are remembered one by one", () => {
  let opened = reads(0);
  for (let serial = 1; serial <= 130; serial++)
    opened = readTicket(opened, finished(serial, serial * 10));
  assert.equal(Object.keys(opened.finished).length, 100);
  for (let serial = 1; serial <= 130; serial++)
    assert.equal(isUnseenFinish(finished(serial, serial * 10), opened), false);
  assert.equal(isUnseenFinish(finished(131, 1310), opened), true);
});

test("task failure counts never create or clear unread state", () => {
  const ticket = { ...finished(1, 200), failedTasks: 2 };
  const start = reads(100);
  const opened = readTicket(start, ticket);
  assert.deepEqual(opened, {
    since: 100,
    finished: { [ticket.id]: 200 },
  });
  assert.equal(isUnseenFinish(ticket, opened), false);
  const moreFailed = { ...ticket, failedTasks: 5 };
  assert.equal(readTicket(opened, moreFailed), opened);
});

test("reads survive a reload, and work finished before the first visit is not new", () => {
  const storage = memoryStorage();
  const first = loadTicketReads(projectA, storage);
  assert.equal(isUnseenFinish(finished(1, first.since - 1), first), false);
  const opened = readTicket(first, finished(2, first.since + 1));
  saveTicketReads(projectA, opened, storage);
  assert.deepEqual(loadTicketReads(projectA, storage), opened);
});

test("persisted failed-task bookkeeping is dropped on load", () => {
  const storage = memoryStorage();
  storage.setItem(
    `eevee:ticket-reads:${projectA}`,
    JSON.stringify({ since: 100, finished: {}, failedTasks: { [TicketId.from(1)]: 2 } }),
  );
  assert.deepEqual(loadTicketReads(projectA, storage), { since: 100, finished: {} });
});
