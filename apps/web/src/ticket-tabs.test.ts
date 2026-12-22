import assert from "node:assert/strict";
import { test } from "node:test";
import { nextTicketTab } from "./board.ts";

test("arrow keys cycle through the ticket tabs and Home and End jump to the edges", () => {
  assert.equal(nextTicketTab("ArrowRight", "overview"), "workers");
  assert.equal(nextTicketTab("ArrowRight", "timeline"), "overview");
  assert.equal(nextTicketTab("ArrowLeft", "overview"), "timeline");
  assert.equal(nextTicketTab("ArrowLeft", "timeline"), "workers");
  assert.equal(nextTicketTab("Home", "timeline"), "overview");
  assert.equal(nextTicketTab("End", "overview"), "timeline");
  assert.equal(nextTicketTab("Enter", "overview"), undefined);
});
