import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import {
  applyProjectChange,
  EeveeEventSchema,
  EVENT_VERSIONS,
  PROGRESS_CHARS,
  type ProjectChange,
  ProjectId,
  type ProjectState,
  ReportDescribedEventSchema,
  SendTicketResponseSchema,
  StopTicketRequestSchema,
  summarizeTicket,
  type Ticket,
  TicketContentSchema,
  TicketId,
  TicketResultSchema,
  TicketResultSummarySchema,
  TicketResultsQuerySchema,
  TicketSchema,
  TicketSummarySchema,
  type TicketWorker,
  TicketWorkerSchema,
  TodoCheckedEventSchema,
  UpdateTicketRequestSchema,
  WorkerId,
  WorkerTargetSchema,
} from "../src/index.ts";

const ok = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), true);
const bad = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), false);

const ticketId = TicketId.from(17);

function worker(overrides: Partial<TicketWorker> = {}): TicketWorker {
  return {
    dispatchNo: 1,
    id: WorkerId.from(3),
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
      results: [
        {
          dispatchNo: 1,
          workerId: "w-3",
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
  bad(TicketContentSchema, { ...content, progress: 1 });
  bad(TicketContentSchema, {
    ...content,
    reportIndex: { results: [{ ...content.reportIndex.results[0], dispatchNo: 0 }], more: false },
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
  ok(UpdateTicketRequestSchema, { status: "draft" });
  ok(UpdateTicketRequestSchema, { status: "draft", body: "Revised", todos: [{ text: "Recheck" }] });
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

  const sendResponse = { ticket: ticket(), workerId: "w-3", dispatchNo: 1 };
  ok(SendTicketResponseSchema, sendResponse);
  bad(SendTicketResponseSchema, { ...sendResponse, reported: true });

  const todoChecked = {
    seq: 1,
    v: 1,
    at: 1,
    ticketId,
    type: "todo.checked" as const,
    data: { todoId: "todo-1", text: "Verify", done: true, by: "worker" },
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
      { workerId: "w-3", dispatchNo: 1, title: "Input", progress: "Halfway" },
      { workerId: "w-4", dispatchNo: 2, title: "Search" },
    ],
  });
  bad(TicketSummarySchema, {
    ...summary,
    workerProgress: [{ workerId: "w-3", dispatchNo: 1, progress: "Missing title" }],
  });
  bad(TicketSummarySchema, {
    ...summary,
    workerProgress: [{ workerId: "w-3", dispatchNo: 1, title: "Input", progress: 1 }],
  });
});

test("report metadata requires a Worker and canonical bounds", () => {
  const resultSummary = {
    dispatchNo: 1,
    workerId: "w-3",
    at: 2,
    outcome: "review" as const,
    editedCount: 2,
    workerTitle: "Input",
    description: "Root cause found",
  };
  ok(TicketResultSummarySchema, resultSummary);
  ok(TicketResultSchema, { ...resultSummary, text: "Report", editedPaths: ["a.ts"] });
  ok(TicketResultSummarySchema, {
    dispatchNo: 1,
    workerId: "w-3",
    at: 2,
    outcome: "failed",
    editedCount: 0,
  });
  bad(TicketResultSummarySchema, { ...resultSummary, accepted: true });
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
    dispatchNo: 1,
    workerId: "w-3",
    type: "report.described" as const,
    data: { description: "Explains the composition break", saved: true },
  };
  ok(ReportDescribedEventSchema, described);
  ok(EeveeEventSchema, described);
  ok(ReportDescribedEventSchema, {
    ...described,
    data: { ...described.data, saved: false },
  });
  ok(EeveeEventSchema, {
    ...described,
    data: { ...described.data, saved: true },
  });
  bad(ReportDescribedEventSchema, {
    ...described,
    data: { ...described.data, saved: "yes" },
  });
  bad(ReportDescribedEventSchema, { ...described, dispatchNo: undefined });
  bad(ReportDescribedEventSchema, { ...described, workerId: undefined });
  assert.equal(EVENT_VERSIONS["report.described"], 1);
  bad(ReportDescribedEventSchema, {
    ...described,
    data: { saved: true, description: "x".repeat(281) },
  });
  bad(ReportDescribedEventSchema, { ...described, data: { saved: true, description: "a\rb" } });
  bad(ReportDescribedEventSchema, { ...described, data: { saved: true, description: "a\u2028b" } });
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
    stuckTickets: 0,
    openTickets: 0,
  },
  tickets: [],
  questions: [],
};

test("a Ticket in review names the reply to read next, or the last saved report", () => {
  const first = worker({ status: "review", replySummary: "Draft ready" });
  const next = worker({ dispatchNo: 2, id: WorkerId.from(4), status: "reported" });
  const saved = { ...next, title: "Check", replySummary: "Numbers verified" };
  const replyOf = (workers: TicketWorker[], status: Ticket["status"] = "review") => {
    const row = summarizeTicket(ticket({ workers, status }));
    ok(TicketSummarySchema, row);
    return row.reply;
  };
  assert.deepEqual(replyOf([first, saved]), {
    workerId: first.id,
    title: "Input",
    text: "Draft ready",
  });
  assert.deepEqual(
    replyOf([
      { ...first, status: "failed" },
      { ...saved, continues: first.id },
    ]),
    {
      workerId: saved.id,
      title: "Check",
      text: "Numbers verified",
      saved: true,
    },
  );
  assert.equal(replyOf([saved], "done"), undefined);
});

test("commit patches replace authoritative summaries without interpreting timeline events", () => {
  const workers = [
    worker({ dispatchNo: 2, id: WorkerId.from(4), phase: "waiting" }),
    worker({ progress: "x".repeat(PROGRESS_CHARS + 10) }),
  ];
  const row = summarizeTicket(ticket({ workers, activeTasks: 4 }));
  ok(TicketSummarySchema, row);
  assert.deepEqual(
    row.workerProgress?.map((w) => w.dispatchNo),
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
