import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, type TicketSummary, WorkerId } from "@eevee/protocol";
import { projectA } from "./test-projects.ts";
import {
  type FinishedReads,
  isUnseenFinish,
  loadFinishedReads,
  openFinished,
} from "./ticket-reads.ts";

const finished = (
  serial: number,
  at: number,
): Pick<TicketSummary, "id" | "status" | "acceptance"> => ({
  id: TicketId.from(serial),
  status: "done",
  acceptance: { reportWorkers: [WorkerId.from(1)], revision: 1, specVersion: 1, by: "router", at },
});

test("a finished ticket stays new until it is opened, and is new again when it finishes again", () => {
  const start: FinishedReads = { since: 100, opened: {} };
  const ticket = finished(1, 200);
  assert.equal(isUnseenFinish(finished(1, 90), start), false);
  assert.equal(isUnseenFinish({ ...ticket, status: "running" }, start), false);
  assert.equal(isUnseenFinish(ticket, start), true);
  const opened = openFinished(start, ticket);
  assert.equal(isUnseenFinish(ticket, opened), false);
  assert.equal(isUnseenFinish(finished(2, 200), opened), true);
  assert.equal(isUnseenFinish(finished(1, 300), opened), true);
  assert.equal(openFinished(opened, ticket), opened);
});

test("only the newest opened tickets are remembered one by one", () => {
  let reads: FinishedReads = { since: 0, opened: {} };
  for (let serial = 1; serial <= 130; serial++)
    reads = openFinished(reads, finished(serial, serial * 10));
  assert.equal(Object.keys(reads.opened).length, 100);
  for (let serial = 1; serial <= 130; serial++)
    assert.equal(isUnseenFinish(finished(serial, serial * 10), reads), false);
  assert.equal(isUnseenFinish(finished(131, 1310), reads), true);
});

test("work finished before the first visit is not new", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  const first = loadFinishedReads(projectA, storage);
  assert.equal(isUnseenFinish(finished(1, first.since - 1), first), false);
  assert.deepEqual(loadFinishedReads(projectA, storage), first);
});
