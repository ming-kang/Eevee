import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import {
  applyProjectChange,
  EeveeEventSchema,
  EVENT_VERSIONS,
  formatReportId,
  PROGRESS_CHARS,
  type ProjectChange,
  type ProjectState,
  parseReportId,
  ReportDescribedEventSchema,
  SendTicketResponseSchema,
  StopTicketRequestSchema,
  summarizeTicket,
  type Ticket,
  TicketContentSchema,
  TicketResultSchema,
  TicketResultSummarySchema,
  TicketResultsQuerySchema,
  TicketSchema,
  TicketSummarySchema,
  type TicketWorker,
  TicketWorkerSchema,
  TodoCheckedEventSchema,
  UpdateTicketRequestSchema,
  WorkerTargetSchema,
} from "../src/index.ts";

const ok = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), true);
const bad = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), false);

const ticketId = "tk-0a1b2c3d";

function worker(overrides: Partial<TicketWorker> = {}): TicketWorker {
  return {
    n: 1,
    conversationId: 3,
    cwd: "/workspace",
    title: "Input",
    status: "running",
    startedAt: 1,
    updatedAt: 2,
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
    status: "running",
    workers: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 100,
    revision: 12,
    ...overrides,
  };
}

test("Worker targets, workers, ticket summaries and requests enforce the P4 contract", () => {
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
  ok(WorkerTargetSchema, { kind: "send", conversationId: 2 });
  bad(WorkerTargetSchema, { kind: "start", title: "Input", assignment: "Removed" });
  bad(WorkerTargetSchema, { kind: "new", title: "Input", assignment: "Removed" });
  bad(WorkerTargetSchema, { kind: "continue", conversationId: 2 });
  bad(WorkerTargetSchema, { kind: "start" });
  bad(WorkerTargetSchema, { kind: "start", title: "" });
  bad(WorkerTargetSchema, { kind: "start", title: "Input\nSearch" });
  bad(WorkerTargetSchema, { kind: "start", title: "   " });
  bad(WorkerTargetSchema, { kind: "start", title: "x".repeat(121) });
  bad(WorkerTargetSchema, { kind: "start", title: "Input", history: "all" });
  bad(WorkerTargetSchema, { kind: "send", conversationId: 0 });
  bad(WorkerTargetSchema, { kind: "send", conversationId: 2, title: "Input" });

  ok(StopTicketRequestSchema, { status: "stopped", allWorkers: true });
  ok(StopTicketRequestSchema, {
    status: "stopped",
    conversationId: 2,
    run: 1,
    expectedRevision: 3,
  });
  bad(StopTicketRequestSchema, { status: "stopped" });
  bad(StopTicketRequestSchema, { status: "done", allWorkers: true });
  bad(StopTicketRequestSchema, {
    status: "stopped",
    allWorkers: true,
    conversationId: 2,
    run: 1,
  });

  ok(TicketWorkerSchema, worker());
  ok(TicketWorkerSchema, worker({ title: "Input", history: "own" }));
  ok(TicketWorkerSchema, worker({ title: "Input", history: "ticket" }));
  bad(TicketWorkerSchema, { ...worker(), assignment: "Removed" });
  bad(TicketWorkerSchema, worker({ title: "" }));
  bad(TicketWorkerSchema, worker({ title: "   " }));
  bad(TicketWorkerSchema, worker({ title: "x".repeat(121) }));
  bad(TicketWorkerSchema, worker({ history: "all" as "own" }));

  ok(TicketSchema, ticket({ workers: [worker()] }));
  bad(TicketSchema, { ...ticket({ workers: [worker()] }), progress: "Overall" });

  const content = {
    title: "Overlap",
    body: "",
    todos: [],
    progress: "My personal progress",
    reportIndex: {
      results: [
        {
          run: 1,
          conversationId: 3,
          at: 2,
          outcome: "review",
          editedCount: 0,
          workerTitle: "Input",
          description: "Root cause",
        },
      ],
      more: false,
    },
  };
  ok(TicketContentSchema, content);
  bad(TicketContentSchema, { ...content, assignment: "Removed" });
  bad(TicketContentSchema, { ...content, progress: 1 });
  bad(TicketContentSchema, {
    ...content,
    reportIndex: { results: [{ ...content.reportIndex.results[0], run: 0 }], more: false },
  });

  ok(UpdateTicketRequestSchema, { body: "New body", expectedRevision: 1 });
  bad(UpdateTicketRequestSchema, {
    status: "stopped",
    conversationId: 12,
    run: 3,
    body: "Saved edit",
  });
  ok(UpdateTicketRequestSchema, { status: "stopped", allWorkers: true });
  ok(UpdateTicketRequestSchema, { status: "done", acceptance: { runs: [3] }, expectedRevision: 5 });
  ok(UpdateTicketRequestSchema, { status: "draft", expectedRevision: 2 });
  bad(UpdateTicketRequestSchema, { status: "draft" });
  bad(UpdateTicketRequestSchema, { status: "draft", expectedRevision: 2, body: "Mixed" });
  bad(UpdateTicketRequestSchema, { status: "stopped" });
  bad(UpdateTicketRequestSchema, {
    status: "stopped",
    allWorkers: true,
    conversationId: 12,
    run: 3,
  });
  bad(UpdateTicketRequestSchema, { status: "done", expectedRevision: 2 });
  bad(UpdateTicketRequestSchema, { status: "done", acceptance: { runs: [1] } });
  bad(UpdateTicketRequestSchema, { status: "done", title: "Cannot change at acceptance" });
  bad(UpdateTicketRequestSchema, { acceptance: { runs: [1] } });
  bad(UpdateTicketRequestSchema, { run: 3 });
  bad(UpdateTicketRequestSchema, { progress: "Overall" });
  bad(UpdateTicketRequestSchema, { description: "Internal Router write only" });
  bad(UpdateTicketRequestSchema, { accepted: true });

  const sendResponse = { ticket: ticket(), conversationId: 3, run: 1 };
  ok(SendTicketResponseSchema, sendResponse);
  ok(SendTicketResponseSchema, { ...sendResponse, reportId: "R-00001" });
  bad(SendTicketResponseSchema, { ...sendResponse, reportId: "1" });

  const todoChecked = {
    seq: 1,
    v: 1,
    at: 1,
    ticketId,
    type: "todo.checked" as const,
    data: { todoId: "t1", text: "Verify", done: true, by: "worker" },
  };
  bad(TodoCheckedEventSchema, todoChecked);
  bad(TodoCheckedEventSchema, { ...todoChecked, data: { ...todoChecked.data, by: "user" } });
  ok(TodoCheckedEventSchema, { ...todoChecked, data: { ...todoChecked.data, by: "router" } });

  const summary = {
    id: ticketId,
    specVersion: 1,
    title: "Overlap",
    status: "running" as const,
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
      { conversationId: 3, run: 1, title: "Input", progress: "Halfway" },
      { conversationId: 4, run: 2, title: "Search" },
    ],
  });
  bad(TicketSummarySchema, { ...summary, progress: "Overall" });
  bad(TicketSummarySchema, {
    ...summary,
    workerProgress: [{ conversationId: 3, run: 1, progress: "Missing title" }],
  });
  bad(TicketSummarySchema, {
    ...summary,
    workerProgress: [{ conversationId: 3, run: 1, title: "Input", progress: 1 }],
  });
});

test("report ids and P3b report metadata follow canonical bounds", () => {
  assert.equal(formatReportId(1), "R-00001");
  assert.equal(formatReportId(12), "R-00012");
  assert.equal(formatReportId(9999), "R-09999");
  assert.equal(formatReportId(10000), "R-10000");
  assert.equal(formatReportId(123456), "R-123456");
  assert.equal(formatReportId(Number.MAX_SAFE_INTEGER), "R-9007199254740991");
  for (const invalid of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.throws(() => formatReportId(invalid), RangeError);
  }
  for (const run of [1, 9, 10, 99, 100, 9999, 10000, 99999, 100000, Number.MAX_SAFE_INTEGER]) {
    assert.equal(parseReportId(formatReportId(run)), run);
  }
  for (const invalid of [
    "R-00000",
    "R-0000",
    "R-0001",
    "R-01",
    "R-000001",
    "R-099999",
    "R-012345",
    "r-00001",
    "R-00001 ",
    " R-00001",
    "R-00001\n",
    "R-9007199254740992",
    "R-99999999999999999999",
    "00001",
  ]) {
    assert.equal(parseReportId(invalid), undefined, invalid);
  }

  const resultSummary = {
    run: 1,
    conversationId: 3,
    at: 2,
    outcome: "review" as const,
    editedCount: 2,
    workerTitle: "Input",
    description: "Root cause found",
  };
  ok(TicketResultSummarySchema, resultSummary);
  ok(TicketResultSchema, { ...resultSummary, text: "Report", editedPaths: ["a.ts"] });
  ok(TicketResultSummarySchema, {
    run: 1,
    conversationId: 3,
    at: 2,
    outcome: "failed",
    editedCount: 0,
  });
  ok(TicketResultSummarySchema, { ...resultSummary, accepted: true });
  ok(TicketResultSummarySchema, { ...resultSummary, accepted: false });
  ok(TicketResultSchema, { ...resultSummary, accepted: true, text: "Report", editedPaths: [] });
  bad(TicketResultSummarySchema, { ...resultSummary, accepted: "yes" });
  ok(TicketResultSummarySchema, { ...resultSummary, description: "x".repeat(280) });
  bad(TicketResultSummarySchema, { ...resultSummary, description: "x".repeat(281) });
  bad(TicketResultSummarySchema, { ...resultSummary, description: "  " });
  bad(TicketResultSummarySchema, { ...resultSummary, description: "line one\nline two" });
  bad(TicketResultSummarySchema, { ...resultSummary, workerTitle: "" });
  bad(TicketResultSummarySchema, { ...resultSummary, workerTitle: "x".repeat(121) });

  ok(TicketResultsQuerySchema, { before: 3, limit: 20, reportsOnly: true });
  ok(TicketResultsQuerySchema, { reportsOnly: false });
  bad(TicketResultsQuerySchema, { reportsOnly: "true" });

  const described = {
    seq: 2,
    v: 1,
    at: 3,
    ticketId,
    run: 1,
    conversationId: 3,
    type: "report.described" as const,
    data: { description: "Explains the composition break" },
  };
  ok(ReportDescribedEventSchema, described);
  ok(EeveeEventSchema, described);
  ok(ReportDescribedEventSchema, {
    ...described,
    data: { ...described.data, accepted: false },
  });
  ok(EeveeEventSchema, {
    ...described,
    data: { ...described.data, accepted: true },
  });
  bad(ReportDescribedEventSchema, {
    ...described,
    data: { ...described.data, accepted: "yes" },
  });
  bad(ReportDescribedEventSchema, { ...described, run: undefined });
  bad(ReportDescribedEventSchema, { ...described, conversationId: undefined });
  assert.equal(EVENT_VERSIONS["report.described"], 1);
  bad(ReportDescribedEventSchema, { ...described, data: { description: "x".repeat(281) } });
  bad(ReportDescribedEventSchema, { ...described, data: { description: "a\rb" } });
  bad(ReportDescribedEventSchema, { ...described, data: { description: "a\u2028b" } });
});

const emptyState: ProjectState = {
  projectId: "demo",
  seq: 0,
  router: { activity: "idle" },
  counts: {
    runningTickets: 0,
    totalTickets: 0,
    pendingQuestions: 0,
    totalQuestions: 0,
    failedTickets: 0,
  },
  today: [],
  tickets: [],
  questions: [],
};

test("commit patches replace authoritative summaries without interpreting timeline events", () => {
  const workers = [
    worker({ n: 2, conversationId: 4, phase: "waiting" }),
    worker({ progress: "x".repeat(PROGRESS_CHARS + 10) }),
  ];
  const row = summarizeTicket(ticket({ workers, activeTasks: 4 }));
  ok(TicketSummarySchema, row);
  assert.deepEqual(
    row.workerProgress?.map((w) => w.run),
    [1, 2],
  );
  assert.equal(row.workerProgress?.[0]?.progress?.length, PROGRESS_CHARS);
  assert.equal(row.workerProgress?.[1]?.phase, "waiting");
  const change: ProjectChange = {
    previousSeq: 0,
    seq: 1,
    tickets: [row],
    removedTicketIds: [],
    questions: [],
    today: [],
    timelines: [row.id],
    results: [],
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
