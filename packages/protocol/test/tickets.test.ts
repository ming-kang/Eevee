import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import {
  applyProjectChange,
  firstHttpUrl,
  PROGRESS_CHARS,
  type ProjectChange,
  ProjectId,
  type ProjectState,
  ReportResponseSchema,
  SendTicketResponseSchema,
  StopTicketRequestSchema,
  summarizeTicket,
  type Ticket,
  type TicketAcceptance,
  TicketContentSchema,
  TicketEventSchema,
  TicketId,
  TicketSchema,
  TicketSummarySchema,
  type TicketWorker,
  TicketWorkerSchema,
  UpdateTicketRequestSchema,
  WorkerId,
  WorkerTargetSchema,
} from "../src/index.ts";

const ok = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), true);
const bad = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), false);

const ticketId = TicketId.from(17);

function worker(overrides: Partial<TicketWorker> = {}): TicketWorker {
  return {
    round: 1,
    id: WorkerId.from(3),
    cwd: "/workspace",
    title: "Input",
    status: "running",
    startedAt: 1,
    ...overrides,
  };
}

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: ticketId,
    title: "Overlap",
    body: "",
    todos: [],
    specVersion: 1,
    round: 1,
    acceptances: [],
    status: "open",
    workers: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 100,
    revision: 12,
    ...overrides,
  };
}

test("Worker targets, workers, ticket summaries and requests enforce the Worker ID contract", () => {
  const target = {
    kind: "start" as const,
    title: "Input",
    profile: "Balanced",
    history: "own" as const,
  };
  ok(WorkerTargetSchema, target);
  ok(WorkerTargetSchema, { kind: "start", title: "x" });
  ok(WorkerTargetSchema, { kind: "start", title: "x".repeat(120) });
  ok(WorkerTargetSchema, { kind: "start", title: "Input", history: "ticket" });
  ok(WorkerTargetSchema, { kind: "send", workerId: "w-2" });
  bad(WorkerTargetSchema, { kind: "send", workerId: "w-0" });
  bad(WorkerTargetSchema, { kind: "start" });
  bad(WorkerTargetSchema, { kind: "start", title: "" });
  bad(WorkerTargetSchema, { kind: "start", title: "Input\nSearch" });
  bad(WorkerTargetSchema, { kind: "start", title: "   " });
  bad(WorkerTargetSchema, { kind: "start", title: "x".repeat(121) });
  bad(WorkerTargetSchema, { kind: "start", title: "Input", history: "all" });
  bad(WorkerTargetSchema, { kind: "send", workerId: "w-2", title: "Input" });

  ok(StopTicketRequestSchema, { status: "stopped", allWorkers: true });
  ok(StopTicketRequestSchema, {
    status: "stopped",
    workerId: "w-2",
    expectedRevision: 3,
  });
  bad(StopTicketRequestSchema, { status: "stopped" });
  bad(StopTicketRequestSchema, { status: "done", allWorkers: true });
  bad(StopTicketRequestSchema, {
    status: "stopped",
    allWorkers: true,
    workerId: "w-2",
  });

  ok(TicketWorkerSchema, worker());
  ok(TicketWorkerSchema, worker({ title: "Input", history: "own" }));
  ok(TicketWorkerSchema, worker({ title: "Input", history: "ticket" }));
  bad(TicketWorkerSchema, worker({ title: "" }));
  bad(TicketWorkerSchema, worker({ title: "   " }));
  bad(TicketWorkerSchema, worker({ title: "x".repeat(121) }));
  bad(TicketWorkerSchema, worker({ history: "all" as "own" }));

  ok(TicketSchema, ticket({ workers: [worker()] }));

  const content = {
    title: "Overlap",
    body: "",
    todos: [],
    progress: "My personal progress",
    reportIndex: {
      reports: [
        {
          workerId: "w-3",
          title: "Input",
          description: "Root cause",
          specVersion: 1,
          round: 1,
        },
      ],
      more: false,
    },
  };
  ok(TicketContentSchema, content);
  bad(TicketContentSchema, { ...content, progress: 1 });
  bad(TicketContentSchema, {
    ...content,
    reportIndex: { reports: [{ ...content.reportIndex.reports[0], round: 0 }], more: false },
  });

  ok(UpdateTicketRequestSchema, { body: "New body" });
  bad(UpdateTicketRequestSchema, {
    status: "stopped",
    workerId: "w-12",
    body: "Saved edit",
  });
  ok(UpdateTicketRequestSchema, { status: "stopped", allWorkers: true });
  ok(UpdateTicketRequestSchema, {
    status: "done",
    acceptance: { reportWorkers: ["w-3"] },
  });
  ok(UpdateTicketRequestSchema, { status: "open" });
  ok(UpdateTicketRequestSchema, { status: "open", body: "Revised", todos: [{ text: "Recheck" }] });
  ok(UpdateTicketRequestSchema, { status: "blocked", reason: "Waiting for the key." });
  bad(UpdateTicketRequestSchema, { status: "blocked" });
  bad(UpdateTicketRequestSchema, { status: "blocked", reason: "Two\nlines" });
  bad(UpdateTicketRequestSchema, { status: "running" });
  bad(UpdateTicketRequestSchema, { status: "stopped", allWorkers: true, body: "Mixed" });
  bad(UpdateTicketRequestSchema, { status: "stopped" });
  bad(UpdateTicketRequestSchema, {
    status: "stopped",
    allWorkers: true,
    workerId: "w-12",
  });
  bad(UpdateTicketRequestSchema, { status: "done" });
  bad(UpdateTicketRequestSchema, { status: "done", title: "Cannot change at acceptance" });
  bad(UpdateTicketRequestSchema, { acceptance: { reportWorkers: ["w-1"] } });
  bad(UpdateTicketRequestSchema, { body: "Edit", extra: true });

  const sendResponse = { ticket: ticket(), workerId: "w-3" };
  ok(SendTicketResponseSchema, sendResponse);
  bad(SendTicketResponseSchema, { ...sendResponse, reported: true });

  const summary = {
    id: ticketId,
    specVersion: 1,
    title: "Overlap",
    status: "open" as const,
    todos: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 100,
    revision: 12,
  };
  ok(TicketSummarySchema, summary);
  ok(TicketSummarySchema, {
    ...summary,
    workerProgress: [
      { workerId: "w-3", title: "Input", status: "running", progress: "Halfway" },
      { workerId: "w-4", title: "Search", status: "queued" },
    ],
  });
  bad(TicketSummarySchema, {
    ...summary,
    workerProgress: [{ workerId: "w-3", status: "running", progress: "Missing title" }],
  });
  bad(TicketSummarySchema, {
    ...summary,
    workerProgress: [{ workerId: "w-3", title: "Input", status: "running", progress: 1 }],
  });
});

test("reports and their descriptions keep canonical bounds", () => {
  const report = {
    workerId: "w-3",
    title: "Input",
    description: "Root cause found",
    specVersion: 1,
    round: 1,
  };
  const full = { ...report, text: "Report", editedPaths: ["a.ts"] };
  ok(ReportResponseSchema, { report: full });
  ok(ReportResponseSchema, { report: { ...full, description: "x".repeat(280) } });
  for (const change of [
    { description: "x".repeat(281) },
    { description: "  " },
    { description: "line one\nline two" },
    { title: "" },
    { title: "x".repeat(121) },
    { accepted: true },
  ])
    bad(ReportResponseSchema, { report: { ...full, ...change } });

  const described = {
    seq: 2,
    at: 3,
    workerId: "w-3",
    type: "report.described" as const,
    data: { description: "Explains the composition break", saved: true },
  };
  ok(TicketEventSchema, described);
  ok(TicketEventSchema, { ...described, data: { ...described.data, saved: false } });
  for (const data of [
    { ...described.data, saved: "yes" },
    { ...described.data, description: "x".repeat(281) },
    { ...described.data, description: "a\rb" },
    { ...described.data, description: "a\u2028b" },
  ])
    bad(TicketEventSchema, { ...described, data });
});

const emptyState: ProjectState = {
  projectId: ProjectId.parse("p-f47ac10b-58cc-4372-a567-0e02b2c3d479"),
  seq: 0,
  router: { activity: "idle" },
  counts: {
    runningTickets: 0,
    totalTickets: 0,
    pendingQuestions: 0,
    totalQuestions: 0,
    blockedTickets: 0,
    openTickets: 0,
  },
  tickets: [],
  questions: [],
};

test("a Ticket's activity follows its Workers without changing its status", () => {
  const w = (n: number, status: TicketWorker["status"], at = n * 10) =>
    worker({ id: WorkerId.from(n), status, startedAt: at, endedAt: at + 5 });
  const activity = (workers: TicketWorker[], overrides: Partial<Ticket> = {}) => {
    const row = summarizeTicket(ticket({ workers, ...overrides }));
    ok(TicketSummarySchema, row);
    assert.equal(row.status, overrides.status ?? "open");
    return row.activity;
  };
  assert.equal(activity([]), undefined);
  assert.equal(activity([w(1, "stopped")]), undefined);
  assert.equal(activity([w(1, "replied"), w(2, "running")]), "running");
  assert.equal(activity([w(1, "failed", 20), w(2, "replied", 21)]), "replied");
  assert.equal(activity([w(1, "reported"), w(2, "failed")]), "failed");
  assert.equal(activity([w(1, "failed"), w(2, "reported")]), "reported");
  assert.equal(activity([w(1, "failed", 20), w(2, "reported", 21)]), "failed");
  assert.equal(activity([w(1, "failed")], { round: 2 }), undefined);
  assert.equal(activity([w(1, "stopping")], { status: "stopped" }), "stopping");
  assert.equal(activity([w(1, "stopped")], { status: "stopped", activeTasks: 1 }), "stopping");
  assert.equal(activity([w(1, "stopped")], { status: "stopped" }), undefined);
  assert.equal(activity([w(1, "reported")], { status: "done", activeTasks: 1 }), undefined);
});

test("a Ticket names the reply to read next, the last saved report, or what failed", () => {
  const first = worker({
    status: "replied",
    reply: { entryId: 8, specVersion: 1, summary: "Draft ready" },
  });
  const next = worker({ id: WorkerId.from(4), status: "reported" });
  const reply = { entryId: 9, specVersion: 1, description: "Numbers **verified**" };
  const saved = { ...next, title: "Check", reply };
  const lastWorker = (workers: TicketWorker[], status: Ticket["status"] = "open") => {
    const row = summarizeTicket(ticket({ workers, status }));
    ok(TicketSummarySchema, row);
    return row.lastWorker;
  };
  assert.deepEqual(lastWorker([first, saved]), {
    workerId: first.id,
    title: "Input",
    text: "Draft ready",
  });
  assert.deepEqual(lastWorker([{ ...first, status: "stopped" }, saved]), {
    workerId: saved.id,
    title: "Check",
    text: "Numbers verified",
  });
  const failure = { reason: "truncated_reply" };
  assert.deepEqual(lastWorker([{ ...worker({ status: "failed" }), failure }]), {
    workerId: first.id,
    title: "Input",
    failure,
  });
  assert.equal(lastWorker([saved], "done"), undefined);
});

test("commit patches replace authoritative summaries without interpreting timeline events", () => {
  const workers = [
    worker({ progress: "x".repeat(PROGRESS_CHARS + 10) }),
    worker({ id: WorkerId.from(4), status: "waiting" }),
    worker({ id: WorkerId.from(5), status: "replied" }),
  ];
  const row = summarizeTicket(ticket({ workers, activeTasks: 4 }));
  ok(TicketSummarySchema, row);
  assert.deepEqual(
    row.workerProgress?.map((w) => [w.workerId, w.status]),
    [
      ["w-3", "running"],
      ["w-4", "waiting"],
    ],
  );
  assert.equal(row.workerProgress?.[0]?.progress?.length, PROGRESS_CHARS);
  const change: ProjectChange = {
    previousSeq: 0,
    seq: 1,
    tickets: [row],
    removedTicketIds: [],
    questions: [],
    timelines: [row.id],
    routerTasks: false,
  };
  const next = applyProjectChange(emptyState, change);
  assert.deepEqual(next.tickets, [row]);
  const replacement = summarizeTicket(ticket({ activeTasks: 0, workers: [] }));
  const update = { ...change, previousSeq: 1, seq: 2, tickets: [replacement] };
  assert.throws(() => applyProjectChange(emptyState, update));
  assert.throws(() => applyProjectChange(next, change));
  const updated = applyProjectChange(next, update);
  assert.deepEqual(updated.tickets, [replacement]);
  assert.equal(next.tickets[0]?.activeTasks, 4);
  const deleted = applyProjectChange(updated, {
    ...change,
    previousSeq: 2,
    seq: 3,
    tickets: [],
    removedTicketIds: [row.id],
  });
  assert.deepEqual(deleted.tickets, []);
});

test("a finished Ticket's row says what was delivered and links to it, within a fixed size", () => {
  const row = (acceptance: Partial<TicketAcceptance>, status: Ticket["status"] = "done") => {
    const record: TicketAcceptance = {
      reportWorkers: [],
      revision: 2,
      specVersion: 1,
      by: "router",
      at: 20,
      ...acceptance,
    };
    const summary = summarizeTicket(ticket({ status, acceptances: [record] }));
    ok(TicketSummarySchema, summary);
    return summary.accepted;
  };
  const artifacts = [
    { title: "Revised paper.pdf", path: "out/paper.pdf" },
    { title: "Live preview", href: "https://example.com/live" },
  ];
  const conclusion = "Use **SQLite**. [Open demo](https://example.com/demo).";
  assert.deepEqual(row({}), { at: 20 });
  assert.deepEqual(row({ conclusion, artifacts }), {
    at: 20,
    text: "Use SQLite. Open demo.",
    href: "https://example.com/demo",
  });
  assert.deepEqual(row({ artifacts }), {
    at: 20,
    text: "Revised paper.pdf · Live preview",
    href: "https://example.com/live",
  });
  const many = Array.from({ length: 50 }, () => ({ title: "t".repeat(160) }));
  assert.equal(row({ artifacts: many })?.text?.length, 500);
  assert.equal(row({ conclusion }, "open"), undefined);
});

test("only explicit HTTP addresses become links, without the Markdown around them", () => {
  assert.equal(firstHttpUrl("javascript:alert(1)"), undefined);
  assert.equal(firstHttpUrl("file:///tmp/result.html"), undefined);
  assert.equal(firstHttpUrl("not a URL"), undefined);
  assert.equal(firstHttpUrl("[Preview](https://example.com/demo)."), "https://example.com/demo");
  assert.equal(firstHttpUrl("See <http://localhost:3000>."), "http://localhost:3000/");
  assert.equal(firstHttpUrl("https://example.com/ready，然后继续"), "https://example.com/ready");
});
