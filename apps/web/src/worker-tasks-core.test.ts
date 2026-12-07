import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendTaskOutput,
  isActiveTask,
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
