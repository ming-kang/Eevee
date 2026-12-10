import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket } from "@eevee/protocol";
import {
  loadBoardOrder,
  moveTicket,
  pruneBoardOrder,
  saveBoardOrder,
  sortDoneTickets,
  sortOpenTickets,
  togglePin,
} from "./board-order.ts";

const ticket = (
  id: string,
  updatedAt: number,
  status: Ticket["status"] = "open",
  createdAt = updatedAt,
): Ticket => ({
  id: `tk-${id}`,
  title: id,
  body: "",
  status,
  assignmentGeneration: 0,
  createdAt,
  updatedAt,
  revision: 1,
});

test("activity never reorders tickets the user placed", () => {
  const tickets = [ticket("a", 300), ticket("b", 200), ticket("c", 100)];
  const custom = { order: ["tk-c", "tk-a", "tk-b"], pinned: [] };
  assert.deepEqual(
    sortOpenTickets(tickets, custom).map(({ id }) => id),
    ["tk-c", "tk-a", "tk-b"],
  );
  const busier = [ticket("a", 900), ticket("b", 800), ticket("c", 100)];
  assert.deepEqual(
    sortOpenTickets(busier, custom).map(({ id }) => id),
    ["tk-c", "tk-a", "tk-b"],
  );
});

test("pinned tickets lead, unordered tickets fall back to recency", () => {
  const tickets = [ticket("a", 300), ticket("b", 200), ticket("c", 100), ticket("d", 400)];
  assert.deepEqual(
    sortOpenTickets(tickets, { order: ["tk-b"], pinned: ["tk-c"] }).map(({ id }) => id),
    ["tk-c", "tk-b", "tk-d", "tk-a"],
  );
  assert.deepEqual(
    sortOpenTickets(tickets, { order: [], pinned: [] }).map(({ id }) => id),
    ["tk-d", "tk-a", "tk-b", "tk-c"],
  );
});

test("done tickets stay out of the open order and sort by recency", () => {
  const tickets = [ticket("a", 100), ticket("b", 300, "done"), ticket("c", 200, "done")];
  assert.deepEqual(
    sortOpenTickets(tickets, { order: ["tk-b", "tk-c"], pinned: [] }).map(({ id }) => id),
    ["tk-a"],
  );
  assert.deepEqual(
    sortDoneTickets(tickets).map(({ id }) => id),
    ["tk-b", "tk-c"],
  );
});

test("move and pin helpers keep a stable sequence", () => {
  assert.deepEqual(moveTicket(["a", "b", "c"], "a", 2), ["b", "c", "a"]);
  assert.deepEqual(moveTicket(["a", "b", "c"], "c", -5), ["c", "a", "b"]);
  assert.deepEqual(moveTicket(["a", "b"], "x", 1), ["a", "x", "b"]);
  assert.deepEqual(togglePin(["b"], "a"), ["a", "b"]);
  assert.deepEqual(togglePin(["a", "b"], "a"), ["b"]);
});

test("order persists per project and prunes removed tickets", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  saveBoardOrder("p1", { order: ["tk-a", "tk-a", "tk-b"], pinned: ["tk-c"] }, storage);
  assert.deepEqual(loadBoardOrder("p1", storage), {
    order: ["tk-a", "tk-b"],
    pinned: ["tk-c"],
  });
  assert.deepEqual(loadBoardOrder("missing", storage), { order: [], pinned: [] });
  assert.deepEqual(
    pruneBoardOrder({ order: ["tk-a", "tk-gone"], pinned: ["tk-gone"] }, new Set(["tk-a"])),
    { order: ["tk-a"], pinned: [] },
  );
});
