import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  EeveeEvent,
  EeveeEventOf,
  ProjectState,
  Ticket,
  TicketSummary,
} from "@eevee/protocol";
import { workerStatusLabel } from "./board.ts";
import { type Translate, translate } from "./i18n-core.ts";
import {
  buildTimeline,
  describeEvent,
  foldProjectFrame,
  mergeTicketDetail,
  RECENT_TASK_MS,
  recentTasks,
  routerTaskEvent,
  shortAge,
  stripSummary,
  taskLabel,
  ticketEventsTouchTasks,
  ticketMentionsStale,
  timelineItemTarget,
} from "./project-events-core.ts";
import {
  appendTaskOutput,
  applyTaskEvent,
  isActiveTask,
  isFailedTask,
  lastOutputLine,
  mergeTaskList,
  orderTasks,
  replaceTaskList,
  TASK_TAIL_LIMIT,
  taskElapsed,
  updateTaskList,
} from "./worker-tasks-core.ts";

const TICKET = "tk-0a1b2c3d";
const base: ProjectState = {
  projectId: "demo",
  seq: 4,
  router: { activity: "idle" },
  today: [],
  tickets: [
    {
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
    },
  ],
  questions: [],
};
const event = (seq: number, partial: Record<string, unknown>): EeveeEvent =>
  ({ v: 1, seq, at: seq * 1000, ...partial }) as EeveeEvent;
const tev = (seq: number, type: string, data: unknown, run = 1) =>
  event(seq, { type, ticketId: TICKET, run, data });
const en: Translate = (key, params) => translate("en", key, params);

test("folds events in order, skips duplicates, and reports gaps", () => {
  const edited = tev(5, "ticket.edited", {
    fields: ["title"],
    specVersion: 2,
    title: "New login",
  });
  const step = foldProjectFrame(base, { type: "event", event: edited });
  assert.equal(step.state?.tickets[0]?.specVersion, 2);
  assert.equal(step.state?.tickets[0]?.title, "New login");
  assert.deepEqual(step.signal, { type: "event", event: edited });
  const duplicate = foldProjectFrame(step.state, { type: "event", event: edited });
  assert.equal(duplicate.state, step.state);
  assert.equal(duplicate.signal, undefined);
  const gap = foldProjectFrame(step.state, {
    type: "event",
    event: tev(9, "ticket.edited", { fields: ["body"], specVersion: 3 }),
  });
  assert.equal(gap.gap, true);
  assert.equal(foldProjectFrame(undefined, { type: "snapshot", seq: 4, state: base }).state, base);
});

test("finishing an event replay refreshes dependent views even without new events", () => {
  const frame = { type: "live", router: base.router } as const;
  assert.equal(foldProjectFrame(base, frame).signal, undefined);
  const resumed = foldProjectFrame(base, frame, true);
  assert.deepEqual(resumed.signal, { type: "snapshot", state: resumed.state });
});

test("ticket mentions refresh on Router turns and reconnects only on the newest page", () => {
  const replay = foldProjectFrame(base, { type: "live", router: base.router }, true);
  assert.ok(replay.signal);
  for (const signal of [
    { type: "event", event: event(5, { type: "router.run.started", data: {} }) },
    {
      type: "event",
      event: event(6, { type: "router.run.ended", data: { outcome: "completed" } }),
    },
    { type: "snapshot", state: base },
    replay.signal,
  ] as const) {
    assert.equal(ticketMentionsStale(signal), true);
    assert.equal(ticketMentionsStale(signal, 20), false);
  }
});

test("worker and Board activity do not invalidate ticket mentions", () => {
  for (const unrelated of [
    tev(5, "run.started", {}),
    tev(6, "run.ended", { outcome: "review" }),
    tev(7, "ticket.edited", { fields: ["body"], specVersion: 2 }),
    tev(8, "ticket.mentioned", { date: "2026-01-01", nodeId: "node-1" }),
  ]) {
    assert.equal(ticketMentionsStale({ type: "event", event: unrelated }), false);
  }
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

test("starting or stopping a peer updates the snapshot without a fake Ticket transition in the timeline", () => {
  const dispatched = tev(5, "ticket.status", { from: "running", to: "running" }, 2);
  const started = tev(6, "run.started", {}, 2);
  const stopping = tev(7, "ticket.status", { from: "running", to: "running" }, 1);
  const ended = tev(8, "run.ended", { outcome: "stopped" }, 1);
  const { state } = foldProjectFrame(base, { type: "event", event: dispatched });
  assert.equal(state?.tickets[0]?.run?.n, 2);
  const timeline = buildTimeline([dispatched, started, stopping, ended]);
  assert.deepEqual(
    timeline.map((group) => group.items),
    [[{ kind: "event", event: started }], [{ kind: "event", event: ended }]],
  );
});

test("SSE marks older reports before the Ticket detail reloads, without blank progress rows", () => {
  const change = event(5, {
    type: "ticket.edited",
    ticketId: TICKET,
    data: { fields: ["body"], specVersion: 2 },
  });
  const clear = event(6, { type: "progress.set", ticketId: TICKET, data: { text: "" } });
  const { state } = foldProjectFrame(base, { type: "event", event: change });
  assert.equal(state?.tickets[0]?.specVersion, 2);
  assert.deepEqual(buildTimeline([change, clear])[0]?.items, [{ kind: "event", event: change }]);
});

test("a Worker finishing refreshes its tasks and the ticket's newly detached services", () => {
  const reported = event(1, {
    type: "run.ended",
    ticketId: TICKET,
    conversationId: 11,
    run: 1,
    data: { outcome: "review", durationMs: 50 },
  });
  assert.equal(ticketEventsTouchTasks(reported, TICKET, 11), true);
  assert.equal(ticketEventsTouchTasks(reported, TICKET), true);
  assert.equal(ticketEventsTouchTasks(reported, TICKET, 22), false);
  assert.equal(ticketEventsTouchTasks(reported, "another-ticket"), false);
});

test("recent task strip derives from authoritative records and summarizes", () => {
  const started = event(1, {
    type: "task.started",
    data: { taskId: "r1", owner: "router", command: "git fetch" },
  });
  const ticketTask = event(2, {
    type: "task.started",
    ticketId: TICKET,
    run: 1,
    conversationId: 11,
    data: { taskId: "t1", owner: "ticket", command: "npm test" },
  });
  assert.equal(routerTaskEvent(started), true);
  assert.equal(routerTaskEvent(ticketTask), false);
  assert.equal(ticketEventsTouchTasks(ticketTask, TICKET, 11), true);
  assert.equal(ticketEventsTouchTasks(ticketTask, TICKET, 22), false);
  const active = applyTaskEvent([], started);
  assert.deepEqual(active, [
    { id: "r1", command: "git fetch", status: "running", startedAt: 1000 },
  ]);
  const ended = event(3, {
    type: "task.ended",
    data: { taskId: "r1", owner: "router", status: "completed", exitCode: 0, durationMs: 2000 },
  });
  const finished = applyTaskEvent(active, ended);
  assert.deepEqual(finished, [
    {
      id: "r1",
      command: "git fetch",
      status: "completed",
      startedAt: 1000,
      endedAt: 3000,
      exitCode: 0,
    },
  ]);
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

test("live task events survive snapshot gaps and never un-end", () => {
  const endedBeforeSnapshot = event(5, {
    type: "task.ended",
    data: { taskId: "late", owner: "router", status: "failed", exitCode: 2, durationMs: 2000 },
  });
  const ended = applyTaskEvent([], endedBeforeSnapshot);
  assert.deepEqual(ended, [
    {
      id: "late",
      command: "late",
      status: "failed",
      startedAt: 3000,
      endedAt: 5000,
      exitCode: 2,
    },
  ]);
  const stale = { id: "late", command: "late", status: "running", startedAt: 3000 } as const;
  assert.deepEqual(mergeTaskList(ended, [stale]), ended);
  assert.deepEqual(mergeTaskList(ended, []), ended);
  assert.deepEqual(replaceTaskList(ended, [stale]), ended);
  assert.deepEqual(replaceTaskList(ended, []), []);
  const duplicateStart = event(6, {
    type: "task.started",
    data: { taskId: "late", owner: "router", command: "late" },
  });
  assert.equal(applyTaskEvent(ended, duplicateStart), ended);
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
  const summary = {
    ...base.tickets[0],
    title: "Current title",
    specVersion: 3,
    status: "running",
    revision: 4,
    activeTasks: 2,
    failedTasks: 0,
  } as TicketSummary;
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

test("report description events describe live updates without touching the original text", () => {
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
  assert.deepEqual(mergeTaskList([ended], [stale]), [ended]);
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
