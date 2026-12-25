import assert from "node:assert/strict";
import test from "node:test";
import { type ProjectState, TicketId, type TicketSummary, WorkerId } from "@eevee/protocol";
import {
  applyFetchedTicket,
  applyMissingTicket,
  applyProjectSnapshot,
  createProjectFeedModel,
  type ProjectFeedModel,
  selectProjectState,
} from "../project-events-core.ts";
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

const snapshot = (tickets: TicketSummary[]): ProjectState => ({
  projectId: projectA,
  seq: 1,
  router: { activity: "idle" },
  counts: {
    runningTickets: tickets.filter((item) => item.activity === "running").length,
    totalTickets: tickets.length,
    openTickets: tickets.filter((item) => !item.closedAt).length,
    pendingQuestions: 0,
    totalQuestions: 0,
  },
  tickets,
  questions: [],
});

const start = (tickets: TicketSummary[]): ProjectFeedModel =>
  applyProjectSnapshot(createProjectFeedModel(), snapshot(tickets));

const source = (model: ProjectFeedModel): TicketSource => ({
  tickets: new Map((selectProjectState(model)?.tickets ?? []).map((item) => [item.id, item])),
  gone: (id) => model.missingTicketIds.has(id),
});

test("only a change to a ticket the block read asks for a new evaluation", () => {
  const row1 = ticket(1, "running");
  const row2 = ticket(2, "running");
  const first = start([row1, row2]);
  const tracked = trackTickets(source(first));
  assert.deepEqual(tracked.useTicket("t-1").todoProgress, { total: 2, completed: 1 });
  assert.equal(tracked.useTicket("t-1").activity, "running");
  assert.equal(tracked.useTicket("t-1").lastReply, "最新回复");

  const other = applyProjectSnapshot(first, snapshot([row1, ticket(2, "closed", 2)]));
  assert.equal(readsChanged(tracked.reads, source(other)), false);
  const own = applyProjectSnapshot(
    other,
    snapshot([ticket(1, "closed", 2), ticket(2, "closed", 2)]),
  );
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
  const fetched = applyFetchedTicket(first, ticket(9, "idle"));
  assert.equal(readsChanged(tracked.reads, source(fetched)), true);
});

test("a ticket marked missing becomes missing while an unloaded window-out ticket stays loading", () => {
  const first = start([]);
  const id = TicketId.from(1);
  assert.equal(ticketView(source(first), "t-1").state, "loading");
  const missing = applyMissingTicket(first, id);
  assert.equal(ticketView(source(missing), "t-1").state, "missing");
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
  const fetched = applyFetchedTicket(reconnected, ticket(1, "closed", 2));
  assert.equal(readsChanged(first.reads, source(fetched)), true);
});
