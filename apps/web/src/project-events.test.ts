import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type EeveeEvent,
  EeveeEventSchema,
  type ProjectChange,
  type ProjectHistoryPage,
  type ProjectState,
  QuestionId,
  type ResolveProjectFileResponse,
  type RouterQuestion,
  summarizeTicket,
  type Ticket,
  type TicketEventsResponse,
  TicketId,
  type TicketSummary,
  TodoId,
  validateWithSchema,
  WorkerId,
} from "@eevee/protocol";
import { workerStatusLabel } from "./board.ts";
import { type Translate, translate } from "./i18n-core.ts";
import {
  applyTimelineEarlierPage,
  applyTimelineRefresh,
  buildTimeline,
  describeEvent,
  EMPTY_PROJECT_HISTORY_STATE,
  EMPTY_TIMELINE_WINDOW,
  eventTime,
  foldProjectFrame,
  foldProjectHistoryFrame,
  loadTimelineRefresh,
  mergeFetchedQuestion,
  mergeFetchedTicket,
  mergeProjectHistoryPage,
  mergeTicketDetail,
  RECENT_TASK_MS,
  recentTasks,
  relativeTime,
  stripSummary,
  taskLabel,
  taskListStale,
  ticketMentionsStale,
  ticketTasksStale,
  ticketTimelineStale,
  timelineItemTarget,
  timelineItemTone,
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

const TICKET = TicketId.from(1);
const OTHER_TICKET = TicketId.from(2);
const baseTicket: TicketSummary = {
  id: TICKET,
  specVersion: 1,
  title: "Fix login",
  todos: [],
  status: "open",
  activeTasks: 0,
  failedTasks: 0,
  createdAt: 1,
  updatedAt: 1,
  revision: 1,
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
    blockedTickets: 0,
    openTickets: 1,
  },
  tickets: [baseTicket],
  questions: [],
};

const emptyChange = (
  previousSeq: number,
  seq: number,
  partial: Partial<ProjectChange> = {},
): ProjectChange => ({
  previousSeq,
  seq,
  tickets: [],
  removedTicketIds: [],
  questions: [],
  timelines: [],
  results: [],
  routerTasks: false,
  ...partial,
});

const event = (seq: number, partial: Record<string, unknown>): EeveeEvent => {
  const result = validateWithSchema(EeveeEventSchema, { v: 1, seq, at: seq * 1000, ...partial });
  assert.ok(result.ok);
  return result.value;
};
const tev = (seq: number, type: string, data: unknown, run = 1) =>
  event(seq, { type, ticketId: TICKET, dispatchNo: run, workerId: WorkerId.from(run * 11), data });
const en: Translate = (key, params) => translate("en", key, params);

test("folds snapshots and contiguous project changes, skips stale patches, and reports gaps", () => {
  const snap = foldProjectFrame(undefined, { type: "snapshot", seq: 4, state: base });
  assert.equal(snap.state, base);
  assert.deepEqual(snap.signal, { type: "snapshot", state: base });

  const updatedTicket: TicketSummary = {
    ...baseTicket,
    specVersion: 2,
    title: "New login",
    lastWorker: { workerId: WorkerId.from(22), title: "Login", text: "No access" },
    activeTasks: 1,
    revision: 2,
    updatedAt: 5000,
  };
  const change = emptyChange(4, 7, {
    tickets: [updatedTicket],
    router: { activity: "running" },
    timelines: [TICKET],
  });
  const step = foldProjectFrame(base, { type: "change", change });
  assert.equal(step.gap, undefined);
  assert.equal(step.state?.seq, 7);
  assert.equal(step.state?.tickets[0]?.specVersion, 2);
  assert.equal(step.state?.tickets[0]?.title, "New login");
  assert.equal(step.state?.tickets[0]?.lastWorker?.text, "No access");
  assert.equal(step.state?.router.activity, "running");
  assert.deepEqual(step.signal, { type: "change", change });

  const duplicate = foldProjectFrame(step.state, { type: "change", change });
  assert.equal(duplicate.state, step.state);
  assert.equal(duplicate.signal, undefined);
  assert.equal(duplicate.gap, undefined);

  const older = foldProjectFrame(step.state, {
    type: "change",
    change: emptyChange(1, 3, { tickets: [baseTicket] }),
  });
  assert.equal(older.state, step.state);
  assert.equal(older.signal, undefined);
  assert.equal(older.gap, undefined);

  for (const invalid of [
    emptyChange(8, 9),
    emptyChange(5, 9),
    emptyChange(7, 7),
    emptyChange(7, 6),
  ]) {
    const resync = foldProjectFrame(step.state, { type: "change", change: invalid });
    assert.equal(resync.state, step.state);
    assert.equal(resync.signal, undefined);
    assert.equal(resync.gap, true);
  }

  const beforeSnapshot = foldProjectFrame(undefined, {
    type: "change",
    change: emptyChange(0, 1),
  });
  assert.equal(beforeSnapshot.state, undefined);
  assert.equal(beforeSnapshot.signal, undefined);
  assert.equal(beforeSnapshot.gap, true);

  const removed = foldProjectFrame(step.state, {
    type: "change",
    change: emptyChange(7, 8, { removedTicketIds: [TICKET] }),
  });
  assert.equal(removed.state?.seq, 8);
  assert.deepEqual(removed.state?.tickets, []);

  assert.deepEqual(foldProjectFrame(step.state, { type: "reset", reason: "gap" }), {
    state: step.state,
  });
});

test("ticket mentions refresh on Router summary updates and snapshots only on the newest page", () => {
  for (const signal of [
    { type: "change", change: emptyChange(4, 5, { router: { activity: "running" } }) },
    {
      type: "change",
      change: emptyChange(5, 6, { router: { activity: "idle", lastReplyAt: 6000 } }),
    },
    { type: "snapshot", state: base },
  ] as const) {
    assert.equal(ticketMentionsStale(signal), true);
    assert.equal(ticketMentionsStale(signal, 20), false);
  }
});

test("non-Router project changes do not invalidate ticket mentions", () => {
  for (const change of [
    emptyChange(4, 5, { tickets: [baseTicket] }),
    emptyChange(4, 5, { removedTicketIds: [TICKET] }),
    emptyChange(4, 5, { timelines: [TICKET], results: [TICKET] }),
    emptyChange(4, 5, { routerTasks: true }),
  ]) {
    assert.equal(ticketMentionsStale({ type: "change", change }), false);
  }
});

test("task, usage, and timeline invalidation follow specific ProjectChange fields", () => {
  const snapshot = { type: "snapshot", state: base } as const;
  const ticketUpsert = {
    type: "change",
    change: emptyChange(4, 5, { tickets: [{ ...baseTicket, activeTasks: 1 }] }),
  } as const;
  const otherTicketUpsert = {
    type: "change",
    change: emptyChange(4, 5, { tickets: [{ ...baseTicket, id: OTHER_TICKET }] }),
  } as const;
  const routerTasksChange = {
    type: "change",
    change: emptyChange(4, 5, { routerTasks: true }),
  } as const;
  const timelineChange = {
    type: "change",
    change: emptyChange(4, 5, { timelines: [TICKET] }),
  } as const;
  const resultChange = {
    type: "change",
    change: emptyChange(4, 5, { results: [TICKET] }),
  } as const;
  const deletedTicket = {
    type: "change",
    change: emptyChange(4, 5, { removedTicketIds: [TICKET] }),
  } as const;
  const routerActivity = {
    type: "change",
    change: emptyChange(4, 5, { router: { activity: "running" } }),
  } as const;

  const routerOwner = { kind: "router" } as const;
  const workerOwner = { kind: "ticket", ticketId: TICKET, workerId: WorkerId.from(11) } as const;

  assert.equal(taskListStale(snapshot, routerOwner), true);
  assert.equal(taskListStale(routerTasksChange, routerOwner), true);
  assert.equal(taskListStale(ticketUpsert, routerOwner), false);
  assert.equal(taskListStale(routerActivity, routerOwner), false);

  assert.equal(taskListStale(snapshot, workerOwner), true);
  assert.equal(taskListStale(ticketUpsert, workerOwner), true);
  assert.equal(taskListStale(otherTicketUpsert, workerOwner), false);
  assert.equal(taskListStale(routerTasksChange, workerOwner), false);
  assert.equal(taskListStale(timelineChange, workerOwner), false);

  assert.equal(ticketTasksStale(snapshot, TICKET), true);
  assert.equal(ticketTasksStale(ticketUpsert, TICKET), true);
  assert.equal(ticketTasksStale(otherTicketUpsert, TICKET), false);
  assert.equal(ticketTasksStale(routerTasksChange, TICKET), false);

  assert.equal(ticketUsageStale(snapshot), true);
  assert.equal(ticketUsageStale(resultChange), true);
  assert.equal(ticketUsageStale(deletedTicket), true);
  assert.equal(ticketUsageStale(ticketUpsert), false);
  assert.equal(ticketUsageStale(timelineChange), false);
  assert.equal(ticketUsageStale(routerTasksChange), false);
  assert.equal(ticketUsageStale(routerActivity), false);

  assert.equal(ticketTimelineStale(snapshot, TICKET), true);
  assert.equal(ticketTimelineStale(timelineChange, TICKET), true);
  assert.equal(ticketTimelineStale(timelineChange, OTHER_TICKET), false);
  assert.equal(ticketTimelineStale(ticketUpsert, TICKET), false);
  assert.equal(ticketTimelineStale(resultChange, TICKET), false);
});

test("timeline window refresh preserves loaded earlier pages and bridges multi-page bursts", async () => {
  const seqEvent = (seq: number) => tev(seq, "progress.set", { text: `step ${seq}` });
  const range = (start: number, end: number) =>
    Array.from({ length: end - start + 1 }, (_, i) => seqEvent(start + i));

  let state = applyTimelineRefresh(EMPTY_TIMELINE_WINDOW, {
    events: range(6, 10),
    more: true,
  });
  assert.deepEqual(
    state.events.map((item) => item.seq),
    [6, 7, 8, 9, 10],
  );
  assert.equal(state.more, true);
  assert.equal(state.trimmed, false);

  state = applyTimelineEarlierPage(state, { events: range(1, 5), more: false });
  assert.deepEqual(
    state.events.map((item) => item.seq),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  assert.equal(state.more, false);

  state = applyTimelineRefresh(state, { events: range(7, 11), more: true });
  assert.deepEqual(
    state.events.map((item) => item.seq),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
  assert.equal(state.more, false);
  assert.equal(state.trimmed, false);

  const calls: Array<number | undefined> = [];
  const pages: TicketEventsResponse[] = [
    { events: range(16, 20), more: true },
    { events: range(11, 15), more: true },
    { events: range(6, 10), more: true },
  ];
  const burst = await loadTimelineRefresh(async (before) => {
    calls.push(before);
    return pages[calls.length - 1] ?? { events: [], more: false };
  }, 11);
  assert.deepEqual(calls, [undefined, 16]);
  state = applyTimelineRefresh(state, burst);
  assert.deepEqual(
    state.events.map((item) => item.seq),
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
  assert.equal(state.more, false);

  const trimmed = applyTimelineRefresh(state, {
    events: range(31, 35),
    more: false,
    trimmedBefore: 30,
  });
  assert.deepEqual(
    trimmed.events.map((item) => item.seq),
    [31, 32, 33, 34, 35],
  );
  assert.equal(trimmed.more, false);
  assert.equal(trimmed.trimmed, true);

  const overlappingTrim = applyTimelineRefresh(
    { events: range(1, 10), more: false, trimmed: false },
    { events: range(6, 11), more: false, trimmedBefore: 5 },
  );
  assert.equal(overlappingTrim.events[0]?.seq, 1);
  assert.equal(overlappingTrim.trimmed, false);

  const trimmedUnloadedPrefix = applyTimelineRefresh(
    { events: range(55, 60), more: true, trimmed: false },
    { events: range(56, 61), more: false, trimmedBefore: 55 },
  );
  assert.equal(trimmedUnloadedPrefix.more, false);
  assert.equal(trimmedUnloadedPrefix.trimmed, true);

  const stalledCalls: Array<number | undefined> = [];
  const stalled = await loadTimelineRefresh(async (before) => {
    stalledCalls.push(before);
    return { events: range(16, 20), more: true };
  }, 10);
  assert.equal(stalledCalls.length, 2);
  assert.equal(stalled.events.length, 5);
});

test("timeline groups by run newest-first, merges progress/tasks, and dedupes by sequence", () => {
  const events = [
    event(1, {
      type: "ticket.created",
      ticketId: TICKET,
      data: { title: "Fix login", specVersion: 1, todos: [] },
    }),
    tev(2, "run.started", {}),
    tev(3, "progress.set", { text: "a" }),
    tev(4, "progress.set", { text: "b" }),
    tev(5, "task.started", {
      taskId: BackgroundTaskId.from(1),
      owner: "ticket",
      command: "npm test",
    }),
    tev(6, "task.ended", {
      taskId: BackgroundTaskId.from(1),
      owner: "ticket",
      status: "failed",
      exitCode: 1,
      durationMs: 900,
    }),
    tev(7, "run.ended", { outcome: "failed", reason: "boom", durationMs: 50 }),
    tev(8, "run.started", {}, 2),
  ];
  const runs = buildTimeline(events);
  assert.deepEqual(
    runs.map(({ dispatchNo, failed }) => [dispatchNo, failed]),
    [
      [2, false],
      [1, true],
      [undefined, false],
    ],
  );
  const first = runs[1]?.items ?? [];
  assert.deepEqual(
    first.map((i) => i.kind),
    ["event", "progress", "task", "event"],
  );
  assert.equal(first[1]?.kind === "progress" && first[1].count, 2);
  const task = first[2];
  assert.ok(task?.kind === "task" && taskLabel(task, en) === "npm test · Failed, exit code 1");
  const ended = first[3];
  assert.ok(ended?.kind === "event" && describeEvent(ended.event, en) === "Run failed: boom");
});

test("timeline omits blank progress rows", () => {
  const edited = event(9, {
    type: "ticket.edited",
    ticketId: TICKET,
    data: { fields: ["body"], specVersion: 2 },
  });
  const clear = event(10, { type: "progress.set", ticketId: TICKET, data: { text: "" } });
  assert.deepEqual(buildTimeline([edited, clear])[0]?.items, [{ kind: "event", event: edited }]);
});

test("timeline keeps what the Router decided about a Ticket apart from what its Workers did", () => {
  const status = (seq: number, from: string, to: string, reason?: string) =>
    event(seq, { type: "ticket.status", ticketId: TICKET, data: { from, to, reason } });
  const timeline = buildTimeline([
    tev(1, "run.assigned", { title: "Sign the build" }),
    tev(2, "run.ended", { outcome: "failed", durationMs: 5, reason: "boom" }),
    status(3, "open", "blocked", "The key is missing."),
    status(4, "blocked", "open"),
    status(5, "open", "stopped"),
    tev(6, "run.stopping", { by: "user" }),
    status(7, "stopped", "open"),
  ]);
  const text = (row: (typeof timeline)[number] | undefined) =>
    row?.items.map((item) => item.kind === "event" && describeEvent(item.event, en));
  const [worker, ticket] = timeline;
  assert.deepEqual(text(worker), [
    "Assigned: Sign the build",
    "Run failed: boom",
    "You asked it to stop",
  ]);
  assert.deepEqual(text(ticket), [
    "Blocked: The key is missing.",
    "No longer blocked",
    "Stopped",
    "Reopened ticket",
  ]);
  assert.deepEqual([worker?.failed, ticket?.failed], [true, false]);
  assert.equal(ticket?.items[0] && timelineItemTone(ticket.items[0]), "blocked");
  assert.deepEqual(worker?.items[0] && timelineItemTarget(worker.items[0]), {
    kind: "run",
    workerId: WorkerId.from(11),
  });
});

test("recent task strip filters and summarizes authoritative task records", () => {
  const active = [
    { id: BackgroundTaskId.from(1), command: "git fetch", status: "running", startedAt: 1000 },
  ] as const;
  const finished = [
    {
      id: BackgroundTaskId.from(1),
      command: "git fetch",
      status: "completed",
      startedAt: 1000,
      endedAt: 3000,
      exitCode: 0,
    },
  ] as const;
  assert.deepEqual(recentTasks(finished, 3000), finished);
  assert.deepEqual(recentTasks(finished, 3000 + RECENT_TASK_MS), []);
  assert.deepEqual(recentTasks(active, 3000 + RECENT_TASK_MS), active);
  const running = {
    id: BackgroundTaskId.from(2),
    command: "sleep 9",
    status: "running",
    startedAt: 1,
  } as const;
  const failed = {
    id: BackgroundTaskId.from(3),
    command: "npm test",
    status: "failed",
    startedAt: 2,
    endedAt: 4,
  } as const;
  const done = {
    id: BackgroundTaskId.from(4),
    command: "ls",
    status: "completed",
    startedAt: 3,
    endedAt: 5,
  } as const;
  assert.deepEqual(
    recentTasks([done, running, failed], 1000).map(({ id }) => id),
    ["task-2", "task-3", "task-4"],
  );
  assert.deepEqual(stripSummary([running, failed]), { label: "{count} failed", count: 1 });
  assert.deepEqual(stripSummary([running, done]), { label: "{count} running", count: 1 });
  assert.deepEqual(stripSummary([done]), { label: "{count} finished", count: 1 });
});

test("ticket detail merges current status and revision without reassigning Workers or acceptance", () => {
  const a: Ticket["workers"][number] = {
    dispatchNo: 1,
    id: WorkerId.from(11),
    cwd: "/work",
    title: "A title",
    status: "review",
    progress: "A",
    startedAt: 1,
    updatedAt: 1,
  };
  const b: Ticket["workers"][number] = {
    dispatchNo: 2,
    id: WorkerId.from(22),
    cwd: "/work",
    title: "B title",
    status: "running",
    progress: "B",
    startedAt: 2,
    updatedAt: 2,
  };
  const detail: Ticket = {
    id: TICKET,
    title: "Old title",
    body: "",
    todos: [],
    status: "blocked",
    blockedReason: "No access",
    revision: 3,
    activeTasks: 0,
    failedTasks: 1,
    acceptance: {
      by: "router",
      at: 2,
      specVersion: 1,
      revision: 3,
      reportWorkers: [WorkerId.from(11)],
    },
    workers: [a, b],
    specVersion: 2,
    createdAt: 1,
    updatedAt: 1,
  };
  const summary: TicketSummary = {
    ...baseTicket,
    title: "Current title",
    specVersion: 3,
    status: "open",
    revision: 4,
    activeTasks: 2,
    failedTasks: 0,
  };
  const merged = mergeTicketDetail(summary, detail);
  assert.equal(merged.title, "Current title");
  assert.equal(merged.status, "open");
  assert.equal(merged.blockedReason, undefined);
  assert.equal(merged.revision, 4);
  assert.equal(merged.activeTasks, 2);
  assert.equal(merged.failedTasks, 0);
  assert.equal(merged.specVersion, 3);
  assert.equal(merged.acceptance, undefined);
  assert.equal(
    mergeTicketDetail({ ...summary, status: "done", acceptance: detail.acceptance }, merged)
      .acceptance,
    detail.acceptance,
  );
  assert.equal(merged.workers, detail.workers);
  const active = { workerId: WorkerId.from(22), dispatchNo: 2, title: b.title, progress: "New" };
  const queued = mergeTicketDetail(
    { ...summary, workerProgress: [{ ...active, phase: "queued" }] },
    merged,
  );
  const waiting = mergeTicketDetail(
    { ...summary, workerProgress: [{ ...active, phase: "waiting" }] },
    queued,
  );
  const working = mergeTicketDetail({ ...summary, workerProgress: [active] }, waiting);
  assert.ok(queued.workers[1] && waiting.workers[1] && working.workers[1]);
  assert.equal(workerStatusLabel(queued.workers[1]), "Queued");
  assert.equal(workerStatusLabel(waiting.workers[1]), "Waiting for Router");
  assert.equal(workerStatusLabel(working.workers[1]), "Running");
  assert.equal(workerStatusLabel(a), "Waiting for feedback");
  assert.equal(workerStatusLabel({ ...a, status: "blocked" }), "Waiting for feedback");
  assert.equal(workerStatusLabel({ ...a, status: "reported" }), "Report saved");
  assert.equal(working.workers[1]?.progress, "New");
  assert.equal(working.workers[0], a);
});

test("report save and description events describe timeline display rows", () => {
  assert.equal(
    describeEvent(tev(10, "report.described", { description: "Verified", saved: true }, 1), en),
    "Report saved: Verified",
  );
  assert.equal(
    describeEvent(
      tev(11, "report.described", { description: "Needs Safari", saved: false }, 1),
      en,
    ),
    "Report description updated: Needs Safari",
  );
  const replyRef = { conversationId: 11, entryId: 40 };
  assert.equal(
    describeEvent(tev(12, "run.ended", { outcome: "review", durationMs: 5, replyRef }, 1), en),
    "Reply received",
  );
  assert.equal(
    describeEvent(tev(13, "run.ended", { outcome: "review", durationMs: 5 }, 1), en),
    "Run ended",
  );
  assert.equal(
    describeEvent(tev(14, "run.ended", { outcome: "blocked", durationMs: 5, replyRef }, 1), en),
    "Blocked: reply received",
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

test("timeline entries show the clock, with the date once the day has passed", () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  assert.equal(eventTime(new Date(2026, 11, 12, 9, 5).getTime(), now, "zh-CN"), "09:05");
  assert.equal(eventTime(new Date(2026, 11, 11, 23, 5).getTime(), now, "zh-CN"), "12月11日 23:05");
});

test("worker tasks: timers, bounded tail, failed-first ordering, and refresh never un-ends", () => {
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
    ["timeout", "running", "done"],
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

test("timeline task and run targets retain their actual Worker identity", () => {
  const started = event(1, {
    type: "task.started",
    ticketId: TICKET,
    dispatchNo: 2,
    workerId: WorkerId.from(22),
    data: { taskId: BackgroundTaskId.from(8), owner: "ticket", command: "npm test" },
  });
  assert.ok(started.type === "task.started");
  assert.deepEqual(
    timelineItemTarget({ kind: "task", taskId: BackgroundTaskId.from(8), started }),
    {
      kind: "task",
      taskId: BackgroundTaskId.from(8),
      workerId: WorkerId.from(22),
    },
  );
  const steered = event(2, {
    type: "run.steered",
    ticketId: TICKET,
    dispatchNo: 1,
    workerId: WorkerId.from(11),
    data: { preview: "Continue A", by: "router" },
  });
  assert.deepEqual(timelineItemTarget({ kind: "event", event: steered }), {
    kind: "run",
    workerId: WorkerId.from(11),
  });
  const withoutWorker = tev(3, "run.steered", { preview: "Ambiguous", by: "router" });
  delete withoutWorker.workerId;
  assert.equal(timelineItemTarget({ kind: "event", event: withoutWorker }), undefined);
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

test("mergeTicketDetail preserves full title, todos, and acceptance for partial summaries", () => {
  const fullAcceptance = {
    by: "router" as const,
    at: 200,
    specVersion: 2,
    revision: 5,
    reportWorkers: [WorkerId.from(11)],
    conclusion: "Complete untruncated acceptance conclusion",
    artifacts: [{ title: "Full report", path: "README.md" }],
  };
  const detail: Ticket = {
    id: TICKET,
    title: "Complete untruncated ticket title",
    body: "Body",
    todos: [
      { id: TodoId.from(1), text: "First full todo", done: true },
      { id: TodoId.from(2), text: "Second full todo", done: false },
    ],
    status: "done",
    revision: 5,
    activeTasks: 0,
    failedTasks: 0,
    acceptance: fullAcceptance,
    workers: [],
    specVersion: 2,
    createdAt: 1,
    updatedAt: 200,
  };
  const partialSummary: TicketSummary = {
    ...baseTicket,
    partial: true,
    title: "Truncated…",
    todos: [{ id: TodoId.from(1), text: "Truncated…", done: true }],
    status: "done",
    acceptance: { ...fullAcceptance, conclusion: "Truncated…", artifacts: [] },
    activeTasks: 1,
    failedTasks: 2,
    revision: 6,
  };
  const merged = mergeTicketDetail(partialSummary, detail);
  assert.equal(merged.title, detail.title);
  assert.deepEqual(merged.todos, detail.todos);
  assert.equal(merged.acceptance, fullAcceptance);
  assert.equal(merged.activeTasks, 1);
  assert.equal(merged.failedTasks, 2);
  assert.equal(merged.revision, 6);

  const reopened = mergeTicketDetail(
    { ...partialSummary, status: "open", acceptance: undefined, revision: 7 },
    merged,
  );
  assert.equal(reopened.status, "open");
  assert.equal(reopened.acceptance, undefined);
  assert.equal(reopened.title, detail.title);
});

test("project history merging never overwrites live patches, never resurrects deleted tickets, and resets on snapshot", () => {
  const deletedId = TicketId.from(3);
  const oldTicket: TicketSummary = {
    ...baseTicket,
    id: OTHER_TICKET,
    title: "Old ticket v1",
    status: "done",
    revision: 2,
    updatedAt: 50,
  };
  const deletedTicket: TicketSummary = {
    ...baseTicket,
    id: deletedId,
    title: "Deleted ticket",
    status: "done",
    revision: 1,
    updatedAt: 40,
  };
  const initialSnapshot: ProjectState = {
    ...base,
    seq: 10,
    history: { tickets: 200 },
  };
  let model = foldProjectHistoryFrame(EMPTY_PROJECT_HISTORY_STATE, {
    type: "snapshot",
    seq: 10,
    state: initialSnapshot,
  }).current;
  assert.deepEqual(model.state?.history, { tickets: 200 });

  model = foldProjectHistoryFrame(model, {
    type: "change",
    change: emptyChange(10, 11, {
      tickets: [{ ...baseTicket, title: "Live updated login", revision: 5 }],
      removedTicketIds: [deletedId],
    }),
  }).current;

  const ticketPage: ProjectHistoryPage = {
    tickets: [
      { ...baseTicket, title: "Stale history login", revision: 1 },
      deletedTicket,
      oldTicket,
    ],
    history: { tickets: 150 },
  };
  model = mergeProjectHistoryPage(model, { tickets: 200 }, ticketPage);
  assert.deepEqual(
    model.state?.tickets.map((ticket) => [ticket.id, ticket.title]),
    [
      [TICKET, "Live updated login"],
      [OTHER_TICKET, "Old ticket v1"],
    ],
  );
  assert.deepEqual(model.state?.history, { tickets: 150 });

  model = foldProjectHistoryFrame(model, {
    type: "change",
    change: emptyChange(11, 12, {
      tickets: [{ ...oldTicket, title: "Old ticket reopened", status: "open", revision: 3 }],
    }),
  }).current;
  assert.equal(
    model.state?.tickets.find((ticket) => ticket.id === OTHER_TICKET)?.title,
    "Old ticket reopened",
  );

  assert.equal(mergeProjectHistoryPage(model, { tickets: 200 }, ticketPage), model);
  model = mergeProjectHistoryPage(model, { tickets: 150 }, { tickets: [] });
  assert.equal(model.state?.history, undefined);

  assert.equal(mergeFetchedTicket(model, deletedTicket), model);

  const resyncSnapshot: ProjectState = {
    ...base,
    seq: 20,
    history: { tickets: 900 },
  };
  const reset = foldProjectHistoryFrame(model, {
    type: "snapshot",
    seq: 20,
    state: resyncSnapshot,
  }).current;
  assert.deepEqual(reset.state?.history, { tickets: 900 });
  assert.equal(reset.deletedTicketIds.size, 0);
  assert.deepEqual(
    reset.state?.tickets.map((ticket) => ticket.id),
    [TICKET],
  );
});

test("fetched questions upgrade partial summaries, reject stale resolutions, and preserve full details on no-op partial patches", () => {
  const partialPending: RouterQuestion = {
    id: QuestionId.from(1),
    partial: true,
    status: "pending",
    items: [{ question: "Ship it?" }],
    createdAt: 100,
    updatedAt: 100,
  };
  const fullPending: RouterQuestion = {
    id: QuestionId.from(1),
    status: "pending",
    items: [
      { question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] },
      { question: "Any notes?" },
    ],
    createdAt: 100,
    updatedAt: 100,
  };
  const partialAnswered: RouterQuestion = {
    id: QuestionId.from(1),
    partial: true,
    status: "answered",
    items: [{ question: "Ship it?" }],
    createdAt: 100,
    updatedAt: 200,
  };
  const fullAnswered: RouterQuestion = {
    ...fullPending,
    status: "answered",
    answers: ["Yes", "Ready"],
    updatedAt: 200,
  };
  const oldWithdrawn: RouterQuestion = {
    id: QuestionId.from(2),
    status: "withdrawn",
    items: [{ question: "Older question?" }],
    createdAt: 10,
    updatedAt: 20,
  };

  let model = foldProjectHistoryFrame(EMPTY_PROJECT_HISTORY_STATE, {
    type: "snapshot",
    seq: 4,
    state: { ...base, questions: [partialPending] },
  }).current;

  model = mergeFetchedQuestion(model, fullPending);
  assert.deepEqual(model.state?.questions[0], fullPending);

  model = foldProjectHistoryFrame(model, {
    type: "change",
    change: emptyChange(4, 5, { questions: [partialPending] }),
  }).current;
  assert.deepEqual(model.state?.questions[0], fullPending);

  model = foldProjectHistoryFrame(model, {
    type: "change",
    change: emptyChange(5, 6, { questions: [partialAnswered] }),
  }).current;
  assert.deepEqual(model.state?.questions[0], partialAnswered);

  assert.equal(mergeFetchedQuestion(model, fullPending), model);

  model = mergeFetchedQuestion(model, fullAnswered);
  assert.deepEqual(model.state?.questions[0], fullAnswered);

  model = mergeFetchedQuestion(model, oldWithdrawn);
  assert.deepEqual(
    model.state?.questions.map((item) => item.id),
    [QuestionId.from(1), QuestionId.from(2)],
  );
});

test("a link to a folder opens the folder, and a heading survives resolving the file", async () => {
  const context = {
    tickets: [],
    resolveWorker: async () => assert.fail(),
    resolveFile: async ({ path }: { path: string }): Promise<ResolveProjectFileResponse> =>
      path === "docs"
        ? { directory: { workspace: 1, path } }
        : {
            file: {
              workspace: 0,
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
    workspace: 1,
    path: "docs",
  });
  const target = await resolveSource({ kind: "file", path: "a.md", heading: "setup" }, context);
  assert.ok(target.kind === "file" && target.focus.heading === "setup");
});

test("report and message citations never follow a Worker to another Ticket", async () => {
  const workerId = WorkerId.from(42);
  const context = {
    tickets: [baseTicket],
    resolveFile: async () => assert.fail(),
    resolveWorker: async (id: WorkerId) => {
      assert.equal(id, workerId);
      return { ticketId: OTHER_TICKET };
    },
  };
  const report = { kind: "report", ticketId: TICKET, workerId } as const;
  assert.deepEqual(await resolveSource(report, context), { kind: "unavailable" });
  assert.deepEqual(
    await resolveSource(
      { kind: "message", ticketId: TICKET, conversationId: 42, key: "1:2" },
      context,
    ),
    { kind: "unavailable" },
  );
  assert.deepEqual(
    await resolveSource(report, { ...context, resolveWorker: async () => ({ ticketId: TICKET }) }),
    {
      kind: "board",
      selection: { id: TICKET, resultFocus: { workerId, view: "report" } },
    },
  );
});

test("fetched old tickets merge via summarizeTicket and resolveSource falls back to resolveTicket", async () => {
  const fullOldTicket: Ticket = {
    id: OTHER_TICKET,
    title: "Archived fix",
    body: "Details",
    todos: [],
    status: "done",
    specVersion: 3,
    workers: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 10,
    updatedAt: 20,
    revision: 4,
  };
  let model = foldProjectHistoryFrame(EMPTY_PROJECT_HISTORY_STATE, {
    type: "snapshot",
    seq: 4,
    state: base,
  }).current;
  const summary = summarizeTicket(fullOldTicket);
  model = mergeFetchedTicket(model, summary);
  assert.equal(
    model.state?.tickets.find((item) => item.id === OTHER_TICKET)?.title,
    "Archived fix",
  );
  assert.equal(mergeFetchedTicket(model, { ...summary, revision: 2, title: "Older" }), model);

  const resolved = await resolveSource(
    { kind: "ticket", ticketId: OTHER_TICKET, title: "Archived fix", specVersion: 2 },
    {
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
    selection: { id: OTHER_TICKET, todoId: undefined },
    changed: true,
  });

  const missing = await resolveSource(
    { kind: "report", ticketId: TicketId.from(4), workerId: WorkerId.from(11) },
    {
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
