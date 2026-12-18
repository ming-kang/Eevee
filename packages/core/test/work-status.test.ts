import assert from "node:assert/strict";
import test from "node:test";
import { WorkerId } from "@eevee/protocol";
import type { StoredTicket } from "../src/docs.ts";
import { workStatus } from "../src/ticket-workers.ts";

test("a mix of stopped, blocked and failed runs cannot produce a reviewable delivery", () => {
  const ticket = {
    status: "running",
    closedThrough: 1,
    workers: ["review", "blocked", "failed", "stopped"].map((status, i) => ({
      id: WorkerId.from(i + 1),
      dispatchNo: i + 1,
      status,
    })),
  } as unknown as StoredTicket;
  assert.equal(workStatus(ticket), "blocked");
  ticket.workers.splice(1, 1);
  assert.equal(workStatus(ticket), "failed");
});
