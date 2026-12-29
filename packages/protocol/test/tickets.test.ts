import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { createEeveeClient } from "../src/client.ts";
import type { RouterQuestion } from "../src/index.ts";
import {
  annotationBlock,
  BackgroundTaskId,
  CloseWorkerResponseSchema,
  firstHttpUrl,
  isAnnotation,
  isClosedTicket,
  ProjectActivitySummarySchema,
  ProjectId,
  type ProjectState,
  ProjectStateSchema,
  QuestionId,
  replySummary,
  SendTicketResponseSchema,
  searchTicketRows,
  splitAnnotations,
  summarizeTicket,
  type Ticket,
  TicketId,
  TicketMatchSchema,
  TicketMentionsResponseSchema,
  TicketMutationRequestSchema,
  TicketSchema,
  TicketSummarySchema,
  TicketTextEditRequestSchema,
  type TicketWorker,
  TicketWorkerActivitySchema,
  TicketWorkerReplySchema,
  TicketWorkerSchema,
  ticketPreview,
  ticketSearchText,
  ticketTitle,
  ticketTodoProgress,
  validateWithSchema,
  WorkerId,
  WorkerResultSchema,
  WorkerTargetSchema,
  WorkerTicketResponseSchema,
} from "../src/index.ts";

const ok = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), true);
const bad = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), false);

const projectId = ProjectId.parse("p-f47ac10b-58cc-4372-a567-0e02b2c3d479");
const ticketId = TicketId.from(17);

function worker(overrides: Partial<TicketWorker> = {}): TicketWorker {
  return {
    id: WorkerId.from(3),
    title: "Input",
    cwd: "/workspace",
    activity: "idle",
    startedAt: 10,
    ...overrides,
  };
}

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: ticketId,
    content: "# Overlap\n\n- [ ] first\n- [x] second\n",
    revision: 3,
    contentUpdatedAt: 90,
    workers: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 100,
    ...overrides,
  };
}

test("Worker targets drop history and Worker records use activity, closedAt and reply", () => {
  for (const profile of ["Quick", "Balanced", "Precise"]) {
    ok(WorkerTargetSchema, { kind: "start", title: "Input", profile });
    ok(TicketWorkerSchema, { ...worker(), profile });
    bad(TicketSchema, { ...ticket(), profile });
    bad(TicketSummarySchema, { ...summarizeTicket(ticket()), profile });
    bad(WorkerTargetSchema, { kind: "send", workerId: "w-2", profile });
  }
  bad(WorkerTargetSchema, { kind: "start", title: "Input", profile: "Custom" });
  bad(TicketWorkerSchema, { ...worker(), profile: "Custom" });
  bad(TicketSummarySchema, { ...summarizeTicket(ticket()), profile: "Custom" });
  bad(WorkerTargetSchema, { kind: "start", title: "x" });
  ok(WorkerTargetSchema, { kind: "send", workerId: "w-2" });
  bad(WorkerTargetSchema, { kind: "start", title: "Input", profile: "Quick", history: "own" });
  bad(WorkerTargetSchema, { kind: "start", title: "Input", profile: "Quick", history: "ticket" });
  bad(WorkerTargetSchema, { kind: "send", workerId: "w-0" });
  bad(WorkerTargetSchema, { kind: "start", profile: "Quick", title: "" });
  bad(WorkerTargetSchema, { kind: "start", profile: "Quick", title: "x".repeat(121) });

  ok(TicketWorkerActivitySchema, "queued");
  ok(TicketWorkerActivitySchema, "running");
  bad(TicketWorkerActivitySchema, "waiting");
  ok(TicketWorkerActivitySchema, "idle");
  ok(TicketWorkerActivitySchema, "closed");
  bad(TicketWorkerActivitySchema, "reported");
  bad(TicketWorkerActivitySchema, "stopping");

  ok(TicketWorkerReplySchema, { entryId: 4 });
  ok(TicketWorkerReplySchema, { entryId: 4, summary: "Done" });
  bad(TicketWorkerReplySchema, { entryId: 0 });
  bad(TicketWorkerReplySchema, { entryId: 4, specVersion: 1 });

  ok(TicketWorkerSchema, worker());
  ok(
    TicketWorkerSchema,
    worker({
      closedAt: 50,
      activity: "closed",
      reply: { entryId: 8, summary: "Latest reply" },
    }),
  );
  bad(TicketWorkerSchema, worker({ status: "running" } as Partial<TicketWorker>));
  bad(TicketWorkerSchema, { ...worker(), round: 1 });
  bad(TicketWorkerSchema, { ...worker(), progress: "halfway" });
  bad(TicketWorkerSchema, worker({ title: "   " }));
  bad(TicketWorkerSchema, worker({ activity: "replied" as TicketWorker["activity"] }));

  ok(TicketSchema, ticket());
  ok(TicketSchema, ticket({ closedAt: 200 }));
  bad(TicketSchema, { ...ticket(), profile: "Deep" });
  bad(TicketSchema, { ...ticket(), title: "Old title", body: "Old body" });
  bad(TicketSchema, { ...ticket(), todos: [] });
  bad(TicketSchema, { ...ticket(), specVersion: 1 });
  bad(TicketSchema, { ...ticket(), revision: 0 });
  const { revision: _ticketRevision, ...withoutTicketRevision } = ticket();
  const { contentUpdatedAt: _ticketContentTime, ...withoutTicketContentTime } = ticket();
  bad(TicketSchema, withoutTicketRevision);
  bad(TicketSchema, withoutTicketContentTime);
  bad(TicketSchema, { ...ticket(), status: "open" });
  bad(TicketSchema, ticket({ activeTasks: -1 }));

  ok(TicketTextEditRequestSchema, { revision: 3, edits: [{ oldText: "old", newText: "" }] });
  ok(TicketTextEditRequestSchema, {
    revision: 3,
    edits: [{ oldText: "old", newText: "" }],
    guidance: [{ workerId: "w-3", message: "Use the home directory." }],
  });
  bad(TicketTextEditRequestSchema, { oldText: "old", newText: "" });
  bad(TicketTextEditRequestSchema, { revision: 3, edits: [{ oldText: "", newText: "new" }] });
  bad(TicketTextEditRequestSchema, { revision: 3, edits: [] });
  bad(TicketTextEditRequestSchema, { edits: [{ oldText: "a", newText: "b" }] });
  bad(TicketTextEditRequestSchema, {
    revision: 3,
    edits: [{ oldText: "a", newText: "b" }],
    guidance: [{ workerId: "w-3", message: "  " }],
  });
  bad(TicketTextEditRequestSchema, {
    expectedRevision: 3,
    edits: [{ oldText: "a", newText: "b" }],
  });

  ok(WorkerResultSchema, { editedPaths: ["src/a.ts"] });
  ok(WorkerResultSchema, { text: "Latest reply", editedPaths: [] });
  bad(WorkerResultSchema, { text: "Missing paths" });
  ok(WorkerTicketResponseSchema, { ticketId });
  ok(SendTicketResponseSchema, { ticket: ticket(), workerId: "w-3" });
  ok(TicketMentionsResponseSchema, { mentions: [], more: false });
});

test("TicketSummary and TicketMatch schemas keep their pinned fields", () => {
  const summary = {
    id: ticketId,
    title: "Overlap",
    revision: 3,
    contentUpdatedAt: 90,
    todoProgress: { total: 2, completed: 1 },
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 100,
  };
  ok(TicketSummarySchema, summary);
  ok(TicketSummarySchema, { ...summary, activity: "running", closedAt: 5 });
  ok(TicketSummarySchema, { ...summary, activity: "idle" });
  ok(TicketSummarySchema, { ...summary, runningWorkerCount: 0 });
  bad(TicketSummarySchema, { ...summary, runningWorkerCount: -1 });
  bad(TicketSummarySchema, { ...summary, runningWorkerCount: 1.5 });
  const { revision: _revision, ...withoutRevision } = summary;
  const { contentUpdatedAt: _contentUpdatedAt, ...withoutContentTime } = summary;
  bad(TicketSummarySchema, withoutRevision);
  bad(TicketSummarySchema, withoutContentTime);
  bad(TicketSummarySchema, { ...summary, revision: 0 });
  bad(TicketSummarySchema, { ...summary, revision: 1.5 });
  bad(TicketSummarySchema, { ...summary, activity: "failed" });
  bad(TicketSummarySchema, { ...summary, title: "" });
  bad(TicketSummarySchema, { ...summary, status: "open" });
  bad(TicketSummarySchema, { ...summary, specVersion: 1 });
  bad(TicketSummarySchema, { ...summary, todos: [] });
  bad(TicketSummarySchema, { ...summary, todoProgress: { total: -1, completed: 0 } });

  ok(TicketMatchSchema, { ticketId, where: "content", text: "Overlap" });
  ok(TicketMatchSchema, { ticketId, where: "question", text: "Proceed?" });
  ok(TicketMatchSchema, { ticketId, where: "worker", text: "Done", workerId: "w-3" });
  bad(TicketMatchSchema, { ticketId, where: "todo", text: "x" });
  bad(TicketMatchSchema, { ticketId, where: "delivery", text: "x" });
  bad(TicketMatchSchema, { ticketId, where: "requirements", text: "x" });
});

test("project counts and summaries drop blocked counts", () => {
  const state: ProjectState = {
    projectId,
    seq: 0,
    router: { activity: "idle" },
    counts: {
      totalTickets: 0,
      openTickets: 0,
      runningTickets: 0,
      pendingQuestions: 0,
      totalQuestions: 0,
    },
    tickets: [],
    questions: [],
  };
  ok(ProjectStateSchema, state);
  bad(ProjectStateSchema, {
    ...state,
    counts: { ...state.counts, blockedTickets: 0 },
  });
  const activity = {
    projectId,
    routerActivity: "idle",
    runningTicketCount: 0,
    pendingQuestionCount: 0,
  };
  ok(ProjectActivitySummarySchema, activity);
  bad(ProjectActivitySummarySchema, { ...activity, blockedTicketCount: 0 });
});

test("ticketTitle, isClosedTicket and ticketTodoProgress follow Markdown conventions", () => {
  assert.equal(ticketTitle("# First heading\n\n## Second\n"), "First heading");
  assert.equal(ticketTitle("Lead paragraph\n\n### Deep heading ###\n"), "Deep heading ###");
  assert.equal(ticketTitle("###### Six\n"), "Six");
  assert.equal(ticketTitle("\n\n  Plain first line  \nmore text\n"), "Plain first line");
  assert.equal(ticketTitle("  Plain first line  \n# Later heading\n"), "Later heading");
  assert.equal(ticketTitle("###NoSpace\n"), "NoSpace");
  assert.equal(ticketTitle("##   \nFallback line\n"), "Fallback line");
  assert.equal(ticketTitle("   \n\n"), "");
  assert.equal(ticketTitle(""), "");
  assert.equal(ticketTitle("###"), "");

  const long = `## ${"x".repeat(250)}`;
  assert.equal(ticketTitle(long).length, 200);
  const emojiTitle = `${"a".repeat(199)}😀bc`;
  const clipped = ticketTitle(emojiTitle);
  assert.equal(Array.from(clipped).length, 200);
  assert.ok(clipped.endsWith("😀"));
  assert.equal(/[\uD800-\uDBFF]$/.test(clipped), false);

  assert.equal(isClosedTicket({}), false);
  assert.equal(isClosedTicket({ closedAt: 0 }), true);
  assert.equal(isClosedTicket({ closedAt: 10 }), true);

  const progress = ticketTodoProgress(
    [
      "- [ ] open",
      "- [x] done",
      "- [X] done upper",
      "  * [ ] star",
      "+ [x] plus",
      "12. [ ] numbered",
      "- [] not a task",
      "- [y] not a task",
      "- [x]no trailing space",
      "inline - [x] not at line start",
    ].join("\n"),
  );
  assert.deepEqual(progress, { total: 6, completed: 3 });
});

test("summarizeTicket counts only running, open Workers on open Tickets", () => {
  const queued = worker({ activity: "queued" });
  const workers = [
    worker({ id: WorkerId.from(1), activity: "running" }),
    worker({ id: WorkerId.from(2), activity: "running" }),
    queued,
    worker({ id: WorkerId.from(4), activity: "running", closedAt: 50 }),
  ];
  const summary = summarizeTicket(ticket({ workers }));
  assert.equal(summary.runningWorkerCount, 2);
  ok(TicketSummarySchema, summary);
  for (const row of [
    summarizeTicket(ticket({ workers, closedAt: 60 })),
    summarizeTicket(ticket({ workers: [queued] })),
    summarizeTicket(ticket({ workers: [worker()], activeTasks: 1 }), { activity: "running" }),
    summarizeTicket(ticket()),
  ]) {
    assert.ok(!("runningWorkerCount" in row));
  }
});

test("summarizeTicket derives title, preview, todoProgress, activity and lastWorker", () => {
  const openTicket = ticket({
    content: "# Status\n\nPlain lead conclusion.\n\n- [ ] a\n- [x] b\n- [X] c",
    updatedAt: 500,
  });
  const untitled = summarizeTicket(ticket({ content: "" }));
  ok(TicketSummarySchema, untitled);
  assert.equal(untitled.title, "Untitled");
  assert.equal(untitled.preview, undefined);

  const open = summarizeTicket(openTicket);
  ok(TicketSummarySchema, open);
  assert.equal(open.title, "Status");
  assert.equal(open.preview, "Plain lead conclusion.");
  assert.equal(open.revision, 3);
  assert.equal(open.contentUpdatedAt, 90);
  assert.equal(open.updatedAt, 500);
  assert.equal(open.activity, undefined);
  assert.deepEqual(open.todoProgress, { total: 3, completed: 2 });
  assert.ok(!("profile" in open));

  const running = worker({ activity: "running", startedAt: 20 });
  const idleOpen = worker({ id: WorkerId.from(4), activity: "idle", startedAt: 15 });
  const closedRunning = worker({
    id: WorkerId.from(5),
    activity: "closed",
    closedAt: 30,
    startedAt: 25,
  });
  assert.equal(summarizeTicket(ticket({ workers: [idleOpen] })).activity, "idle");
  assert.equal(
    summarizeTicket(ticket({ workers: [worker({ activity: "queued" })] })).activity,
    "running",
  );
  assert.equal(
    summarizeTicket(ticket({ workers: [idleOpen, running, closedRunning] })).activity,
    "running",
  );
  assert.equal(summarizeTicket(openTicket, { activity: "idle" }).activity, "idle");

  const withReply = worker({
    activity: "idle",
    reply: { entryId: 9, summary: "Worker reply must not become summary" },
    startedAt: 30,
  });
  const olderReply = worker({
    id: WorkerId.from(4),
    activity: "idle",
    reply: { entryId: 3, summary: "Older" },
    startedAt: 5,
  });
  assert.equal(replySummary(withReply), "Worker reply must not become summary");
  const row = summarizeTicket(
    ticket({ content: "# Brief\n\nRouter conclusion.", workers: [olderReply, withReply, running] }),
  );
  assert.equal(row.preview, "Router conclusion.");
  assert.deepEqual(row.lastWorker, {
    workerId: withReply.id,
    title: withReply.title,
    text: "Worker reply must not become summary",
  });
  const override = summarizeTicket(ticket({ workers: [olderReply, withReply] }), {
    lastWorker: olderReply,
  });
  assert.equal(override.lastWorker?.workerId, olderReply.id);

  const failed = worker({ failure: { reason: "crashed", detail: "exit 1" } });
  assert.deepEqual(summarizeTicket(ticket({ workers: [failed] })).lastWorker?.failure, {
    reason: "crashed",
    detail: "exit 1",
  });

  const closed = summarizeTicket(ticket({ closedAt: 40, workers: [running] }), {
    activity: "running",
  });
  assert.equal(closed.closedAt, 40);
  assert.equal(closed.activity, undefined);
  assert.equal(ticketPreview("## Heading\n\nBody `code` text"), "Body code text");
  assert.equal(
    ticketPreview(
      "```\n- [x] example\n\n# Fake\n```\n\n> quoted\n\n[only](https://example.com)\n\nReal **conclusion**.",
    ),
    "Real conclusion.",
  );
  assert.equal(ticketPreview("# Only title\n\n## Section\n\n```\ncode\n```\n"), undefined);
});

const question = (text: string): RouterQuestion => ({
  id: QuestionId.from(1),
  ticketId,
  items: [{ question: text }],
  status: "pending",
  createdAt: 1,
  updatedAt: 1,
});

test("ticketSearchText and searchTicketRows match content, questions and workers", () => {
  const target = ticket({ content: "# Caching design\n\nUse a Redis cache for sessions." });
  const other = ticket({
    id: TicketId.from(2),
    content: "# Billing\n\nInvoices only.",
    updatedAt: 200,
  });
  const passages = (t: Ticket) =>
    ticketSearchText(
      t,
      [{ id: WorkerId.from(3), title: "Cache benchmark", summary: "Measured redis latency" }],
      t.id === target.id ? [question("Should Redis be clustered?")] : [],
    );
  const contentPassages = passages(target).filter((p) => p.where === "content");
  assert.deepEqual(contentPassages, [{ where: "content", text: target.content }]);

  const byContent = searchTicketRows([other, target], "redis sessions", passages);
  assert.equal(byContent.length, 1);
  assert.equal(byContent[0]?.ticket.id, target.id);
  assert.equal(byContent[0]?.match?.where, "content");
  assert.equal(byContent[0]?.match?.ticketId, target.id);
  assert.ok(byContent[0]?.match?.text);

  const byTitle = searchTicketRows([other, target], "caching", passages);
  assert.equal(byTitle[0]?.ticket.id, target.id);
  assert.equal(byTitle[0]?.match, undefined);

  const byQuestion = searchTicketRows([other, target], "clustered", passages);
  assert.equal(byQuestion[0]?.match?.where, "question");

  const byWorker = searchTicketRows([other, target], "benchmark", passages);
  assert.equal(byWorker[0]?.match?.where, "worker");
  assert.equal(byWorker[0]?.match?.workerId, "w-3");

  assert.deepEqual(searchTicketRows([other, target], "t-17", passages)[0]?.ticket.id, target.id);
  assert.deepEqual(searchTicketRows([other, target], "missing", passages), []);
});

const emptyState: ProjectState = {
  projectId,
  seq: 0,
  router: { activity: "idle" },
  counts: {
    totalTickets: 0,
    openTickets: 0,
    runningTickets: 0,
    pendingQuestions: 0,
    totalQuestions: 0,
  },
  tickets: [],
  questions: [],
};

test("project state snapshots carry authoritative summaries and counts", () => {
  const row = summarizeTicket(ticket({ workers: [worker()] }));
  const state: ProjectState = {
    ...emptyState,
    counts: { ...emptyState.counts, totalTickets: 1, openTickets: 1 },
    tickets: [row],
  };
  ok(ProjectStateSchema, state);
  bad(ProjectStateSchema, { ...state, tickets: [{ id: row.id }] });
});

test("annotations drop specVersion and independent-check markers", () => {
  const anchor = { kind: "ticket", ticketId, title: "Overlap" } as const;
  assert.equal(isAnnotation({ source: anchor, excerpt: "quote" }), true);
  assert.equal(isAnnotation({ source: { ...anchor, specVersion: 1 }, excerpt: "quote" }), false);
  assert.equal(isAnnotation({ source: { ...anchor, todoId: "todo-1" }, excerpt: "quote" }), false);
  assert.equal(isAnnotation({ source: { kind: "report", ticketId, workerId: "w-1" } }), false);
  assert.equal(isAnnotation({ source: { kind: "delivery", ticketId, revision: 1 } }), false);

  const block = annotationBlock([{ source: anchor, excerpt: "quote" }]);
  assert.deepEqual(splitAnnotations(`${block}\nBody`).annotations, [
    { source: anchor, excerpt: "quote" },
  ]);
});

test("ticket HTTP client uses pinned routes and bodies without legacy methods", async () => {
  type Call = {
    method: string;
    url: string;
    body: string | undefined;
    contentType: string | null;
    signal: AbortSignal | null | undefined;
  };
  const calls: Call[] = [];
  const closedTicket = ticket({ closedAt: 500 });
  const client = createEeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    fetch: async (input, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      calls.push({
        method,
        url: String(input),
        body: init?.body === undefined ? undefined : String(init.body),
        contentType: headers.get("content-type"),
        signal: init?.signal,
      });
      if (method === "DELETE") return Response.json({ ok: true, id: ticketId });
      if (urlQueryOnly(String(input)))
        return Response.json({ tickets: [], matches: [], more: false });
      const isCloseRoute = String(input).endsWith("/close");
      if (String(input).endsWith("/result"))
        return Response.json({ text: "Result text", editedPaths: ["a.ts"] });
      if (isCloseRoute && String(input).includes("/workers/"))
        return Response.json({ closed: true, ticket: closedTicket });
      return Response.json({ ticket: isCloseRoute ? closedTicket : ticket() });
    },
  });

  function urlQueryOnly(url: string) {
    return new URL(url).search.length > 0;
  }

  assert.equal("stopTicket" in client, false);
  assert.equal("setTicketAside" in client, false);
  assert.equal("editTicket" in client, false);
  assert.equal("closeTicketCascade" in client, false);
  assert.equal("listTicketEvents" in client, false);

  const base = `http://127.0.0.1:4173/api/projects/${projectId}/tickets/${ticketId}`;
  const { signal } = new AbortController();

  await client.getTicket(projectId, ticketId);
  assert.deepEqual(calls.at(-1), {
    method: "GET",
    url: base,
    body: undefined,
    contentType: null,
    signal: undefined,
  });

  await client.searchTickets(projectId, { q: "redis", limit: 5 }, signal);
  assert.equal(calls.at(-1)?.method, "GET");
  assert.equal(
    calls.at(-1)?.url,
    `http://127.0.0.1:4173/api/projects/${projectId}/tickets?q=redis&limit=5`,
  );
  assert.equal(calls.at(-1)?.signal, signal);

  assert.deepEqual(
    await client.openTicket(projectId, ticketId, { revision: 3, requestId: "open-1" }, signal),
    { ticket: ticket() },
  );
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    url: `${base}/open`,
    body: JSON.stringify({ revision: 3, requestId: "open-1" }),
    contentType: "application/json",
    signal,
  });

  const closed = await client.closeTicket(
    projectId,
    ticketId,
    { revision: 4, requestId: "close-1" },
    signal,
  );
  assert.equal(closed.ticket.closedAt, 500);
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    url: `${base}/close`,
    body: JSON.stringify({ revision: 4, requestId: "close-1" }),
    contentType: "application/json",
    signal,
  });

  await client.closeWorker(projectId, ticketId, WorkerId.from(3), { signal });
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    url: `${base}/workers/w-3/close`,
    body: "{}",
    contentType: "application/json",
    signal,
  });
  await client.closeWorker(projectId, ticketId, WorkerId.from(3), { stopTasks: true });
  assert.equal(calls.at(-1)?.body, JSON.stringify({ stopTasks: true }));

  assert.deepEqual(await client.getWorkerResult(projectId, ticketId, WorkerId.from(3), signal), {
    text: "Result text",
    editedPaths: ["a.ts"],
  });
  assert.equal(calls.at(-1)?.url, `${base}/workers/w-3/result`);
  assert.equal(calls.at(-1)?.method, "GET");
  assert.equal(calls.at(-1)?.signal, signal);

  assert.deepEqual(
    await client.deleteTicket(projectId, ticketId, { revision: 5, requestId: "del-1" }, signal),
    {
      ok: true,
      id: ticketId,
    },
  );
  assert.deepEqual(calls.at(-1), {
    method: "DELETE",
    url: base,
    body: JSON.stringify({ revision: 5, requestId: "del-1" }),
    contentType: "application/json",
    signal,
  });

  await client.deleteTicket(projectId, ticketId, { revision: 5, requestId: "del-2" });
  assert.equal(calls.at(-1)?.body, JSON.stringify({ revision: 5, requestId: "del-2" }));
  assert.equal(calls.at(-1)?.signal, undefined);
});

test("TicketMutationRequestSchema requires a positive revision and safe requestId", () => {
  ok(TicketMutationRequestSchema, { revision: 1, requestId: "a-1.2:3" });
  for (const value of [
    {},
    { revision: 0, requestId: "ok" },
    { revision: 1.5, requestId: "ok" },
    { revision: 1 },
    { revision: 1, requestId: "" },
    { revision: 1, requestId: "has space" },
    { revision: 1, requestId: "x".repeat(129) },
  ]) {
    bad(TicketMutationRequestSchema, value);
  }
});

test("only explicit HTTP addresses become links, without the Markdown around them", () => {
  assert.equal(firstHttpUrl("javascript:alert(1)"), undefined);
  assert.equal(firstHttpUrl("file:///tmp/result.html"), undefined);
  assert.equal(firstHttpUrl("not a URL"), undefined);
  assert.equal(firstHttpUrl("[Preview](https://example.com/demo)."), "https://example.com/demo");
  assert.equal(firstHttpUrl("See <http://localhost:3000>."), "http://localhost:3000/");
  assert.equal(firstHttpUrl("https://example.com/ready，然后继续"), "https://example.com/ready");
});

test("CloseWorkerResponseSchema is a closed discriminated union and rejects closed:false without reason", () => {
  const ticket = {
    id: TicketId.from(1),
    content: "# T",
    revision: 1,
    contentUpdatedAt: 1,
    workers: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  assert.equal(validateWithSchema(CloseWorkerResponseSchema, { closed: true, ticket }).ok, true);
  assert.equal(
    validateWithSchema(CloseWorkerResponseSchema, {
      closed: false,
      reason: "background_tasks_active",
      tasks: [{ id: BackgroundTaskId.from(1), status: "running", command: "echo hi" }],
      ticket,
    }).ok,
    true,
  );
  assert.equal(validateWithSchema(CloseWorkerResponseSchema, { closed: false, ticket }).ok, false);
  assert.equal(
    validateWithSchema(CloseWorkerResponseSchema, {
      closed: false,
      reason: "other",
      tasks: [],
      ticket,
    }).ok,
    false,
  );
});
