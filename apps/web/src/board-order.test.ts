import assert from "node:assert/strict";
import { test } from "node:test";
import { type Ticket, TicketId, WorkerId } from "@eevee/protocol";
import { activeBoardWork, idlePhase, workerProgressSummary } from "./board.ts";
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

const ids = (...serials: number[]) => serials.map((serial) => TicketId.from(serial));
const placedIds = (tickets: readonly Ticket[], order: BoardOrder) =>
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

test("a running ticket is idle only while none of its Workers is executing", () => {
  const worker = (serial: number, phase?: "queued" | "waiting") => ({
    workerId: WorkerId.from(serial),
    dispatchNo: serial,
    title: "Work",
    ...(phase && { phase }),
  });
  const phaseOf = (...workerProgress: ReturnType<typeof worker>[]) =>
    idlePhase({ ...ticket(1, 1, "running"), workerProgress });
  assert.equal(phaseOf(worker(1, "queued")), "queued");
  assert.equal(phaseOf(worker(1, "queued"), worker(2, "waiting")), "waiting");
  assert.equal(phaseOf(worker(1, "queued"), worker(2)), undefined);
  assert.equal(phaseOf(), undefined);
  assert.equal(idlePhase(ticket(1, 1, "running")), undefined);
});

test("active board work counts what the Board lists in progress and leads with what is running", () => {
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
  assert.deepEqual(activeBoardWork([stopping, running, review], new Set()), {
    count: 3,
    selection: { id: running.id },
    title: "Run",
    progress: "Working",
  });
  assert.equal(activeBoardWork([review], new Set())?.title, "Review");
  assert.equal(activeBoardWork([review], new Set([review.id])), undefined);
  assert.equal(activeBoardWork([], new Set()), undefined);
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
