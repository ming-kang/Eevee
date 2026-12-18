import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  EeveeEvent,
  EeveeEventOf,
  ProjectChange,
  ProjectState,
  Ticket,
  TicketEventsResponse,
  TicketSummary,
} from "@eevee/protocol";
import { workerStatusLabel } from "./board.ts";
import { type Translate, translate } from "./i18n-core.ts";
import {
  applyTimelineEarlierPage,
  applyTimelineRefresh,
  buildTimeline,
  describeEvent,
  EMPTY_TIMELINE_WINDOW,
  foldProjectFrame,
  loadTimelineRefresh,
  mergeTicketDetail,
  RECENT_TASK_MS,
  recentTasks,
  shortAge,
  stripSummary,
  taskLabel,
  taskListStale,
  ticketMentionsStale,
  ticketTasksStale,
  ticketTimelineStale,
  timelineItemTarget,
} from "./project-events-core.ts";
import { ticketUsageStale } from "./ticket-usage-core.ts";
import {
  appendTaskOutput,
  isActiveTask,
  isFailedTask,
  lastOutputLine,
  orderTasks,
  replaceTaskList,
  TASK_TAIL_LIMIT,
  taskElapsed,
  updateTaskList,
} from "./worker-tasks-core.ts";

const TICKET = "tk-0a1b2c3d";
const OTHER_TICKET = "tk-9f8e7d6c";
const baseTicket: TicketSummary = {
  id: TICKET,
  specVersion: 1,
  title: "Fix login",
  todos: [],
  status: "running",
  run: { n: 1 },
  activeTasks: 0,
  failedTasks: 0,
  createdAt: 1,
  updatedAt: 1,
  revision: 1,
};
const base: ProjectState = {
  projectId: "demo",
  seq: 4,
  router: { activity: "idle" },
  today: [],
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
  today: [],
  questions: [],
  timelines: [],
  results: [],
  routerTasks: false,
  ...partial,
});

const event = (seq: number, partial: Record<string, unknown>): EeveeEvent =>
  ({ v: 1, seq, at: seq * 1000, ...partial }) as EeveeEvent;
const tev = (seq: number, type: string, data: unknown, run = 1) =>
  event(seq, { type, ticketId: TICKET, run, data });
const en: Translate = (key, params) => translate("en", key, params);

test("folds snapshots and contiguous project changes, skips stale patches, and reports gaps", () => {
  const snap = foldProjectFrame(undefined, { type: "snapshot", seq: 4, state: base });
  assert.equal(snap.state, base);
  assert.deepEqual(snap.signal, { type: "snapshot", state: base });

  const updatedTicket: TicketSummary = {
    ...baseTicket,
    specVersion: 2,
    title: "New login",
    run: { n: 2 },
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
  assert.equal(step.state?.tickets[0]?.run?.n, 2);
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
    emptyChange(4, 5, {
      today: [{ date: "2026-01-01", revision: 2, nodeCount: 1, openTodos: 0, updatedAt: 5 }],
    }),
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
  const workerOwner = { kind: "ticket", ticketId: TICKET, conversationId: 11 } as const;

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
    tev(5, "task.started", { taskId: "job-1", owner: "ticket", command: "npm test" }),
    tev(6, "task.ended", {
      taskId: "job-1",
      owner: "ticket",
      status: "failed",
      exitCode: 1,
      durationMs: 900,
    }),
    tev(7, "run.ended", { outcome: "failed", reason: "boom" }),
    tev(8, "run.started", {}, 2),
  ];
  const runs = buildTimeline(events);
  assert.deepEqual(
    runs.map(({ run, failed }) => [run, failed]),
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
  assert.ok(task?.kind === "task" && taskLabel(task, en) === "npm test · failed, exit code 1");
  const ended = first[3];
  assert.ok(ended?.kind === "event" && describeEvent(ended.event, en) === "Run failed: boom");
});

test("timeline omits no-op Ticket status transitions and blank progress rows", () => {
  const dispatched = tev(5, "ticket.status", { from: "running", to: "running" }, 2);
  const started = tev(6, "run.started", {}, 2);
  const stopping = tev(7, "ticket.status", { from: "running", to: "running" }, 1);
  const ended = tev(8, "run.ended", { outcome: "stopped" }, 1);
  const timeline = buildTimeline([dispatched, started, stopping, ended]);
  assert.deepEqual(
    timeline.map((group) => group.items),
    [[{ kind: "event", event: started }], [{ kind: "event", event: ended }]],
  );

  const edited = event(9, {
    type: "ticket.edited",
    ticketId: TICKET,
    data: { fields: ["body"], specVersion: 2 },
  });
  const clear = event(10, { type: "progress.set", ticketId: TICKET, data: { text: "" } });
  assert.deepEqual(buildTimeline([edited, clear])[0]?.items, [{ kind: "event", event: edited }]);
});

test("recent task strip filters and summarizes authoritative task records", () => {
  const active = [{ id: "r1", command: "git fetch", status: "running", startedAt: 1000 }] as const;
  const finished = [
    {
      id: "r1",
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
  const running = { id: "run", command: "sleep 9", status: "running", startedAt: 1 } as const;
  const failed = {
    id: "fail",
    command: "npm test",
    status: "failed",
    startedAt: 2,
    endedAt: 4,
  } as const;
  const done = {
    id: "done",
    command: "ls",
    status: "completed",
    startedAt: 3,
    endedAt: 5,
  } as const;
  assert.deepEqual(
    recentTasks([done, running, failed], 1000).map(({ id }) => id),
    ["run", "fail", "done"],
  );
  assert.deepEqual(stripSummary([running, failed]), { label: "{count} failed", count: 1 });
  assert.deepEqual(stripSummary([running, done]), { label: "{count} running", count: 1 });
  assert.deepEqual(stripSummary([done]), { label: "{count} finished", count: 1 });
});

test("ticket detail merges current status and revision without reassigning Workers or acceptance", () => {
  const a: Ticket["workers"][number] = {
    n: 1,
    conversationId: 11,
    cwd: "/work",
    title: "A title",
    status: "review",
    progress: "A",
    startedAt: 1,
    updatedAt: 1,
  };
  const b: Ticket["workers"][number] = {
    n: 2,
    conversationId: 22,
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
    status: "review",
    revision: 3,
    activeTasks: 0,
    failedTasks: 1,
    acceptance: { by: "router", at: 2, specVersion: 1, revision: 3, runs: [1] },
    workers: [a, b],
    specVersion: 2,
    createdAt: 1,
    updatedAt: 1,
  };
  const summary: TicketSummary = {
    ...baseTicket,
    title: "Current title",
    specVersion: 3,
    status: "running",
    revision: 4,
    activeTasks: 2,
    failedTasks: 0,
  };
  const merged = mergeTicketDetail(summary, detail);
  assert.equal(merged.title, "Current title");
  assert.equal(merged.status, "running");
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
  const active = { conversationId: 22, run: 2, title: b.title, progress: "New" };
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
  assert.equal(workerStatusLabel(queued.workers[1]), "queued");
  assert.equal(workerStatusLabel(waiting.workers[1]), "Waiting for Router");
  assert.equal(workerStatusLabel(working.workers[1]), "Running");
  assert.equal(working.workers[1]?.progress, "New");
  assert.equal(working.workers[0], a);
});

test("report description events describe timeline display rows", () => {
  const described = tev(9, "report.described", { description: "Kept input" }, 1);
  described.conversationId = 11;
  assert.equal(describeEvent(described, en), "Report described: Kept input");
  assert.equal(
    describeEvent(tev(10, "report.described", { description: "Verified", accepted: true }, 1), en),
    "Report accepted: Verified",
  );
  assert.equal(
    describeEvent(
      tev(11, "report.described", { description: "Needs Safari", accepted: false }, 1),
      en,
    ),
    "Report not accepted: Needs Safari",
  );
});

test("short ages", () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  assert.equal(shortAge(now - 5 * 3_600_000, now, "en"), "5h");
  assert.equal(shortAge(new Date(2026, 10, 2).getTime(), now, "en"), "Nov 2");
});

test("worker tasks: timers, bounded tail, failed-first ordering, and refresh never un-ends", () => {
  const task = { id: "task-1", command: "echo ok", startedAt: 1000, status: "running" } as const;
  assert.equal(isActiveTask(task), true);
  assert.equal(isActiveTask({ ...task, status: "cancelled" }), false);
  assert.equal(taskElapsed(task, 65_000), "01:04");
  assert.equal(taskElapsed({ ...task, status: "completed", endedAt: 1_300 }, 65_000), "00:00");
  assert.equal(appendTaskOutput("x".repeat(TASK_TAIL_LIMIT), "last").length, TASK_TAIL_LIMIT);
  const make = (id: string, status: string, startedAt: number) =>
    ({ id, command: id, status, startedAt }) as Parameters<typeof orderTasks>[0][number];
  assert.deepEqual(
    orderTasks([
      make("done", "completed", 1),
      make("running", "running", 2),
      make("timeout", "timed_out", 0),
    ]).map(({ id }) => id),
    ["timeout", "running", "done"],
  );
  assert.equal(isFailedTask({ status: "interrupted" }), true);
  const ended = { id: "a", command: "x", status: "completed", startedAt: 1, endedAt: 2 } as const;
  const stale = { id: "a", command: "x", status: "running", startedAt: 1 } as const;
  assert.deepEqual(replaceTaskList([ended], [stale]), [ended]);
  assert.deepEqual(replaceTaskList([ended], []), []);
  assert.deepEqual(updateTaskList([ended], stale), [ended]);
  const running = { id: "a", command: "x", status: "running", startedAt: 1 } as const;
  assert.deepEqual(updateTaskList([running], ended), [ended]);
});

test("timeline task and run targets retain their actual Worker identity", () => {
  const started = event(1, {
    type: "task.started",
    ticketId: TICKET,
    run: 2,
    conversationId: 22,
    data: { taskId: "job-b", owner: "ticket", command: "npm test" },
  }) as EeveeEventOf<"task.started">;
  assert.deepEqual(timelineItemTarget({ kind: "task", taskId: "job-b", started }), {
    kind: "task",
    taskId: "job-b",
    conversationId: 22,
  });
  const steered = event(2, {
    type: "run.steered",
    ticketId: TICKET,
    run: 1,
    conversationId: 11,
    data: { preview: "Continue A", by: "router" },
  });
  assert.deepEqual(timelineItemTarget({ kind: "event", event: steered }), {
    kind: "run",
    conversationId: 11,
  });
  const withoutWorker = tev(3, "run.steered", { preview: "Ambiguous", by: "router" });
  assert.equal(timelineItemTarget({ kind: "event", event: withoutWorker }), undefined);
});

test("running task rows show the last non-empty output line", () => {
  assert.equal(lastOutputLine("line-one\nlast-line\n\n"), "last-line");
  assert.equal(lastOutputLine("building\r 40%\r 80%  "), "80%");
  assert.equal(lastOutputLine("x".repeat(300)).startsWith("…"), true);
});
