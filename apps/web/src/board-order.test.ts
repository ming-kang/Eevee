import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ticket } from "@eevee/protocol";
import { activeBoardWork, canMarkTicketDone, workerProgressSummary } from "./board.ts";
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
  workers: [],
  specVersion: 1,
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

test("active board work counts running/stopping tickets and summarizes active Worker progress", () => {
  const running = {
    ...ticket("run", 3, "running"),
    title: "Run",
    workerProgress: [
      { conversationId: 12, run: 1, title: "Input", progress: "Working" },
      { conversationId: 19, run: 2, title: "Search" },
    ],
  };
  const stopping = {
    ...ticket("stop", 2, "stopping"),
    title: "Stop",
    workerProgress: [{ conversationId: 26, run: 1, title: "Narrow screens" }],
  };
  const review = { ...ticket("rev", 9, "review"), title: "Review" };
  assert.deepEqual(activeBoardWork([stopping, running, review]), {
    count: 2,
    selection: { kind: "ticket", id: running.id },
    title: "Run",
    progress: "Working",
  });
  assert.equal(activeBoardWork([review]), undefined);
  assert.equal(activeBoardWork([]), undefined);
  assert.equal(workerProgressSummary(undefined), undefined);
  assert.equal(workerProgressSummary([]), undefined);
  assert.equal(
    workerProgressSummary([{ conversationId: 12, run: 1, title: "Input", progress: "  " }]),
    "Input",
  );
  assert.equal(
    workerProgressSummary([
      { conversationId: 12, run: 1, title: "Input" },
      { conversationId: 19, run: 2, title: "Search", progress: "Found it" },
    ]),
    "Found it",
  );
});

test("completion is unavailable during Worker execution, stopping, or background services", () => {
  assert.equal(canMarkTicketDone(ticket("review", 1, "review")), true);
  assert.equal(canMarkTicketDone(ticket("blocked", 1, "blocked")), true);
  assert.equal(canMarkTicketDone(ticket("failed", 1, "failed")), true);
  assert.equal(canMarkTicketDone(ticket("running", 1, "running")), false);
  assert.equal(canMarkTicketDone(ticket("stopping", 1, "stopping")), false);
  assert.equal(canMarkTicketDone({ ...ticket("services", 1, "review"), activeTasks: 1 }), false);
  assert.equal(canMarkTicketDone(ticket("done", 1, "done")), false);
  assert.equal(canMarkTicketDone(ticket("stopped", 1, "stopped")), false);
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
  assert.equal(stepTicket(boardOrder, visible, "tk-a", 1), boardOrder);
  assert.equal(stepTicket(boardOrder, visible, "tk-c", -1), boardOrder);
});
