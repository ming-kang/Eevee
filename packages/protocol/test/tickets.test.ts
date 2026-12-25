import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { createEeveeClient } from "../src/client.ts";
import type { RouterQuestion } from "../src/index.ts";
import {
  ASSIGNMENT_HEADING,
  annotationBlock,
  applyProjectChange,
  BackgroundTaskId,
  CloseWorkerResponseSchema,
  firstHttpUrl,
  isAnnotation,
  isClosedTicket,
  ProjectActivitySummarySchema,
  type ProjectChange,
  ProjectId,
  type ProjectState,
  ProjectStateSchema,
  QuestionId,
  ROUTER_MESSAGE_PREFIX,
  replySummary,
  routerInputText,
  SendTicketResponseSchema,
  SPEC_CHANGED_NOTE,
  searchTicketRows,
  splitAnnotations,
  stripRouterInputFraming,
  summarizeTicket,
  type Ticket,
  TicketEventSchema,
  TicketId,
  TicketMatchSchema,
  TicketMentionsResponseSchema,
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
    workers: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 100,
    ...overrides,
  };
}

test("Worker targets drop history and Worker records use activity, closedAt and reply", () => {
  ok(WorkerTargetSchema, { kind: "start", title: "Input", profile: "Balanced" });
  ok(WorkerTargetSchema, { kind: "start", title: "x" });
  ok(WorkerTargetSchema, { kind: "send", workerId: "w-2" });
  bad(WorkerTargetSchema, { kind: "start", title: "Input", history: "own" });
  bad(WorkerTargetSchema, { kind: "start", title: "Input", history: "ticket" });
  bad(WorkerTargetSchema, { kind: "send", workerId: "w-0" });
  bad(WorkerTargetSchema, { kind: "start", title: "" });
  bad(WorkerTargetSchema, { kind: "start", title: "x".repeat(121) });

  ok(TicketWorkerActivitySchema, "running");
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
  ok(TicketSchema, ticket({ closedAt: 200, profile: "Deep" }));
  bad(TicketSchema, { ...ticket(), title: "Old title", body: "Old body" });
  bad(TicketSchema, { ...ticket(), todos: [] });
  bad(TicketSchema, { ...ticket(), specVersion: 1 });
  bad(TicketSchema, { ...ticket(), revision: 1 });
  bad(TicketSchema, { ...ticket(), status: "open" });
  bad(TicketSchema, ticket({ activeTasks: -1 }));

  ok(TicketTextEditRequestSchema, { oldText: "old", newText: "" });
  bad(TicketTextEditRequestSchema, { oldText: "", newText: "new" });
  bad(TicketTextEditRequestSchema, { newText: "new" });
  bad(TicketTextEditRequestSchema, { oldText: "a", newText: "b", expectedRevision: 1 });

  ok(WorkerResultSchema, { editedPaths: ["src/a.ts"] });
  ok(WorkerResultSchema, { text: "Latest reply", editedPaths: [] });
  bad(WorkerResultSchema, { text: "Missing paths" });
  ok(WorkerTicketResponseSchema, { ticketId });
  ok(SendTicketResponseSchema, { ticket: ticket(), workerId: "w-3" });
  ok(TicketMentionsResponseSchema, { mentions: [], more: false });
});

test("TicketSummary and TicketEvent schemas match the pinned v2 union and fields", () => {
  const summary = {
    id: ticketId,
    title: "Overlap",
    todoProgress: { total: 2, completed: 1 },
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 100,
  };
  ok(TicketSummarySchema, summary);
  ok(TicketSummarySchema, { ...summary, activity: "running", closedAt: 5 });
  ok(TicketSummarySchema, { ...summary, activity: "idle" });
  bad(TicketSummarySchema, { ...summary, activity: "failed" });
  bad(TicketSummarySchema, { ...summary, title: "" });
  bad(TicketSummarySchema, { ...summary, status: "open" });
  bad(TicketSummarySchema, { ...summary, specVersion: 1 });
  bad(TicketSummarySchema, { ...summary, todos: [] });
  bad(TicketSummarySchema, { ...summary, todoProgress: { total: -1, completed: 0 } });

  const base = { seq: 1, at: 2 };
  const events = [
    { ...base, type: "ticket.created", data: {} },
    { ...base, type: "ticket.edited", data: {} },
    { ...base, type: "ticket.closed", data: { by: "user" } },
    { ...base, type: "ticket.opened", data: { by: "router" } },
    { ...base, workerId: "w-3", type: "run.assigned", data: { title: "Input" } },
    { ...base, workerId: "w-3", type: "run.queued", data: { position: 1 } },
    { ...base, workerId: "w-3", type: "run.started", data: {} },
    { ...base, workerId: "w-3", type: "run.steered", data: { preview: "focus" } },
    { ...base, workerId: "w-3", type: "run.waiting", data: {} },
    { ...base, workerId: "w-3", type: "run.ended", data: { outcome: "replied", entryId: 4 } },
    { ...base, workerId: "w-3", type: "worker.closed", data: { by: "router" } },
    { ...base, type: "task.started", data: { taskId: "task-1", command: "npm test" } },
    { ...base, type: "task.ended", data: { taskId: "task-1", status: "completed", exitCode: 0 } },
    { ...base, type: "question.created", data: {} },
    { ...base, type: "question.resolved", data: { how: "answered" } },
  ];
  for (const event of events) ok(TicketEventSchema, event);

  for (const type of [
    "ticket.status",
    "progress.set",
    "todo.checked",
    "report.described",
    "run.stopping",
  ]) {
    bad(TicketEventSchema, { ...base, type, data: {} });
  }
  bad(TicketEventSchema, {
    ...base,
    type: "run.ended",
    data: { outcome: "stopped", blocked: true },
  });
  bad(TicketEventSchema, { ...base, type: "ticket.closed", data: { by: "system" } });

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

test("summarizeTicket derives title, preview, todoProgress, activity and lastWorker", () => {
  const openTicket = ticket({
    content: "Plain lead\n\n- [ ] a\n- [x] b\n- [X] c",
    profile: "Fast",
  });
  const untitled = summarizeTicket(ticket({ content: "" }));
  ok(TicketSummarySchema, untitled);
  assert.equal(untitled.title, "Untitled");
  assert.equal(untitled.preview, undefined);

  const open = summarizeTicket(openTicket);
  ok(TicketSummarySchema, open);
  assert.equal(open.title, "Plain lead");
  assert.equal(open.activity, undefined);
  assert.deepEqual(open.todoProgress, { total: 3, completed: 2 });
  assert.equal(open.profile, "Fast");
  assert.ok(open.preview?.startsWith("Plain lead"));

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
    summarizeTicket(ticket({ workers: [idleOpen, running, closedRunning] })).activity,
    "running",
  );
  assert.equal(summarizeTicket(openTicket, { activity: "idle" }).activity, "idle");

  const withReply = worker({
    activity: "idle",
    reply: { entryId: 9, summary: "Checked **all** paths" },
    startedAt: 30,
  });
  const olderReply = worker({
    id: WorkerId.from(4),
    activity: "idle",
    reply: { entryId: 3, summary: "Older" },
    startedAt: 5,
  });
  assert.equal(replySummary(withReply), "Checked **all** paths");
  const row = summarizeTicket(ticket({ workers: [olderReply, withReply, running] }));
  assert.deepEqual(row.lastWorker, {
    workerId: withReply.id,
    title: withReply.title,
    text: "Checked **all** paths",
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
  assert.equal(ticketPreview("## Heading\n\nBody `code` text"), "Heading: Body code text");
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

test("commit patches replace authoritative summaries and project counts", () => {
  const row = summarizeTicket(ticket({ workers: [worker()] }));
  const change: ProjectChange = {
    previousSeq: 0,
    seq: 1,
    counts: { ...emptyState.counts, totalTickets: 1, openTickets: 1 },
    tickets: [row],
    removedTicketIds: [],
    questions: [],
    timelines: [row.id],
    routerTasks: false,
  };
  const next = applyProjectChange(emptyState, change);
  assert.deepEqual(next.tickets, [row]);
  assert.equal(next.counts.totalTickets, 1);
  assert.throws(() => applyProjectChange(next, change));
  const removed = applyProjectChange(next, {
    ...change,
    previousSeq: 1,
    seq: 2,
    counts: undefined,
    tickets: [],
    removedTicketIds: [row.id],
  });
  assert.deepEqual(removed.tickets, []);
  assert.equal(removed.counts.totalTickets, 1);
});

test("annotations and router framing drop specVersion and independent-check markers", () => {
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

  const brief = '<ticket title="Overlap">\nMarkdown body\n</ticket>\n\n';
  const input = `${ROUTER_MESSAGE_PREFIX}${SPEC_CHANGED_NOTE}\n\n${brief}${ASSIGNMENT_HEADING}Check links.`;
  assert.equal(stripRouterInputFraming(input), `${brief}Check links.`);
  assert.equal(routerInputText(input), "Check links.");
  assert.ok(!SPEC_CHANGED_NOTE.includes("ticket read"));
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
      if (
        (isCloseRoute && String(input).includes("/workers/")) ||
        String(input).endsWith("/close-cascade")
      )
        return Response.json({ closed: true, ticket: closedTicket });
      return Response.json({ ticket: isCloseRoute ? closedTicket : ticket() });
    },
  });

  function urlQueryOnly(url: string) {
    return new URL(url).search.length > 0;
  }

  assert.equal("stopTicket" in client, false);
  assert.equal("setTicketAside" in client, false);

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

  assert.deepEqual(await client.openTicket(projectId, ticketId, signal), { ticket: ticket() });
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    url: `${base}/open`,
    body: "{}",
    contentType: "application/json",
    signal,
  });

  const closed = await client.closeTicket(projectId, ticketId, signal);
  assert.equal(closed.ticket.closedAt, 500);
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    url: `${base}/close`,
    body: "{}",
    contentType: "application/json",
    signal,
  });

  const edit = { oldText: "first", newText: "updated" };
  await client.editTicket(projectId, ticketId, edit, signal);
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    url: `${base}/edit`,
    body: JSON.stringify(edit),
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

  await client.closeTicketCascade(projectId, ticketId, { stopTasks: true, signal });
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    url: `${base}/close-cascade`,
    body: JSON.stringify({ stopTasks: true }),
    contentType: "application/json",
    signal,
  });

  assert.deepEqual(await client.deleteTicket(projectId, ticketId, signal), {
    ok: true,
    id: ticketId,
  });
  assert.deepEqual(calls.at(-1), {
    method: "DELETE",
    url: base,
    body: undefined,
    contentType: null,
    signal,
  });

  await client.deleteTicket(projectId, ticketId);
  assert.equal(calls.at(-1)?.body, undefined);
  assert.equal(calls.at(-1)?.signal, undefined);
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
