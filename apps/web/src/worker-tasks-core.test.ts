import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendTaskOutput,
  isActiveTask,
  isFailedTask,
  lastOutputLine,
  mergeTaskList,
  orderTasks,
  TASK_TAIL_LIMIT,
  taskElapsed,
} from "./worker-tasks-core.ts";

test("task timers tick only for active statuses and freeze at completion", () => {
  const task = { id: "task-1", command: "echo ok", startedAt: 1000, status: "running" } as const;
  assert.equal(isActiveTask(task), true);
  assert.equal(isActiveTask({ ...task, status: "queued" }), true);
  assert.equal(isActiveTask({ ...task, status: "stopping" }), true);
  assert.equal(isActiveTask({ ...task, status: "cancelled" }), false);
  assert.equal(taskElapsed(task, 65_000), "01:04");
  assert.equal(taskElapsed({ ...task, status: "completed", endedAt: 1_300 }, 65_000), "00:00");
});

test("tail keeps recent output within a fixed bound", () => {
  assert.equal(appendTaskOutput("first\n", "second\n"), "first\nsecond\n");
  const tail = appendTaskOutput("x".repeat(TASK_TAIL_LIMIT), "last");
  assert.equal(tail.length, TASK_TAIL_LIMIT);
  assert.ok(tail.endsWith("last"));
});

test("failed tasks sort first, then running, then the rest newest first", () => {
  const make = (id: string, status: string, startedAt: number) =>
    ({ id, command: id, status, startedAt }) as Parameters<typeof orderTasks>[0][number];
  const ordered = orderTasks([
    make("done-old", "completed", 1),
    make("running", "running", 2),
    make("done-new", "completed", 3),
    make("timeout", "timed_out", 0),
  ]);
  assert.deepEqual(
    ordered.map(({ id }) => id),
    ["timeout", "running", "done-new", "done-old"],
  );
  assert.equal(isFailedTask({ status: "interrupted" }), true);
  assert.equal(isFailedTask({ status: "completed" }), false);
});

test("a refreshed list never moves a task back from ended to active", () => {
  const ended = { id: "a", command: "x", status: "completed", startedAt: 1, endedAt: 2 } as const;
  const stale = { id: "a", command: "x", status: "running", startedAt: 1 } as const;
  assert.deepEqual(mergeTaskList([ended], [stale]), [ended]);
  assert.deepEqual(mergeTaskList([stale], [ended]), [ended]);
});

test("a running task row shows the last non-empty output line", () => {
  assert.equal(lastOutputLine(""), "");
  assert.equal(lastOutputLine("line-one\nlast-line\n\n  \n"), "last-line");
  assert.equal(lastOutputLine("building\r 40%\r 80%  "), "80%");
  assert.equal(lastOutputLine("a\r\nb\r\n"), "b");
  const long = "x".repeat(300);
  const shown = lastOutputLine(long);
  assert.equal(shown.length, 201);
  assert.ok(shown.startsWith("…"));
});
