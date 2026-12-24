import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, type TicketSummary, WorkerId } from "@eevee/protocol";
import { projectA } from "./test-projects.ts";
import {
  isUnseenFinish,
  loadTicketReads,
  readTicket,
  saveTicketReads,
  type TicketReads,
  unseenFailedTasks,
} from "./ticket-reads.ts";

type Row = Pick<TicketSummary, "id" | "status" | "acceptance" | "failedTasks">;

const finished = (serial: number, at: number): Row => ({
  id: TicketId.from(serial),
  status: "done",
  acceptance: { reportWorkers: [WorkerId.from(1)], revision: 1, specVersion: 1, by: "router", at },
  failedTasks: 0,
});
const failing = (serial: number, failedTasks: number): Row => ({
  id: TicketId.from(serial),
  status: "open",
  failedTasks,
});
const reads = (since: number): TicketReads => ({ since, finished: {}, failedTasks: {} });

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

test("a finished ticket stays new until it is opened, and is new again when it finishes again", () => {
  const start = reads(100);
  const ticket = finished(1, 200);
  assert.equal(isUnseenFinish(finished(1, 90), start), false);
  assert.equal(isUnseenFinish({ ...ticket, status: "open" }, start), false);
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

test("opening a ticket reads its failed tasks without changing how many failed", () => {
  const ticket = failing(1, 2);
  assert.equal(unseenFailedTasks(ticket, reads(0)), 2);
  const opened = readTicket(reads(0), ticket);
  assert.equal(ticket.failedTasks, 2);
  assert.equal(unseenFailedTasks(ticket, opened), 0);
  assert.equal(unseenFailedTasks(failing(1, 3), opened), 1);
  assert.equal(unseenFailedTasks(failing(2, 1), opened), 1);
  assert.equal(readTicket(opened, ticket), opened);
});

test("reads survive a reload, and work finished before the first visit is not new", () => {
  const storage = memoryStorage();
  const first = loadTicketReads(projectA, storage);
  assert.equal(isUnseenFinish(finished(1, first.since - 1), first), false);
  const opened = readTicket(readTicket(first, failing(1, 2)), finished(2, first.since + 1));
  saveTicketReads(projectA, opened, storage);
  assert.deepEqual(loadTicketReads(projectA, storage), opened);
});
