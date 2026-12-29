import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type ProjectHistoryPage,
  type ProjectState,
  QuestionId,
  type ResolveProjectFileResponse,
  type RouterQuestion,
  summarizeTicket,
  type Ticket,
  TicketId,
  type TicketSummary,
  WorkerId,
} from "@eevee/protocol";
import { type Translate, translate } from "./i18n-core.ts";
import {
  applyFetchedQuestion,
  applyFetchedTicket,
  applyMissingTicket,
  applyProjectHistoryPage,
  applyProjectSnapshot,
  createInFlightMap,
  createProjectFeedModel,
  createTicketWatch,
  eventTime,
  historyCursorOf,
  projectQueryRevision,
  RECENT_TASK_MS,
  relativeTime,
  routerTaskIndicator,
  routerTaskIndicatorLabel,
  selectProjectState,
} from "./project-events-core.ts";
import { resolveSource } from "./source-resolver.ts";
import { projectA } from "./test-projects.ts";
import { ticketUsageStale } from "./ticket-usage-core.ts";
import {
  appendTaskOutput,
  isActiveTask,
  isFailedTask,
  isOutputFinished,
  lastOutputLine,
  orderTasks,
  replaceTaskList,
  splitOutputLinks,
  taskElapsed,
  updateTaskList,
} from "./worker-tasks-core.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

const TICKET = TicketId.from(1);
const OTHER_TICKET = TicketId.from(2);
const baseTicket: TicketSummary = {
  id: TICKET,
  title: "Fix login",
  revision: 1,
  contentUpdatedAt: 1,
  todoProgress: { total: 0, completed: 0 },
  activeTasks: 0,
  failedTasks: 0,
  createdAt: 1,
  updatedAt: 1,
};
const base: ProjectState = {
  projectId: projectA,
  seq: 4,
  router: { activity: "idle" },
  counts: {
    runningTickets: 1,
    totalTickets: 1,
    pendingQuestions: 0,
    totalQuestions: 0,
    openTickets: 1,
  },
  tickets: [baseTicket],
  questions: [],
};

test("live snapshots replace state directly, including reconnect snapshots", () => {
  let model = createProjectFeedModel();
  assert.equal(selectProjectState(model), undefined);

  const first = { ...base, seq: 1 };
  model = applyProjectSnapshot(model, first);
  assert.equal(model.live, first);
  assert.deepEqual(selectProjectState(model), { ...first, reconnects: 0 });
  assert.equal(selectProjectState(model)?.tickets[0], baseTicket);

  const updated: ProjectState = {
    ...base,
    seq: 2,
    tickets: [{ ...baseTicket, title: "Live title", updatedAt: 99 }],
    router: { activity: "running" },
  };
  model = applyProjectSnapshot(model, updated);
  assert.equal(selectProjectState(model)?.tickets[0]?.title, "Live title");
  assert.equal(selectProjectState(model)?.router.activity, "running");

  const reconnected: ProjectState = { ...base, seq: 50, tickets: [] };
  model = applyProjectSnapshot(model, reconnected);
  assert.equal(model.live, reconnected);
  assert.deepEqual(selectProjectState(model), { ...reconnected, reconnects: 0 });
  assert.deepEqual(selectProjectState(model)?.tickets, []);
});

test("coalesced snapshots refresh only the affected Ticket or task list even when summaries look identical", () => {
  const state = (seq: number, other: number, routerTasks: number) => ({
    ...base,
    seq,
    reconnects: 0,
    tickets: [baseTicket, { ...baseTicket, id: OTHER_TICKET }],
    revisions: { tickets: { [TICKET]: 1, [OTHER_TICKET]: other }, routerTasks },
  });
  const initial = state(4, 2, 0);
  const worker = state(9, 6, 0);
  const task = state(15, 6, 12);
  const key = projectQueryRevision;
  assert.equal(key(undefined, "router", 0), key(initial, "router", 0));
  assert.equal(key(initial, TICKET, 0), key(worker, TICKET, 0));
  assert.notEqual(key(initial, OTHER_TICKET, 0), key(worker, OTHER_TICKET, 0));
  assert.equal(key(initial, "router", 0), key(worker, "router", 0));
  assert.equal(key(worker, OTHER_TICKET, 0), key(task, OTHER_TICKET, 0));
  assert.notEqual(key(worker, "router", 0), key(task, "router", 0));
  assert.notEqual(key(task, "router", 0), key(task, "router", 1));
});

test("a reconnect refreshes Router tasks and live and historical Worker details, not just live summaries", () => {
  const first = applyProjectSnapshot(createProjectFeedModel(), base, true);
  const history = applyFetchedTicket(first, { ...baseTicket, id: OTHER_TICKET, closedAt: 4 });
  const before = selectProjectState(history);
  const next = selectProjectState(applyProjectSnapshot(history, { ...base, seq: 5 }, true));
  for (const scope of [TICKET, OTHER_TICKET, "router"] as const) {
    assert.notEqual(projectQueryRevision(before, scope, 0), projectQueryRevision(next, scope, 0));
  }
});

test("ticket usage refreshes when running tickets settle or vanish, not on unrelated changes", () => {
  const running = new Map<TicketId, number>();
  const stateWith = (activity?: "running" | "idle", extra: TicketSummary[] = []): ProjectState => ({
    ...base,
    tickets: [{ ...baseTicket, ...(activity ? { activity } : {}) }, ...extra],
  });

  assert.equal(ticketUsageStale(stateWith("running"), running), true);
  assert.equal(ticketUsageStale(stateWith("running"), running), false);
  assert.equal(ticketUsageStale(stateWith("idle"), running), true);
  assert.equal(ticketUsageStale(stateWith("idle"), running), false);
  assert.equal(ticketUsageStale(stateWith("running"), running), false);
  assert.equal(
    ticketUsageStale(
      stateWith("idle", [{ ...baseTicket, id: OTHER_TICKET, activity: "running" }]),
      running,
    ),
    true,
  );
  assert.equal(ticketUsageStale(stateWith("idle"), running), true);
  assert.equal(ticketUsageStale(undefined, running), false);
});

test("router header task indicator counts active tasks and only recent failures", () => {
  const now = 1_000_000;
  const running = { status: "running", startedAt: 1 } as const;
  const stopping = { status: "stopping", startedAt: 2 } as const;
  const failedNow = { status: "failed", startedAt: 10, endedAt: now - 10_000 } as const;
  const timedOut = { status: "timed_out", startedAt: 10, endedAt: now - 20_000 } as const;
  const interrupted = { status: "interrupted", startedAt: now - 30_000 } as const;
  const boundaryFailure = {
    status: "failed",
    startedAt: 10,
    endedAt: now - RECENT_TASK_MS,
  } as const;
  const oldFailure = {
    status: "failed",
    startedAt: 10,
    endedAt: now - RECENT_TASK_MS - 1,
  } as const;
  const cancelled = { status: "cancelled", startedAt: 10, endedAt: now - 5 } as const;
  const completed = { status: "completed", startedAt: 10, endedAt: now - 5 } as const;

  assert.deepEqual(routerTaskIndicator([], now), {
    activeCount: 0,
    recentFailedCount: 0,
    tone: "idle",
  });
  assert.deepEqual(routerTaskIndicator([completed, cancelled, boundaryFailure, oldFailure], now), {
    activeCount: 0,
    recentFailedCount: 0,
    tone: "idle",
  });
  assert.deepEqual(routerTaskIndicator([failedNow, timedOut, interrupted], now), {
    activeCount: 0,
    recentFailedCount: 3,
    tone: "failed",
  });
  assert.deepEqual(routerTaskIndicator([running, stopping, failedNow, oldFailure], now), {
    activeCount: 2,
    recentFailedCount: 1,
    tone: "running",
  });
});

test("router header task labels name the count without extra prose", () => {
  const en: Translate = (key, params) => translate("en", key, params);
  const zh: Translate = (key, params) => translate("zh-CN", key, params);
  assert.equal(
    routerTaskIndicatorLabel({ activeCount: 0, recentFailedCount: 0, tone: "idle" }, en),
    "Background tasks",
  );
  assert.equal(
    routerTaskIndicatorLabel({ activeCount: 0, recentFailedCount: 0, tone: "idle" }, zh),
    "后台任务",
  );
  assert.equal(
    routerTaskIndicatorLabel({ activeCount: 2, recentFailedCount: 1, tone: "running" }, en),
    "Background tasks · 2 running",
  );
  assert.equal(
    routerTaskIndicatorLabel({ activeCount: 2, recentFailedCount: 1, tone: "running" }, zh),
    "后台任务 · 2 项运行中",
  );
  assert.equal(
    routerTaskIndicatorLabel({ activeCount: 0, recentFailedCount: 1, tone: "failed" }, en),
    "Background tasks · 1 failed",
  );
  assert.equal(
    routerTaskIndicatorLabel({ activeCount: 0, recentFailedCount: 1, tone: "failed" }, zh),
    "后台任务 · 1 项失败",
  );
});

test("times read as ages for a week, then as dates that name other years", () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  const age = (at: number, locale = "en") => relativeTime(at, now, locale);
  assert.equal(age(now - 5000), "now");
  assert.equal(age(now - 5000, "zh-CN"), "刚刚");
  assert.equal(age(now - 5 * 3_600_000), "5 hr. ago");
  assert.equal(age(now - 26 * 3_600_000), "yesterday");
  assert.equal(age(new Date(2026, 10, 2).getTime()), "Nov 2");
  assert.equal(age(new Date(2025, 10, 2).getTime()), "Nov 2, 2025");
});

test("event times show the clock, with the date once the day has passed", () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  assert.equal(eventTime(new Date(2026, 11, 12, 9, 5).getTime(), now, "zh-CN"), "09:05");
  assert.equal(eventTime(new Date(2026, 11, 11, 23, 5).getTime(), now, "zh-CN"), "12月11日 23:05");
});

test("worker tasks: timers, bounded tail, active-first time ordering, and refresh never un-ends", () => {
  const task = {
    id: BackgroundTaskId.from(6),
    command: "echo ok",
    startedAt: 1000,
    status: "running",
  } as const;
  assert.equal(isActiveTask(task), true);
  assert.equal(isActiveTask({ ...task, status: "cancelled" }), false);
  assert.equal(taskElapsed(task, 65_000), "01:04");
  assert.equal(taskElapsed({ ...task, status: "completed", endedAt: 1_300 }, 65_000), "00:00");
  assert.equal(appendTaskOutput("abcdef", "gh", 4), "efgh");
  const make = (
    command: string,
    status: BackgroundTaskRecord["status"],
    startedAt: number,
  ): BackgroundTaskRecord => ({
    id: BackgroundTaskId.from(startedAt + 1),
    command,
    status,
    startedAt,
  });
  assert.deepEqual(
    orderTasks([
      make("done", "completed", 1),
      make("running", "running", 2),
      make("timeout", "timed_out", 0),
    ]).map(({ command }) => command),
    ["running", "done", "timeout"],
  );
  assert.equal(isFailedTask({ status: "interrupted" }), true);
  const ended = {
    id: BackgroundTaskId.from(5),
    command: "x",
    status: "completed",
    startedAt: 1,
    endedAt: 2,
  } as const;
  const stale = {
    id: BackgroundTaskId.from(5),
    command: "x",
    status: "running",
    startedAt: 1,
  } as const;
  assert.deepEqual(replaceTaskList([ended], [stale]), [ended]);
  assert.deepEqual(replaceTaskList([ended], []), []);
  assert.deepEqual(updateTaskList([ended], stale), [ended]);
  const running = {
    id: BackgroundTaskId.from(5),
    command: "x",
    status: "running",
    startedAt: 1,
  } as const;
  assert.deepEqual(updateTaskList([running], ended), [ended]);
});

test("an evicted task-1 update cannot change task-10", () => {
  const visible = {
    id: BackgroundTaskId.from(10),
    command: "sleep",
    status: "running" as const,
    startedAt: 1,
  };
  const tasks = [visible];
  assert.equal(
    updateTaskList(tasks, { ...visible, id: BackgroundTaskId.from(1), status: "cancelled" }),
    tasks,
  );
});

test("task output resumes after the Engine shuts down but stops when the task ends", () => {
  assert.equal(isOutputFinished({ reason: "closed" }), false);
  assert.equal(isOutputFinished({ reason: "completed" }), true);
  assert.equal(isOutputFinished({ reason: "terminal" }), true);
  assert.equal(isOutputFinished({ reason: "failed" }), true);
});

test("running task rows show the last non-empty output line", () => {
  assert.equal(lastOutputLine("line-one\nlast-line\n\n"), "last-line");
  assert.equal(lastOutputLine("building\r 40%\r 80%  "), "80%");
  assert.equal(lastOutputLine("x".repeat(300)).startsWith("…"), true);
});

test("loadMore history pages and local cursors survive later live snapshots with live rows winning", () => {
  const olderId = TicketId.from(2);
  const older: TicketSummary = {
    ...baseTicket,
    id: olderId,
    title: "Old ticket",
    closedAt: 50,
    updatedAt: 50,
  };
  const initial: ProjectState = { ...base, seq: 1, history: { tickets: 200 } };
  let model = applyProjectSnapshot(createProjectFeedModel(), initial);
  assert.equal(historyCursorOf(model), initial.history);

  const page: ProjectHistoryPage = { tickets: [older], history: { tickets: 150 } };
  model = applyProjectHistoryPage(model, page);
  assert.equal(historyCursorOf(model)?.tickets, 150);
  assert.deepEqual(
    selectProjectState(model)?.tickets.map(({ id }) => id),
    [TICKET, olderId],
  );

  const livePageRowUpdate: ProjectState = {
    ...base,
    seq: 2,
    history: { tickets: 195 },
    tickets: [{ ...baseTicket, title: "Fresh live ticket", updatedAt: 300 }],
  };
  model = applyProjectSnapshot(model, livePageRowUpdate);
  const merged = selectProjectState(model);
  assert.deepEqual(
    merged?.tickets.map((row) => [row.id, row.title]),
    [
      [TICKET, "Fresh live ticket"],
      [olderId, "Old ticket"],
    ],
  );
  assert.deepEqual(merged?.history, { tickets: 150 });

  model = applyProjectHistoryPage(model, { tickets: [] });
  assert.equal(selectProjectState(model)?.history, undefined);
  assert.equal(
    selectProjectState(model)?.tickets.some(({ id }) => id === olderId),
    true,
  );
});

const displaced = { ...baseTicket, id: OTHER_TICKET, closedAt: 20 };
const historical = { ...baseTicket, id: TicketId.from(3), closedAt: 10 };
const newlyClosed = { ...baseTicket, closedAt: 30 };
const windowBeforeClose: ProjectState = {
  ...base,
  counts: { ...base.counts, totalTickets: 3 },
  tickets: [baseTicket, displaced],
  history: { tickets: 1 },
};
const windowAfterClose: ProjectState = {
  ...windowBeforeClose,
  counts: { ...windowBeforeClose.counts, openTickets: 0 },
  tickets: [newlyClosed],
  history: { tickets: 2 },
};

function loadedWindow() {
  const model = applyProjectSnapshot(createProjectFeedModel(), windowBeforeClose);
  return applyProjectHistoryPage(model, { tickets: [historical] });
}

test("closing a ticket after consuming history keeps the displaced closed summary accessible", () => {
  const moved = applyProjectSnapshot(loadedWindow(), windowAfterClose);
  assert.equal(moved.extraTickets.get(displaced.id), displaced);
  assert.equal(historyCursorOf(moved), undefined);
  assert.deepEqual(selectProjectState(moved)?.tickets, [newlyClosed, historical, displaced]);
});

test("a fetched ticket also preserves the window edge, without duplicating overlapping history", () => {
  const first = applyProjectSnapshot(createProjectFeedModel(), windowBeforeClose);
  const moved = applyProjectSnapshot(applyFetchedTicket(first, historical), windowAfterClose);
  assert.equal(moved.extraTickets.get(displaced.id), displaced);
  const page = applyProjectHistoryPage(moved, { tickets: [historical, displaced] });
  assert.equal(page.extraTickets.size, 2);
  assert.deepEqual(selectProjectState(page)?.tickets, [newlyClosed, historical, displaced]);
  const returned = applyProjectSnapshot(page, windowBeforeClose);
  assert.deepEqual(selectProjectState(returned)?.tickets, [baseTicket, displaced, historical]);
});

test("reopening discards the cached closed copy; a later eviction keeps its newest revision", () => {
  const previous = applyFetchedTicket(loadedWindow(), displaced);
  const reopened = applyProjectSnapshot(previous, {
    ...windowBeforeClose,
    tickets: [newlyClosed, { ...baseTicket, id: displaced.id }],
  });
  assert.equal(reopened.extraTickets.has(displaced.id), false);
  assert.equal(
    selectProjectState(reopened)?.tickets.filter(({ id }) => id === displaced.id).length,
    1,
  );
  const latest = { ...displaced, revision: 3, closedAt: 40, title: "Revised" };
  const closed = applyProjectSnapshot(reopened, { ...windowAfterClose, tickets: [latest] });
  const moved = applyProjectSnapshot(closed, {
    ...windowAfterClose,
    tickets: [{ ...baseTicket, id: TicketId.from(4), closedAt: 50 }],
    counts: { ...windowAfterClose.counts, totalTickets: 4 },
    history: { tickets: 3 },
  });
  assert.equal(moved.extraTickets.get(displaced.id), latest);
});

test("only closed summaries displaced by a growing window enter the history cache", () => {
  const model = applyFetchedTicket(loadedWindow(), baseTicket);
  const updated = applyProjectSnapshot(model, windowBeforeClose);
  assert.equal(updated.extraTickets.has(baseTicket.id), false);
  const removed = applyProjectSnapshot(updated, { ...windowBeforeClose, tickets: [] });
  assert.deepEqual(selectProjectState(removed)?.tickets, [historical]);
  const fresh = applyProjectSnapshot(createProjectFeedModel(), windowBeforeClose);
  assert.equal(applyProjectSnapshot(fresh, windowAfterClose).extraTickets.size, 0);
});

test("window-out tickets fetched by ensureTicket merge once, dedupe concurrent loads, and 404 marks gone only for that id", async () => {
  const outsideId = TicketId.from(9);
  const outside: TicketSummary = { ...baseTicket, id: outsideId, title: "Outside window" };
  let model = applyProjectSnapshot(createProjectFeedModel(), {
    ...base,
    history: { tickets: 100 },
  });
  assert.equal(model.missingTicketIds.has(outsideId), false);

  const flight = createInFlightMap();
  let requests = 0;
  const load = () => {
    requests++;
    return new Promise<TicketSummary>((resolve) => setTimeout(() => resolve(outside), 5));
  };
  const [a, b] = await Promise.all([
    flight.run(`t:${outsideId}`, load),
    flight.run(`t:${outsideId}`, load),
  ]);
  assert.equal(requests, 1);
  assert.equal(a, outside);
  assert.equal(b, outside);
  model = applyFetchedTicket(model, outside);
  assert.equal(
    selectProjectState(model)?.tickets.find(({ id }) => id === outsideId),
    outside,
  );
  assert.equal(model.missingTicketIds.has(outsideId), false);

  const missingId = TicketId.from(10);
  model = applyMissingTicket(model, missingId);
  assert.equal(model.missingTicketIds.has(missingId), true);
  assert.equal(model.missingTicketIds.has(outsideId), false);

  const fetchedQuestion: RouterQuestion = {
    id: QuestionId.from(1),
    status: "answered",
    items: [{ question: "Ship it?" }],
    answers: ["Yes"],
    createdAt: 100,
    updatedAt: 200,
  };
  model = applyFetchedQuestion(model, fetchedQuestion);
  model = applyFetchedQuestion(model, fetchedQuestion);
  assert.deepEqual(
    selectProjectState(model)?.questions.map(({ id }) => id),
    [fetchedQuestion.id],
  );
});

test("a Ticket that can't be fetched is asked for less and less often, and only while it is shown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = TicketId.from(9);
  let asked = 0;
  let final = false;
  const watching = createTicketWatch(async () => {
    asked += 1;
    return final;
  });
  const settle = async () => {
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
  };
  const wait = async (ms: number) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  const heard: string[] = [];
  let end = watching.watch(id, () => heard.push("first"));
  const other = watching.watch(id, () => heard.push("second"));
  await settle();
  assert.equal(asked, 1);

  const gaps: number[] = [];
  for (let gap = 0; gaps.length < 8; ) {
    const count: number = asked;
    await wait(500);
    gap += 500;
    end();
    end = watching.watch(id, () => heard.push("first"));
    await settle();
    if (asked === count) continue;
    gaps.push(gap);
    gap = 0;
  }
  assert.deepEqual(gaps, [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
  assert.equal(heard.length, 0);

  end();
  other();
  let before = asked;
  await wait(120_000);
  assert.equal(asked, before, "nothing shows it");
  end = watching.watch(id, () => heard.push("first"));
  await settle();
  assert.equal(asked, before + 1, "shown again after its wait");

  before = asked;
  watching.retry();
  await settle();
  assert.equal(asked, before + 1, "the connection is back");
  await wait(1000);
  assert.equal(asked, before + 2, "the waits start over");

  final = true;
  await wait(2000);
  assert.deepEqual(heard, ["first"]);
  before = asked;
  await wait(120_000);
  assert.equal(asked, before, "the answer is final");
});

test("a missing Ticket is known at once, and leaving the project ends every retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const [gone, failing, slow] = [9, 10, 11].map((n) => TicketId.from(n)) as [
    TicketId,
    TicketId,
    TicketId,
  ];
  const asked: TicketId[] = [];
  const late = Promise.withResolvers<boolean>();
  const watching = createTicketWatch((id) => {
    asked.push(id);
    return id === slow ? late.promise : Promise.resolve(id === gone);
  });
  const heard: TicketId[] = [];
  for (const id of [gone, failing, slow]) watching.watch(id, () => heard.push(id));
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(heard, [gone]);

  watching.stop();
  late.resolve(true);
  await late.promise;
  watching.watch(failing, () => heard.push(failing));
  watching.retry();
  t.mock.timers.tick(120_000);
  assert.deepEqual([heard, asked], [[gone], [gone, failing, slow]]);
});

test("a link to a folder opens the folder, and a heading survives resolving the file", async () => {
  const context = {
    workspaces: roots("/work/app", "/work/docs"),
    tickets: [],
    resolveWorker: async () => assert.fail(),
    resolveFile: async ({ path }: { path: string }): Promise<ResolveProjectFileResponse> =>
      path === "docs"
        ? { directory: { workspace: "ws-2", path } }
        : {
            file: {
              workspace: "ws-1",
              path,
              name: path,
              dir: "",
              label: path,
              mimeType: "text/markdown",
              size: 1,
            },
          },
  };
  assert.deepEqual(await resolveSource({ kind: "file", path: "docs" }, context), {
    kind: "directory",
    workspace: "ws-2",
    path: "docs",
  });
  const target = await resolveSource({ kind: "file", path: "a.md", heading: "setup" }, context);
  assert.ok(target.kind === "file" && target.focus.heading === "setup");
  for (const path of ["docs", "a.md"])
    assert.deepEqual(
      await resolveSource(
        { kind: "file", path },
        { ...context, workspaces: roots("/work/app", "/work/docs", "/work/other").slice(2) },
      ),
      { kind: "unavailable" },
      "a folder this page doesn't know yet is never taken for another",
    );
});

test("message citations never follow a Worker to another Ticket", async () => {
  const workerId = WorkerId.from(42);
  const context = {
    workspaces: [],
    tickets: [baseTicket],
    resolveFile: async () => assert.fail(),
    resolveWorker: async (id: WorkerId) => {
      assert.equal(id, workerId);
      return { ticketId: OTHER_TICKET };
    },
  };
  assert.deepEqual(
    await resolveSource(
      { kind: "message", ticketId: TICKET, conversationId: 42, key: "1:2" },
      context,
    ),
    { kind: "unavailable" },
  );
  assert.deepEqual(
    await resolveSource(
      { kind: "message", ticketId: TICKET, conversationId: 42, key: "1:2" },
      { ...context, resolveWorker: async () => ({ ticketId: TICKET }) },
    ),
    {
      kind: "board",
      selection: {
        id: TICKET,
        workerId,
        entryId: 1,
      },
    },
  );
});

test("fetched old tickets merge via summarizeTicket and resolveSource falls back to resolveTicket", async () => {
  const fullOldTicket: Ticket = {
    id: OTHER_TICKET,
    content: "# Archived fix\nDetails",
    revision: 1,
    contentUpdatedAt: 10,
    closedAt: 15,
    workers: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 10,
    updatedAt: 20,
  };
  let model = applyProjectSnapshot(createProjectFeedModel(), base);
  const summary = summarizeTicket(fullOldTicket);
  model = applyFetchedTicket(model, summary);
  assert.equal(
    selectProjectState(model)?.tickets.find((item) => item.id === OTHER_TICKET)?.title,
    "Archived fix",
  );

  const resolved = await resolveSource(
    { kind: "ticket", ticketId: OTHER_TICKET, title: "Archived fix" },
    {
      workspaces: [],
      tickets: [baseTicket],
      resolveTicket: async (id) => (id === OTHER_TICKET ? summary : undefined),
      resolveWorker: async () => assert.fail(),
      resolveFile: async () => {
        throw new Error("unused");
      },
    },
  );
  assert.deepEqual(resolved, {
    kind: "board",
    selection: { id: OTHER_TICKET },
  });

  const missing = await resolveSource(
    { kind: "ticket", ticketId: TicketId.from(4), title: "Missing" },
    {
      workspaces: [],
      tickets: [baseTicket],
      resolveTicket: async () => undefined,
      resolveWorker: async () => assert.fail(),
      resolveFile: async () => {
        throw new Error("unused");
      },
    },
  );
  assert.deepEqual(missing, { kind: "unavailable" });
});

test("addresses in task output become links without the punctuation around them", () => {
  assert.deepEqual(splitOutputLinks("Local: http://localhost:5173/ (or http://0.0.0.0:80/a)."), [
    { text: "Local: " },
    { text: "http://localhost:5173/", href: "http://localhost:5173/" },
    { text: " (or " },
    { text: "http://0.0.0.0:80/a", href: "http://localhost:80/a" },
    { text: ")." },
  ]);
  assert.deepEqual(splitOutputLinks("nothing here, http:// either"), [
    { text: "nothing here, http:// either" },
  ]);
  assert.deepEqual(splitOutputLinks(""), []);
});
