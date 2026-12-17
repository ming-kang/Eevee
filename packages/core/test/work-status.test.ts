import assert from "node:assert/strict";
import test from "node:test";
import type { StoredTicket } from "../src/docs.ts";
import { syncTicketActivity } from "../src/ticket-workers.ts";

test("a mix of stopped, blocked and failed runs cannot produce a reviewable delivery", () => {
  const ticket = {
    status: "running",
    closedThrough: 1,
    workers: ["review", "blocked", "failed", "stopped"].map((status, i) => ({ n: i + 1, status })),
  } as StoredTicket;
  syncTicketActivity(ticket);
  assert.equal(ticket.status, "blocked");
  ticket.workers.splice(1, 1);
  syncTicketActivity(ticket);
  assert.equal(ticket.status, "failed");
});
