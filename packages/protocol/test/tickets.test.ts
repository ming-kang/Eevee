import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import {
  applyEvent,
  type EeveeEvent,
  EeveeEventSchema,
  EVENT_VERSIONS,
  formatReportId,
  PROGRESS_CHARS,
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
  today: [],
  tickets: [],
  questions: [],
};

function fold(events: readonly EeveeEvent[], initial: ProjectState = emptyState): ProjectState {
  return events.reduce(applyEvent, initial);
}

function event<T extends EeveeEvent["type"]>(
  seq: number,
  type: T,
  fields: Omit<Extract<EeveeEvent, { type: T }>, "seq" | "v" | "type" | "at" | "ticketId"> & {
    at?: number;
  },
): EeveeEvent {
  return {
    seq,
    v: 1,
    at: fields.at ?? seq,
    ticketId,
    type,
    ...fields,
  } as unknown as EeveeEvent;
}

test("question events fold pending and resolved questions into state", () => {
  const pending = {
    id: "q-1",
    ticketId,
    items: [{ question: "Proceed?" }],
    status: "pending" as const,
    createdAt: 1,
    updatedAt: 1,
  };
  const answered = { ...pending, answers: ["yes"], status: "answered" as const, updatedAt: 2 };
  const state = fold([
    event(1, "question.created", { at: 1, data: { questionId: "q-1", item: pending } }),
    event(2, "question.resolved", {
      at: 2,
      data: { questionId: "q-1", how: "answered", item: answered },
    }),
  ]);
  assert.deepEqual(state.questions, [answered]);
  assert.equal(state.seq, 2);
});

test("Ticket worker progress folds overlapping workers, stale events and summary parity", () => {
  const finalEvent = event(12, "progress.set", {
    run: 3,
    conversationId: 10,
    data: { text: "New A" },
    rev: 12,
    at: 100,
  });
  const events: EeveeEvent[] = [
    event(1, "ticket.created", {
      rev: 1,
      at: 1,
      data: { title: "Overlap", specVersion: 1, todos: [] },
    }),
    event(2, "ticket.status", {
      run: 1,
      conversationId: 10,
      data: { from: "draft", to: "running", workerTitle: "Input" },
    }),
    event(3, "ticket.status", {
      run: 2,
      conversationId: 20,
      data: { from: "running", to: "running", workerTitle: "Search" },
    }),
    event(4, "progress.set", { run: 1, conversationId: 10, data: { text: "Old A" } }),
    event(5, "progress.set", { run: 2, conversationId: 20, data: { text: "B" } }),
    event(6, "run.ended", {
      run: 1,
      conversationId: 10,
      data: { outcome: "review", durationMs: 5 },
    }),
    event(7, "ticket.status", {
      run: 3,
      conversationId: 10,
      data: { from: "running", to: "running", workerTitle: "Input" },
    }),
    event(8, "progress.set", { run: 1, conversationId: 10, data: { text: "Late old A" } }),
    event(9, "progress.set", { run: 3, conversationId: 10, data: { text: "Draft A" } }),
    event(10, "ticket.status", {
      run: 4,
      conversationId: 30,
      data: { from: "running", to: "running", workerTitle: "Check" },
    }),
    event(11, "progress.set", { run: 4, conversationId: 30, data: { text: "C" } }),
    finalEvent,
  ];

  const state = fold(events);
  const folded = state.tickets[0];
  assert.ok(folded);
  const expectedWorkers = [
    worker({
      conversationId: 20,
      n: 2,
      title: "Search",
      status: "running",
      progress: "B",
      phase: "queued",
    }),
    worker({
      conversationId: 10,
      n: 3,
      title: "Input",
      status: "running",
      progress: "New A",
      phase: "queued",
    }),
    worker({
      conversationId: 30,
      n: 4,
      title: "Check",
      status: "stopping",
      progress: "C",
      phase: "queued",
    }),
  ];
  const snapshotTicket = ticket({
    status: "running",
    workers: expectedWorkers,
  });
  assert.deepEqual(folded, summarizeTicket(snapshotTicket, finalEvent));
  assert.deepEqual(
    folded.workerProgress?.map((entry) => [
      entry.conversationId,
      entry.run,
      entry.title,
      entry.progress,
    ]),
    [
      [10, 3, "Input", "New A"],
      [20, 2, "Search", "B"],
      [30, 4, "Check", "C"],
    ],
  );
  assert.equal("progress" in folded, false);

  const reordered = summarizeTicket(ticket({ workers: [...expectedWorkers].reverse() }));
  assert.deepEqual(reordered.workerProgress, folded.workerProgress);

  const staleProgress = fold(
    [event(13, "progress.set", { run: 1, conversationId: 10, data: { text: "Stale" } })],
    state,
  );
  assert.deepEqual(staleProgress.tickets[0]?.workerProgress, folded.workerProgress);

  const staleDispatch = fold(
    [
      event(13, "ticket.status", {
        run: 1,
        conversationId: 10,
        data: { from: "running", to: "running", workerTitle: "Old Input" },
      }),
    ],
    state,
  );
  assert.deepEqual(staleDispatch.tickets[0]?.workerProgress, folded.workerProgress);

  const repeatedDispatch = fold(
    [
      event(13, "ticket.status", {
        run: 3,
        conversationId: 10,
        data: { from: "running", to: "running", workerTitle: "Input" },
      }),
    ],
    state,
  );
  assert.deepEqual(repeatedDispatch.tickets[0]?.workerProgress, folded.workerProgress);

  const mismatchedConversation = fold(
    [
      event(13, "progress.set", {
        run: 3,
        conversationId: 11,
        data: { text: "Wrong worker" },
      }),
    ],
    state,
  );
  assert.deepEqual(mismatchedConversation.tickets[0]?.workerProgress, folded.workerProgress);

  const globalProgress = fold(
    [event(13, "progress.set", { data: { text: "Global progress" } })],
    state,
  );
  assert.deepEqual(globalProgress.tickets[0]?.workerProgress, folded.workerProgress);
  assert.equal("progress" in (globalProgress.tickets[0] ?? {}), false);

  const clippedProgress = fold(
    [
      event(13, "progress.set", {
        run: 3,
        conversationId: 10,
        data: { text: "x".repeat(PROGRESS_CHARS + 50) },
      }),
    ],
    state,
  );
  const clippedEntry = clippedProgress.tickets[0]?.workerProgress?.find(
    (entry) => entry.conversationId === 10,
  );
  assert.equal(clippedEntry?.progress, "x".repeat(PROGRESS_CHARS));
  const clippedSummary = summarizeTicket(
    ticket({
      workers: expectedWorkers.map((item) =>
        item.conversationId === 10 ? { ...item, progress: "x".repeat(PROGRESS_CHARS + 50) } : item,
      ),
    }),
  );
  assert.deepEqual(clippedProgress.tickets[0]?.workerProgress, clippedSummary.workerProgress);

  const staleEnded = fold(
    [
      event(13, "run.ended", {
        run: 1,
        conversationId: 10,
        data: { outcome: "review", durationMs: 1 },
      }),
    ],
    state,
  );
  assert.deepEqual(staleEnded.tickets[0]?.workerProgress, folded.workerProgress);

  const wrongConversationEnded = fold(
    [
      event(13, "run.ended", {
        run: 2,
        conversationId: 999,
        data: { outcome: "review", durationMs: 1 },
      }),
    ],
    state,
  );
  assert.deepEqual(wrongConversationEnded.tickets[0]?.workerProgress, folded.workerProgress);

  const endedB = fold(
    [
      event(13, "run.ended", {
        run: 2,
        conversationId: 20,
        data: { outcome: "review", durationMs: 1 },
      }),
    ],
    state,
  );
  assert.deepEqual(
    endedB.tickets[0]?.workerProgress?.map((entry) => entry.conversationId),
    [10, 30],
  );

  const dispatchB = events[2];
  assert.ok(dispatchB);
  const delayedDispatch = fold([dispatchB], endedB);
  assert.deepEqual(delayedDispatch.tickets[0]?.workerProgress, endedB.tickets[0]?.workerProgress);

  const stopping = fold(
    [
      event(13, "ticket.status", {
        data: { from: "running", to: "stopping" },
      }),
    ],
    state,
  );
  assert.deepEqual(
    stopping.tickets[0]?.workerProgress?.map((entry) => entry.conversationId),
    [10, 20, 30],
  );

  const reviewA = fold(
    [
      event(13, "ticket.status", {
        run: 3,
        conversationId: 10,
        data: { from: "running", to: "review" },
      }),
    ],
    state,
  );
  assert.deepEqual(
    reviewA.tickets[0]?.workerProgress?.map((entry) => entry.conversationId),
    [20, 30],
  );

  const done = fold([event(13, "ticket.status", { data: { from: "review", to: "done" } })], state);
  assert.equal("workerProgress" in (done.tickets[0] ?? {}), false);

  let cleared = state;
  for (const [run, conversationId] of [
    [3, 10],
    [2, 20],
    [4, 30],
  ] as const) {
    cleared = fold(
      [
        event(13 + run, "run.ended", {
          run,
          conversationId,
          data: { outcome: "review", durationMs: 1 },
        }),
      ],
      cleared,
    );
  }
  assert.equal("workerProgress" in (cleared.tickets[0] ?? {}), false);

  const quiet = summarizeTicket(
    ticket({
      workers: [
        worker({ status: "review", progress: "Done" }),
        worker({ conversationId: 4, status: "failed" }),
      ],
    }),
  );
  assert.equal("workerProgress" in quiet, false);
  assert.equal("progress" in quiet, false);
});
