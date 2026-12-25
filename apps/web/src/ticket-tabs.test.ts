import assert from "node:assert/strict";
import test from "node:test";
import { nextTicketTab, TICKET_TABS } from "./board.ts";

test("ticket tabs wrap between Overview and Workers only", () => {
  assert.deepEqual(TICKET_TABS, { overview: "Overview", workers: "Workers" });
  assert.equal(nextTicketTab("ArrowRight", "overview"), "workers");
  assert.equal(nextTicketTab("ArrowRight", "workers"), "overview");
  assert.equal(nextTicketTab("ArrowLeft", "overview"), "workers");
  assert.equal(nextTicketTab("ArrowLeft", "workers"), "overview");
  assert.equal(nextTicketTab("Home", "workers"), "overview");
  assert.equal(nextTicketTab("End", "overview"), "workers");
  assert.equal(nextTicketTab("Enter", "overview"), undefined);
});
