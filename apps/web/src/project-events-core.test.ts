import assert from "node:assert/strict";
import { test } from "node:test";
import type { EeveeEvent, ProjectState } from "@eevee/protocol";
import { type Translate, translate } from "./i18n-core.ts";
import {
  buildTimeline,
  describeEvent,
  foldProjectFrame,
  mergeTimelineEvents,
  pruneStripTasks,
  RECENT_TASK_MS,
  routerStripTasks,
  seedStripTasks,
  shortAge,
  stripSummary,
  taskLabel,
  ticketDetailKey,
  ticketEventsTouchTasks,
} from "./project-events-core.ts";

const TICKET = "tk-0a1b2c3d";

const base: ProjectState = {
  projectId: "demo",
  seq: 4,
  router: { activity: "idle" },
  today: [],
  tickets: [
    {
      id: TICKET,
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
  inbox: [],
};

function event(seq: number, partial: Record<string, unknown>): EeveeEvent {
  return { v: 1, seq, at: seq * 1000, ...partial } as EeveeEvent;
}

const en: Translate = (key, params) => translate("en", key, params);

test("folds events in order, skips duplicates and reports gaps", () => {
  const progress = event(5, {
    type: "progress.set",
    ticketId: TICKET,
    run: 1,
    data: { text: "Halfway" },
  });
  const step = foldProjectFrame(base, { type: "event", event: progress });
  assert.equal(step.state?.seq, 5);
  assert.equal(step.state?.tickets[0]?.progress, "Halfway");
  assert.deepEqual(step.signal, { type: "event", event: progress });

  const duplicate = foldProjectFrame(step.state, { type: "event", event: progress });
  assert.equal(duplicate.state, step.state);
  assert.equal(duplicate.signal, undefined);

  const gap = foldProjectFrame(step.state, {
    type: "event",
    event: event(9, { type: "progress.set", ticketId: TICKET, run: 1, data: { text: "Later" } }),
  });
  assert.equal(gap.gap, true);
  assert.equal(gap.state, step.state);

  const snapshot = foldProjectFrame(undefined, { type: "snapshot", seq: 4, state: base });
  assert.equal(snapshot.state, base);
  assert.equal(snapshot.signal?.type, "snapshot");
});

test("timeline groups by run, newest first, and merges progress and tasks", () => {
  const events = [
    event(1, { type: "ticket.created", ticketId: TICKET, data: { title: "Fix login", todos: [] } }),
    event(2, { type: "run.started", ticketId: TICKET, run: 1, data: {} }),
    event(3, { type: "progress.set", ticketId: TICKET, run: 1, data: { text: "a" } }),
    event(4, { type: "progress.set", ticketId: TICKET, run: 1, data: { text: "b" } }),
    event(5, {
      type: "task.started",
      ticketId: TICKET,
      run: 1,
      data: { taskId: "job-1", owner: "ticket", command: "npm test" },
    }),
    event(6, {
      type: "task.ended",
      ticketId: TICKET,
      run: 1,
      data: { taskId: "job-1", owner: "ticket", status: "failed", exitCode: 1, durationMs: 900 },
    }),
    event(7, {
      type: "run.ended",
      ticketId: TICKET,
      run: 1,
      data: { outcome: "failed", reason: "boom" },
    }),
    event(8, { type: "run.started", ticketId: TICKET, run: 2, data: {} }),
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
    first.map((item) => item.kind),
    ["event", "progress", "task", "event"],
  );
  const progress = first[1];
  assert.equal(progress?.kind === "progress" && progress.count, 2);
  const task = first[2];
  assert.ok(task?.kind === "task");
  assert.equal(taskLabel(task, en), "npm test · failed, exit code 1");
  const ended = first[3];
  assert.ok(ended?.kind === "event");
  assert.equal(describeEvent(ended.event, en), "Run failed: boom");
});

test("timeline merge dedupes by sequence and keeps order", () => {
  const a = event(1, { type: "run.started", ticketId: TICKET, run: 1, data: {} });
  const b = event(2, { type: "run.started", ticketId: TICKET, run: 2, data: {} });
  const merged = mergeTimelineEvents([b], [a, b]);
  assert.deepEqual(
    merged.map(({ seq }) => seq),
    [1, 2],
  );
  assert.equal(mergeTimelineEvents(merged, [a]), merged);
});

test("router strip tracks router tasks only and drops ended ones after a while", () => {
  const started = event(1, {
    type: "task.started",
    data: { taskId: "r1", owner: "router", command: "git fetch" },
  });
  const ticketTask = event(2, {
    type: "task.started",
    ticketId: TICKET,
    data: { taskId: "t1", owner: "ticket", command: "npm test" },
  });
  let tasks = routerStripTasks([], started, 1000);
  tasks = routerStripTasks(tasks, ticketTask, 1000);
  assert.deepEqual(
    tasks.map(({ taskId, command }) => [taskId, command]),
    [["r1", "git fetch"]],
  );
  const ended = event(3, {
    type: "task.ended",
    data: { taskId: "r1", owner: "router", status: "completed", exitCode: 0, durationMs: 2000 },
  });
  tasks = routerStripTasks(tasks, ended, 3000);
  assert.deepEqual(tasks[0]?.ended, { at: 3000, status: "completed", exitCode: 0 });
  assert.equal(pruneStripTasks(tasks, 3000 + RECENT_TASK_MS - 1), tasks);
  assert.deepEqual(pruneStripTasks(tasks, 3000 + RECENT_TASK_MS), []);
  assert.equal(ticketEventsTouchTasks(ticketTask, TICKET), true);
  assert.equal(ticketEventsTouchTasks(started, TICKET), false);
});

test("router strip summary counts failed first, then running, then finished", () => {
  const running = { taskId: "a", command: "sleep 9", startedAt: 1 };
  const done = { ...running, taskId: "b", ended: { at: 2, status: "completed", exitCode: 0 } };
  const failed = { ...running, taskId: "c", ended: { at: 3, status: "failed", exitCode: 2 } };
  assert.deepEqual(stripSummary([running, done, failed]), { label: "{count} failed", count: 1 });
  assert.deepEqual(stripSummary([running, done]), { label: "{count} running", count: 1 });
  assert.deepEqual(stripSummary([done]), { label: "{count} finished", count: 1 });
});

test("router strip seeds running and recently ended tasks from the task list", () => {
  const now = 10 * RECENT_TASK_MS;
  const seeded = seedStripTasks(
    [],
    [
      { id: "a", command: "sleep 9", status: "running", startedAt: now - 5000 },
      {
        id: "b",
        command: "make",
        status: "failed",
        startedAt: now - 4000,
        endedAt: now - 1000,
        exitCode: 2,
      },
      { id: "c", command: "old", status: "completed", startedAt: 1, endedAt: 2 },
    ],
    now,
  );
  assert.deepEqual(
    seeded.map(({ taskId, ended }) => [taskId, ended?.status]),
    [
      ["a", undefined],
      ["b", "failed"],
    ],
  );
});

test("ticket detail key changes on revision, status and run", () => {
  const ticket = { revision: 3, status: "running", run: { n: 2 } };
  assert.equal(ticketDetailKey(ticket), "3:running:2");
  assert.notEqual(ticketDetailKey({ ...ticket, status: "review" }), ticketDetailKey(ticket));
  assert.equal(ticketDetailKey({ revision: 1, status: "draft" }), "1:draft:0");
});

test("short ages read like 5m, 5h and 3d, and show a date after a week", () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  const minute = 60_000;
  assert.equal(shortAge(now - 10_000, now, "en"), "now");
  assert.equal(shortAge(now - 5 * minute, now, "en"), "5m");
  assert.equal(shortAge(now - 5 * 60 * minute, now, "en"), "5h");
  assert.equal(shortAge(now - 3 * 24 * 60 * minute, now, "en"), "3d");
  assert.equal(shortAge(new Date(2026, 10, 2).getTime(), now, "en"), "Nov 2");
  assert.equal(shortAge(now - 5 * 60 * minute, now, "zh-CN"), "5小时");
});
