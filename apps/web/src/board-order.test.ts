import assert from "node:assert/strict";
import { test } from "node:test";
import { type Ticket, TicketId, WorkerId } from "@eevee/protocol";
import { activeBoardWork, workerProgressSummary } from "./board.ts";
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
import { projectA, projectB } from "./test-projects.ts";

const ticket = (
  id: number,
  updatedAt: number,
  status: Ticket["status"] = "draft",
  createdAt = updatedAt,
): Ticket => ({
  id: TicketId.from(id),
  title: `Ticket ${id}`,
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
  const tickets = [ticket(1, 300), ticket(2, 200), ticket(3, 100)];
  const custom = { order: [TicketId.from(3), TicketId.from(1), TicketId.from(2)], pinned: [] };
  assert.deepEqual(
    sortOpenTickets(tickets, custom).map(({ id }) => id),
    [TicketId.from(3), TicketId.from(1), TicketId.from(2)],
  );
  const busier = [ticket(1, 900), ticket(2, 800), ticket(3, 100)];
  assert.deepEqual(
    sortOpenTickets(busier, custom).map(({ id }) => id),
    [TicketId.from(3), TicketId.from(1), TicketId.from(2)],
  );
});

test("pinned tickets lead, unordered tickets fall back to recency", () => {
  const tickets = [ticket(1, 300), ticket(2, 200), ticket(3, 100), ticket(4, 400)];
  assert.deepEqual(
    sortOpenTickets(tickets, { order: [TicketId.from(2)], pinned: [TicketId.from(3)] }).map(
      ({ id }) => id,
    ),
    [TicketId.from(3), TicketId.from(2), TicketId.from(4), TicketId.from(1)],
  );
});

test("done tickets stay out of the open order and sort by recency", () => {
  const tickets = [ticket(1, 100), ticket(2, 300, "done"), ticket(3, 200, "done")];
  assert.deepEqual(
    sortOpenTickets(tickets, { order: [TicketId.from(2), TicketId.from(3)], pinned: [] }).map(
      ({ id }) => id,
    ),
    [TicketId.from(1)],
  );
  assert.deepEqual(
    sortDoneTickets(tickets).map(({ id }) => id),
    [TicketId.from(2), TicketId.from(3)],
  );
});

test("move and pin helpers keep a stable sequence", () => {
  assert.deepEqual(
    moveTicket([TicketId.from(1), TicketId.from(2), TicketId.from(3)], TicketId.from(1), 2),
    [TicketId.from(2), TicketId.from(3), TicketId.from(1)],
  );
  assert.deepEqual(
    moveTicket([TicketId.from(1), TicketId.from(2), TicketId.from(3)], TicketId.from(3), -5),
    [TicketId.from(3), TicketId.from(1), TicketId.from(2)],
  );
  assert.deepEqual(togglePin([TicketId.from(2)], TicketId.from(1)), [
    TicketId.from(1),
    TicketId.from(2),
  ]);
  assert.deepEqual(togglePin([TicketId.from(1), TicketId.from(2)], TicketId.from(1)), [
    TicketId.from(2),
  ]);
});

test("order persists per project and prunes removed tickets", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  saveBoardOrder(
    projectA,
    { order: [TicketId.from(1), TicketId.from(1), TicketId.from(2)], pinned: [TicketId.from(3)] },
    storage,
  );
  assert.deepEqual(loadBoardOrder(projectA, storage), {
    order: [TicketId.from(1), TicketId.from(2)],
    pinned: [TicketId.from(3)],
  });
  assert.deepEqual(loadBoardOrder(projectB, storage), { order: [], pinned: [] });
  clearBoardOrder(projectA, storage);
  assert.deepEqual(loadBoardOrder(projectA, storage), { order: [], pinned: [] });
});

test("active board work counts running/stopping tickets and summarizes active Worker progress", () => {
  const running = {
    ...ticket(5, 3, "running"),
    title: "Run",
    workerProgress: [
      { workerId: WorkerId.from(12), dispatchNo: 1, title: "Input", progress: "Working" },
      { workerId: WorkerId.from(19), dispatchNo: 2, title: "Search" },
    ],
  };
  const stopping = {
    ...ticket(6, 2, "stopping"),
    title: "Stop",
    workerProgress: [{ workerId: WorkerId.from(26), dispatchNo: 1, title: "Narrow screens" }],
  };
  const review = { ...ticket(7, 9, "review"), title: "Review" };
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
    workerProgressSummary([
      { workerId: WorkerId.from(12), dispatchNo: 1, title: "Input", progress: "  " },
    ]),
    "Input",
  );
  assert.equal(
    workerProgressSummary([
      { workerId: WorkerId.from(12), dispatchNo: 1, title: "Input" },
      { workerId: WorkerId.from(19), dispatchNo: 2, title: "Search", progress: "Found it" },
    ]),
    "Found it",
  );
});

test("keyboard move stays inside the pinned and unpinned zones", () => {
  const tickets = [ticket(1, 400), ticket(2, 300), ticket(3, 200), ticket(4, 100)];
  const boardOrder = {
    order: [TicketId.from(3), TicketId.from(4)],
    pinned: [TicketId.from(2), TicketId.from(1)],
  };
  const visible = sortOpenTickets(tickets, boardOrder).map(({ id }) => id);
  assert.deepEqual(visible, [
    TicketId.from(2),
    TicketId.from(1),
    TicketId.from(3),
    TicketId.from(4),
  ]);
  const pinnedMoved = stepTicket(boardOrder, visible, TicketId.from(2), 1);
  assert.deepEqual(pinnedMoved.pinned, [TicketId.from(1), TicketId.from(2)]);
  assert.deepEqual(
    sortOpenTickets(tickets, pinnedMoved).map(({ id }) => id),
    [TicketId.from(1), TicketId.from(2), TicketId.from(3), TicketId.from(4)],
  );
  assert.equal(stepTicket(boardOrder, visible, TicketId.from(1), 1), boardOrder);
  assert.equal(stepTicket(boardOrder, visible, TicketId.from(3), -1), boardOrder);
});
