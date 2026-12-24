import assert from "node:assert/strict";
import test from "node:test";
import { type ProjectState, TicketId, type TicketSummary, WorkerId } from "@eevee/protocol";
import { foldProjectHistoryFrame, mergeFetchedTicket } from "../project-events-core.ts";
import { projectA } from "../test-projects.ts";
import {
  readsChanged,
  type TicketSource,
  ticketView,
  trackTickets,
  unresolvedTickets,
} from "./tickets.ts";

const ticket = (n: number, state: "running" | "idle" | "closed", revision = 1): TicketSummary => ({
  id: TicketId.from(n),
  title: `工单 ${n}`,
  ...(state === "closed" ? { closedAt: revision } : { activity: state }),
  preview: "工单摘要",
  todoProgress: { total: 2, completed: state === "closed" ? 2 : 1 },
  lastWorker: { workerId: WorkerId.from(n), title: "实现", text: "最新回复" },
  activeTasks: 0,
  failedTasks: 0,
  createdAt: 1,
  updatedAt: revision,
});
const snapshot = (tickets: TicketSummary[], seq = 1) =>
  ({ projectId: projectA, seq, tickets, questions: [] }) as unknown as ProjectState;
const start = (tickets: TicketSummary[]) => ({
  state: snapshot(tickets),
  deletedTicketIds: new Set<TicketId>(),
});
const source = (current: {
  state?: ProjectState;
  deletedTicketIds: ReadonlySet<TicketId>;
}): TicketSource => ({
  tickets: new Map((current.state?.tickets ?? []).map((item) => [item.id, item])),
  gone: (id) => current.deletedTicketIds.has(id),
});
const change = (previousSeq: number, tickets: TicketSummary[], removedTicketIds: TicketId[] = []) =>
  ({
    type: "change",
    change: {
      previousSeq,
      seq: previousSeq + 1,
      tickets,
      removedTicketIds,
      questions: [],
      timelines: [],
      routerTasks: false,
    },
  }) as Parameters<typeof foldProjectHistoryFrame>[1];

test("only a change to a ticket the block read asks for a new evaluation", () => {
  const first = start([ticket(1, "running"), ticket(2, "running")]);
  const tracked = trackTickets(source(first));
  assert.deepEqual(tracked.useTicket("t-1").todoProgress, { total: 2, completed: 1 });
  assert.equal(tracked.useTicket("t-1").activity, "running");
  assert.equal(tracked.useTicket("t-1").lastReply, "最新回复");
  const other = foldProjectHistoryFrame(first, change(1, [ticket(2, "closed", 2)])).current;
  assert.equal(readsChanged(tracked.reads, source(other)), false);
  const own = foldProjectHistoryFrame(other, change(2, [ticket(1, "closed", 2)])).current;
  assert.equal(readsChanged(tracked.reads, source(own)), true);
  assert.equal(ticketView(source(own), "t-1").status, "closed");
  assert.equal(ticketView(source(own), "t-1").activity, "");
});

test("absent tickets keep the full shape", () => {
  const first = start([]);
  for (const [id, state] of [
    ["t-9", "loading"],
    ["nope", "missing"],
    [`${projectA}/t-1`, "missing"],
  ] as const) {
    const view = ticketView(source(first), id);
    assert.deepEqual([view.state, view.status, view.todoProgress.total], [state, "unknown", 0]);
  }
  const tracked = trackTickets(source(first));
  tracked.useTicket("t-9");
  assert.equal(readsChanged(tracked.reads, source(first)), false);
  const fetched = mergeFetchedTicket(first, ticket(9, "idle"));
  assert.equal(readsChanged(tracked.reads, source(fetched)), true);
});

test("a deleted ticket becomes missing and a reconnect drops fetched tickets", () => {
  const first = start([ticket(1, "closed")]);
  const id = TicketId.from(1);
  const deleted = foldProjectHistoryFrame(first, change(1, [], [id])).current;
  assert.equal(ticketView(source(deleted), "t-1").state, "missing");
  const again = foldProjectHistoryFrame(first, {
    type: "snapshot",
    state: snapshot([], 5),
  } as Parameters<typeof foldProjectHistoryFrame>[1]).current;
  assert.equal(ticketView(source(again), "t-1").state, "loading");
});

test("an older Ticket that left the snapshot is fetched again without hiding what was shown", () => {
  const first = trackTickets(source(start([ticket(1, "running")])));
  assert.equal(first.useTicket("t-1").state, "ready");
  const reconnected = start([]);
  assert.equal(ticketView(source(reconnected), "t-1").state, "loading");
  assert.deepEqual(unresolvedTickets(first.reads.keys(), source(reconnected)), ["t-1"]);
  assert.equal(readsChanged(first.reads, source(reconnected)), false);
  assert.equal(
    trackTickets(source(reconnected), first.reads).useTicket("t-1").todoProgress.total,
    2,
  );
  const fetched = mergeFetchedTicket(reconnected, ticket(1, "closed", 2));
  assert.equal(readsChanged(first.reads, source(fetched)), true);
});
