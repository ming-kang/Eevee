import assert from "node:assert/strict";
import test from "node:test";
import { type ProjectState, TicketId, type TicketSummary, TodoId, WorkerId } from "@eevee/protocol";
import { foldProjectHistoryFrame, mergeFetchedTicket } from "../project-events-core.ts";
import { projectA } from "../test-projects.ts";
import {
  readsChanged,
  type TicketSource,
  ticketView,
  trackTickets,
  unresolvedTickets,
} from "./tickets.ts";

const ticket = (n: number, state: "running" | "replied" | "done", revision = 1): TicketSummary => ({
  id: TicketId.from(n),
  title: `工单 ${n}`,
  status: state === "done" ? state : "open",
  ...(state !== "done" && { activity: state }),
  specVersion: 1,
  todos: [{ id: TodoId.from(1), text: "写测试", done: state === "done" }],
  workerProgress:
    state === "running"
      ? [
          {
            workerId: WorkerId.from(n),
            title: "实现",
            status: "running" as const,
            progress: "跑测试",
          },
        ]
      : undefined,
  activeTasks: 0,
  failedTasks: 0,
  createdAt: 1,
  updatedAt: revision,
  revision,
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
  assert.equal(tracked.useTicket("t-1").workers[0]?.progress, "跑测试");
  assert.equal(tracked.useTicket("t-1").activity, "running");
  const other = foldProjectHistoryFrame(first, change(1, [ticket(2, "done", 2)])).current;
  assert.equal(readsChanged(tracked.reads, source(other)), false);
  const own = foldProjectHistoryFrame(other, change(2, [ticket(1, "done", 2)])).current;
  assert.equal(readsChanged(tracked.reads, source(own)), true);
  assert.equal(ticketView(source(own), "t-1").doneCount, 1);
});

test("absent tickets keep the full shape", () => {
  const first = start([]);
  for (const [id, state] of [
    ["t-9", "loading"],
    ["nope", "missing"],
    [`${projectA}/t-1`, "missing"],
  ] as const) {
    const view = ticketView(source(first), id);
    assert.deepEqual([view.state, view.status, view.todos.length], [state, "unknown", 0]);
  }
  const tracked = trackTickets(source(first));
  tracked.useTicket("t-9");
  assert.equal(readsChanged(tracked.reads, source(first)), false);
  const fetched = mergeFetchedTicket(first, ticket(9, "replied"));
  assert.equal(readsChanged(tracked.reads, source(fetched)), true);
});

test("a deleted ticket becomes missing and a reconnect drops fetched tickets", () => {
  const first = start([ticket(1, "done")]);
  const id = TicketId.from(1);
  const deleted = foldProjectHistoryFrame(first, change(1, [], [id])).current;
  assert.equal(ticketView(source(deleted), "t-1").state, "missing");
  const again = foldProjectHistoryFrame(first, {
    type: "snapshot",
    state: snapshot([], 5),
  } as Parameters<typeof foldProjectHistoryFrame>[1]).current;
  assert.equal(ticketView(source(again), "t-1").state, "loading");
});

test("a shortened row counts as loading and is fetched, without hiding what was shown", () => {
  const full = start([ticket(1, "running")]);
  const first = trackTickets(source(full));
  assert.equal(first.useTicket("t-1").state, "ready");
  const short = start([{ ...ticket(1, "running", 2), partial: true, todos: [] }]);
  assert.equal(ticketView(source(short), "t-1").state, "loading");
  assert.deepEqual(unresolvedTickets(first.reads.keys(), source(short)), ["t-1"]);
  assert.equal(readsChanged(first.reads, source(short)), false);
  assert.equal(trackTickets(source(short), first.reads).useTicket("t-1").todos.length, 1);
  const fetched = mergeFetchedTicket(short, ticket(1, "done", 2));
  assert.equal(readsChanged(first.reads, source(fetched)), true);
});
