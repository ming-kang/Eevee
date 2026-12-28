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
  liveTickets,
  readsChanged,
  type TicketReads,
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
  revision,
  contentUpdatedAt: revision,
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
  assert.equal(tracked.useTicket("t-1").preview, "工单摘要");
  assert.equal("lastReply" in tracked.useTicket("t-1"), false);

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

test("Ticket views take their text summary from body preview rather than the last Worker reply, including when closed", () => {
  const row = { ...ticket(1, "running"), preview: "Router 核实的结论" };
  const first = start([row]);
  const view = ticketView(source(first), "t-1");
  assert.equal(view.preview, "Router 核实的结论");
  assert.equal("lastReply" in view, false);

  const closed = applyProjectSnapshot(first, snapshot([{ ...row, closedAt: 2 }]));
  const closedView = ticketView(source(closed), "t-1");
  assert.equal(closedView.status, "closed");
  assert.equal(closedView.preview, "Router 核实的结论");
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

test("what is said about a block's Tickets follows what it read, from loading to missing", () => {
  const id = TicketId.from(1);
  const said = (reads: TicketReads, model: ProjectFeedModel, cards: TicketId[] = []) =>
    liveTickets({ reads, cards, source: source(model), since: 5 });
  const quiet = { live: false, changed: false, loading: [], missing: [] };
  const read = (model: ProjectFeedModel, before?: TicketReads) => {
    const tracked = trackTickets(source(model), before);
    tracked.useTicket(id);
    return tracked.reads;
  };

  const empty = start([]);
  const loading = read(empty);
  assert.deepEqual(said(loading, empty), { ...quiet, loading: [id] });
  const first = applyFetchedTicket(empty, ticket(1, "running", 5));
  const loaded = read(first, loading);
  assert.deepEqual(said(loaded, first), { ...quiet, live: true });
  const later = applyFetchedTicket(empty, ticket(1, "closed", 6));
  const closed = read(later, loaded);
  assert.deepEqual(said(closed, later), { ...quiet, live: true, changed: true });
  assert.deepEqual(said(read(empty, closed), empty), { ...quiet, live: true, changed: true });
  const deleted = applyMissingTicket(empty, id);
  const missing = read(deleted, closed);
  assert.deepEqual(said(missing, deleted), { ...quiet, missing: [id] });
  assert.deepEqual(
    said(missing, deleted, [id]),
    { ...quiet, missing: [id] },
    "its card may be in a part that isn't open",
  );
  assert.deepEqual(said(new Map(), later, [id]), { ...quiet, live: true, changed: true });
  assert.deepEqual(said(new Map(), deleted, [id]), quiet);
});
