import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket } from "@eevee/protocol";
import {
  clearBoardOrder,
  loadBoardOrder,
  moveTicket,
  saveBoardOrder,
  sortDoneTickets,
  sortOpenTickets,
  stepTicket,
  togglePin,
} from "./board-order.ts";

const ticket = (
  id: string,
  updatedAt: number,
  status: Ticket["status"] = "draft",
  createdAt = updatedAt,
): Ticket => ({
  id: `tk-${id}`,
  title: id,
  body: "",
  todos: [],
  status,
  activeTasks: 0,
  failedTasks: 0,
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
    removeItem: (key: string) => void values.delete(key),
  };
  saveBoardOrder("p1", { order: ["tk-a", "tk-a", "tk-b"], pinned: ["tk-c"] }, storage);
  assert.deepEqual(loadBoardOrder("p1", storage), {
    order: ["tk-a", "tk-b"],
    pinned: ["tk-c"],
  });
  assert.deepEqual(loadBoardOrder("missing", storage), { order: [], pinned: [] });
  clearBoardOrder("p1", storage);
  assert.deepEqual(loadBoardOrder("p1", storage), { order: [], pinned: [] });
});

test("keyboard move swaps with the adjacent ticket and stops at the ends", () => {
  const boardOrder = { order: ["tk-a", "tk-b", "tk-c"], pinned: [] };
  const visible = ["tk-a", "tk-b", "tk-c"];
  assert.deepEqual(stepTicket(boardOrder, visible, "tk-b", -1), {
    order: ["tk-b", "tk-a", "tk-c"],
    pinned: [],
  });
  assert.deepEqual(stepTicket(boardOrder, visible, "tk-b", 1), {
    order: ["tk-a", "tk-c", "tk-b"],
    pinned: [],
  });
  assert.equal(stepTicket(boardOrder, visible, "tk-a", -1), boardOrder);
  assert.equal(stepTicket(boardOrder, visible, "tk-c", 1), boardOrder);
  assert.equal(stepTicket(boardOrder, visible, "tk-missing", 1), boardOrder);
});

test("keyboard move stays inside the pinned and unpinned zones", () => {
  const tickets = [ticket("a", 400), ticket("b", 300), ticket("c", 200), ticket("d", 100)];
  const boardOrder = { order: ["tk-c", "tk-d"], pinned: ["tk-b", "tk-a"] };
  const visible = sortOpenTickets(tickets, boardOrder).map(({ id }) => id);
  assert.deepEqual(visible, ["tk-b", "tk-a", "tk-c", "tk-d"]);
  const pinnedMoved = stepTicket(boardOrder, visible, "tk-b", 1);
  assert.deepEqual(pinnedMoved.pinned, ["tk-a", "tk-b"]);
  assert.deepEqual(
    sortOpenTickets(tickets, pinnedMoved).map(({ id }) => id),
    ["tk-a", "tk-b", "tk-c", "tk-d"],
  );
  const unpinnedMoved = stepTicket(boardOrder, visible, "tk-c", 1);
  assert.deepEqual(unpinnedMoved, {
    order: ["tk-b", "tk-a", "tk-d", "tk-c"],
    pinned: ["tk-b", "tk-a"],
  });
  assert.equal(stepTicket(boardOrder, visible, "tk-a", 1), boardOrder);
  assert.equal(stepTicket(boardOrder, visible, "tk-c", -1), boardOrder);
});
