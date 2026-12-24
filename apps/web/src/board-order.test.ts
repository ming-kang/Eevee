import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketId, type TicketSummary, WorkerId, type WorkerStatus } from "@eevee/protocol";
import { activeBoardWork, ticketState, workerProgressSummary } from "./board.ts";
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
  status: TicketSummary["status"] = "open",
  createdAt = updatedAt,
): TicketSummary => ({
  id: TicketId.from(id),
  title: `Ticket ${id}`,
  todos: [],
  status,
  specVersion: 1,
  activeTasks: 0,
  failedTasks: 0,
  createdAt,
  updatedAt,
  revision: 1,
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
    sortByRecency([ticket(3, 200, "done"), ticket(2, 300, "done")]).map(({ id }) => id),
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

test("a running ticket shows a queue or wait only while none of its Workers is executing", () => {
  const worker = (serial: number, status: WorkerStatus) => ({
    workerId: WorkerId.from(serial),
    title: "Work",
    status,
  });
  const running = { ...ticket(1, 1), activity: "running" as const };
  const stateOf = (...workerProgress: ReturnType<typeof worker>[]) =>
    ticketState({ ...running, workerProgress });
  assert.equal(stateOf(worker(1, "queued")), "queued");
  assert.equal(stateOf(worker(1, "queued"), worker(2, "waiting")), "waiting");
  assert.equal(stateOf(worker(1, "queued"), worker(2, "running")), "running");
  assert.equal(stateOf(), "running");
  assert.equal(ticketState(running), "running");
  assert.equal(ticketState(running, true), "question");
});

test("a stopped ticket shows its Workers stopping until they end", () => {
  const stopped = ticket(1, 1, "stopped");
  assert.equal(ticketState({ ...stopped, activity: "stopping" }), "stopping");
  assert.equal(ticketState(stopped), "stopped");
  assert.equal(ticketState(ticket(1, 1)), "open");
});

test("active board work counts what the Board lists in progress and leads with what is running", () => {
  const running = {
    ...ticket(5, 3),
    activity: "running" as const,
    title: "Run",
    workerProgress: [
      {
        workerId: WorkerId.from(12),
        title: "Input",
        status: "running" as const,
        progress: "Working",
      },
      { workerId: WorkerId.from(19), title: "Search", status: "running" as const },
    ],
  };
  const stopping = {
    ...ticket(6, 2),
    activity: "stopping" as const,
    title: "Stop",
    workerProgress: [
      { workerId: WorkerId.from(26), title: "Narrow screens", status: "stopping" as const },
    ],
  };
  const review = { ...ticket(7, 9), activity: "replied" as const, title: "Review" };
  const blocked = { ...ticket(8, 9, "blocked"), activity: "replied" as const };
  const stopped = { ...ticket(9, 9, "stopped"), activity: "stopping" as const };
  assert.deepEqual(
    activeBoardWork([stopping, running, review, blocked, stopped, ticket(10, 9)], new Set()),
    {
      count: 3,
      selection: { id: running.id },
      title: "Run",
      progress: "Working",
    },
  );
  assert.equal(activeBoardWork([review], new Set())?.title, "Review");
  assert.equal(activeBoardWork([review], new Set([review.id])), undefined);
  assert.equal(activeBoardWork([], new Set()), undefined);
  assert.equal(workerProgressSummary(undefined), undefined);
  assert.equal(workerProgressSummary([]), undefined);
  assert.equal(
    workerProgressSummary([
      { workerId: WorkerId.from(12), title: "Input", status: "running" as const, progress: "  " },
    ]),
    "Input",
  );
  assert.equal(
    workerProgressSummary([
      { workerId: WorkerId.from(12), title: "Input", status: "running" as const },
      {
        workerId: WorkerId.from(19),
        title: "Search",
        status: "running" as const,
        progress: "Found it",
      },
    ]),
    "Found it",
  );
});
