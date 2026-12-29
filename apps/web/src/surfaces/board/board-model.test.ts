import assert from "node:assert/strict";
import test from "node:test";
import { QuestionId, type RouterQuestion, TicketId, type TicketSummary } from "@eevee/protocol";
import {
  groupPending,
  groupTickets,
  historyWindow,
  pageAfterResize,
  pageRange,
  selectedGroup,
  ticketQuery,
} from "./board-model.ts";

function ticket(id: number, closedAt?: number): TicketSummary {
  return {
    id: TicketId.from(id),
    title: `Ticket ${id}`,
    createdAt: id,
    updatedAt: id,
    contentUpdatedAt: id,
    closedAt,
    activeTasks: 0,
    failedTasks: 0,
    todoProgress: { total: 0, completed: 0 },
    revision: 1,
  };
}

test("paging clamps out-of-range requests and keeps the first visible ticket after resizing", () => {
  assert.deepEqual(pageRange(0, 4, 10), { page: 1, pages: 1, start: 0, end: 0 });
  assert.deepEqual(pageRange(31, 5, 15), { page: 3, pages: 3, start: 30, end: 31 });
  assert.deepEqual(pageRange(31, -1, 15), { page: 1, pages: 3, start: 0, end: 15 });
  assert.equal(pageAfterResize(31, 3, 15, 50), 1);
  assert.equal(pageAfterResize(80, 4, 15, 20), 3);
  assert.equal(pageAfterResize(8, 3, 20, 10), 1);
});

test("live tickets win over overlapping history; activity does not reorder open tickets", () => {
  const open = ticket(1);
  const second = ticket(2);
  const closed = ticket(3, 54);
  const other = ticket(4, 42);
  const rows = groupTickets([open, closed, second], [ticket(1, 80), ticket(3, 2), other, other]);
  assert.deepEqual(rows, { open: [open, second], closed: [closed, other] });
  open.updatedAt = 1_000;
  second.runningWorkerCount = 7;
  assert.deepEqual(
    groupTickets([open, closed, second]).open.map(({ id }) => id),
    [open.id, second.id],
  );
});

test("board searches accept displayed numbers, follow the top hit, and respect an explicit group", () => {
  assert.equal(ticketQuery(" #42 "), "t-42");
  assert.equal(ticketQuery("#heading"), "#heading");
  assert.equal(selectedGroup(undefined), "open");
  assert.equal(selectedGroup(undefined, ticket(42, 1)), "closed");
  assert.equal(selectedGroup("open", ticket(42, 1)), "open");
  assert.equal(selectedGroup("closed", ticket(42)), "closed");
});

test("search keeps an exact ID hit ahead of newer, lower-ranked matches", () => {
  const results = [ticket(1, 1), ...Array.from({ length: 16 }, (_, i) => ticket(i + 10, i + 2))];
  assert.equal(groupTickets(results, [], "rank").closed[0]?.id, TicketId.from(1));
});

test("a deletion outside the live window invalidates cached closed pages even if visible IDs are unchanged", () => {
  const rows = [ticket(65, 100), ticket(66, 101)];
  const initial = historyWindow(rows, 65, 0);
  assert.notEqual(initial, historyWindow(rows, 64, 0));
  assert.notEqual(initial, historyWindow(rows, 65, 1));
  assert.notEqual(initial, historyWindow([ticket(32, 22), ticket(66, 101)], 65, 0));
  assert.equal(
    initial,
    historyWindow(
      rows.map((row) => ({ ...row, updatedAt: 500 })),
      65,
      0,
    ),
  );
});

test("pending questions are oldest first, grouped by ticket, excluding resolved items", () => {
  const item = (id: number, status: RouterQuestion["status"], owner?: number): RouterQuestion => ({
    id: QuestionId.from(id),
    ticketId: owner ? TicketId.from(owner) : undefined,
    items: [{ question: "?" }],
    status,
    createdAt: id,
    updatedAt: 20 - id,
  });
  const result = groupPending([
    item(4, "pending", 2),
    item(2, "withdrawn", 2),
    item(6, "answered", 2),
    item(1, "pending", 2),
    item(3, "pending"),
  ]);
  assert.deepEqual(
    result.pending.map((q) => q.id),
    ["q-1", "q-3", "q-4"],
  );
  assert.deepEqual(
    result.byTicket.get(TicketId.from(2))?.map((q) => q.id),
    ["q-1", "q-4"],
  );
  assert.equal(result.byTicket.size, 1);
});
