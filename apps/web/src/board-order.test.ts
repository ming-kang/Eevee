import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, type TicketSummary, WorkerId } from "@eevee/protocol";
import { activeBoardWork, ticketState } from "./board.ts";
import {
  type BoardOrder,
  clearBoardOrder,
  loadBoardOrder,
  moveTicket,
  saveBoardOrder,
  sortByPlacement,
  sortByRecency,
  togglePin,
} from "./board-order.ts";
import { projectA, projectB } from "./test-projects.ts";

const ticket = (
  id: number,
  updatedAt: number,
  closed = false,
  createdAt = updatedAt,
): TicketSummary => ({
  id: TicketId.from(id),
  title: `Ticket ${id}`,
  revision: 1,
  contentUpdatedAt: updatedAt,
  todoProgress: { total: 0, completed: 0 },
  ...(closed ? { closedAt: updatedAt } : {}),
  activeTasks: 0,
  failedTasks: 0,
  createdAt,
  updatedAt,
});

const ids = (...serials: number[]) => serials.map((serial) => TicketId.from(serial));
const placedIds = (tickets: readonly TicketSummary[], order: BoardOrder) =>
  sortByPlacement(tickets, order).map(({ id }) => id);

test("activity never reorders tickets the user placed", () => {
  const custom = { order: ids(3, 1, 2), pinned: [] };
  assert.deepEqual(
    placedIds([ticket(1, 300), ticket(2, 200), ticket(3, 100)], custom),
    ids(3, 1, 2),
  );
  assert.deepEqual(
    placedIds([ticket(1, 900), ticket(2, 800), ticket(3, 100)], custom),
    ids(3, 1, 2),
  );
});

test("tickets created after a manual reorder lead their group instead of sinking", () => {
  const tickets = [ticket(1, 100), ticket(2, 200), ticket(3, 300), ticket(4, 400)];
  assert.deepEqual(placedIds(tickets, { order: ids(2, 1), pinned: [] }), ids(4, 3, 2, 1));
});

test("pinned tickets lead, then new ones by recency, then the placed ones", () => {
  const tickets = [ticket(1, 300), ticket(2, 200), ticket(3, 100), ticket(4, 400), ticket(5, 50)];
  assert.deepEqual(placedIds(tickets, { order: ids(2), pinned: ids(5, 3) }), ids(5, 3, 4, 1, 2));
});

test("recency sorting puts the latest work first", () => {
  assert.deepEqual(
    sortByRecency([ticket(3, 200, true), ticket(2, 300, true)]).map(({ id }) => id),
    ids(2, 3),
  );
});

test("moving a ticket only reorders its zone and keeps every other placement", () => {
  const saved = { order: ids(1, 9, 2, 8, 3), pinned: ids(7) };
  assert.deepEqual(moveTicket(saved, ids(1, 2, 3), TicketId.from(3), 0), {
    order: ids(3, 9, 1, 8, 2),
    pinned: ids(7),
  });
  assert.deepEqual(moveTicket(saved, ids(5, 1, 2, 3), TicketId.from(5), 1), {
    order: ids(1, 5, 9, 2, 8, 3),
    pinned: ids(7),
  });
  assert.deepEqual(moveTicket({ order: [], pinned: [] }, ids(1, 2), TicketId.from(1), 1), {
    order: ids(2, 1),
    pinned: [],
  });
});

test("moving a pinned ticket changes the pinned sequence, so the drop takes effect", () => {
  const saved = { order: ids(3, 4), pinned: ids(2, 9, 1) };
  const moved = moveTicket(saved, ids(2, 1), TicketId.from(2), 1);
  assert.deepEqual(moved, { order: ids(3, 4), pinned: ids(1, 9, 2) });
  assert.deepEqual(placedIds([ticket(1, 1), ticket(2, 2)], moved), ids(1, 2));
});

test("moves outside the zone leave the saved order untouched", () => {
  const saved = { order: ids(1, 2, 3), pinned: [] };
  assert.equal(moveTicket(saved, ids(1, 2), TicketId.from(3), 0), saved);
  assert.equal(moveTicket(saved, ids(1, 2), TicketId.from(1), -1), saved);
  assert.equal(moveTicket(saved, ids(1, 2), TicketId.from(2), 2), saved);
  assert.equal(moveTicket(saved, ids(1, 2), TicketId.from(2), 1), saved);
});

test("the newest pin goes first and unpinning keeps the rest", () => {
  assert.deepEqual(togglePin(ids(2), TicketId.from(1)), ids(1, 2));
  assert.deepEqual(togglePin(ids(1, 2), TicketId.from(1)), ids(2));
});

test("a saved order puts pins first, then new tickets, then the saved sequence", () => {
  const storage = { getItem: () => '{"order":["t-3","t-1","t-2"],"pinned":["t-2"]}' };
  const order = loadBoardOrder(projectA, storage);
  const tickets = [ticket(1, 100), ticket(2, 200), ticket(3, 300), ticket(4, 50)];
  assert.deepEqual(placedIds(tickets, order), ids(2, 4, 3, 1));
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

test("ticket states follow closedAt and running activity with questions first", () => {
  const running = { ...ticket(1, 1), activity: "running" as const };
  const idle = { ...ticket(2, 1), activity: "idle" as const };
  assert.equal(ticketState(running), "running");
  assert.equal(ticketState(running, true), "question");
  assert.equal(ticketState(idle), "open");
  assert.equal(ticketState(ticket(3, 1)), "open");
  assert.equal(ticketState(ticket(4, 1, true)), "closed");
  assert.equal(ticketState({ ...ticket(4, 1, true), activity: "running" }), "closed");
});

test("active board work counts running open tickets and leads with the most recently updated", () => {
  const running = {
    ...ticket(5, 3),
    activity: "running" as const,
    title: "Run",
    preview: "Building",
    lastWorker: { workerId: WorkerId.from(12), title: "Input", text: "Working" },
  };
  const olderRunning = { ...ticket(6, 2), activity: "running" as const, title: "Older run" };
  const idle = { ...ticket(7, 9), activity: "idle" as const, title: "Idle reply" };
  const closed = ticket(8, 9, true);
  assert.deepEqual(
    activeBoardWork([olderRunning, idle, running, closed, ticket(10, 9)], new Set()),
    {
      count: 2,
      selection: { id: running.id },
      title: "Run",
      progress: "Building",
    },
  );
  assert.deepEqual(activeBoardWork([olderRunning], new Set())?.selection, { id: olderRunning.id });
  assert.equal(activeBoardWork([running], new Set([running.id])), undefined);
  assert.equal(activeBoardWork([idle, closed], new Set()), undefined);
  assert.equal(activeBoardWork([], new Set()), undefined);
});
