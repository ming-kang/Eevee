import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, TicketId, type TicketSummary } from "@eevee/protocol";
import { notifyProjectRemoved } from "../../store/project-removal.ts";
import {
  moveTicket,
  placeTickets,
  readPreferences,
  savePreferences,
  togglePin,
} from "./placement.ts";

const [a, b, c] = [TicketId.from(1), TicketId.from(2), TicketId.from(3)] as const;
const tickets = [a, b, c].map(
  (id, i): TicketSummary => ({
    id,
    title: id,
    createdAt: i,
    contentUpdatedAt: 0,
    updatedAt: 100 - i,
    activeTasks: 0,
    failedTasks: 0,
    revision: 1,
    todoProgress: { total: 0, completed: 0 },
  }),
);
const initial = { pinned: [], order: [] };

test("creation order is stable under activity, with independent pinned and manual zones", () => {
  const byCreation = placeTickets(tickets, initial);
  assert.deepEqual(
    byCreation.map((t) => t.id),
    [c, b, a],
  );
  const placed = togglePin(initial, a);
  const sorted = placeTickets(byCreation, placed);
  assert.deepEqual(
    sorted.map((t) => t.id),
    [a, c, b],
  );
  assert.equal(moveTicket(placed, sorted, a, c), placed);
  const moved = moveTicket(placed, sorted, b, c);
  assert.deepEqual(
    placeTickets(tickets, moved).map((t) => t.id),
    [a, b, c],
  );
  const both = togglePin(moved, b);
  assert.deepEqual(moveTicket(both, placeTickets(tickets, both), a, b).pinned, [a, b]);
  assert.deepEqual(togglePin(both, b), moved);
});

test("pagination and personal order are project-specific and erased on removal", () => {
  const one = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
  const two = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39f");
  savePreferences(one, { pinned: [a], order: [b, c], size: 20 });
  savePreferences(two, { pinned: [c], order: [], size: 50 });
  assert.deepEqual(readPreferences(one), { pinned: [a], order: [b, c], size: 20 });
  notifyProjectRemoved(one);
  assert.deepEqual(readPreferences(one), { pinned: [], order: [], size: 15 });
  assert.deepEqual(readPreferences(two), { pinned: [c], order: [], size: 50 });
  notifyProjectRemoved(two);
});
