import assert from "node:assert/strict";
import { test } from "node:test";
import type { BackgroundTaskRecord } from "@eevee/protocol";
import type { TaskStreamEvent } from "@eevee/protocol/client";
import { INITIAL_TASK_LOG_STATE, reduceTaskLogState } from "./task-log-core.ts";

const task: BackgroundTaskRecord = {
  id: "bg-1",
  command: "echo hi",
  status: "running",
  startedAt: 1,
} as BackgroundTaskRecord;

const snapshot = (
  text: string,
  fromByte: number,
  endByte: number,
  totalBytes = endByte,
): TaskStreamEvent => ({
  type: "snapshot",
  task,
  output: {
    text,
    totalBytes,
    truncated: fromByte > 0,
    fromByte,
    endByte,
  },
});

const chunk = (
  text: string,
  fromByte: number,
  endByte: number,
  totalBytes = endByte,
): TaskStreamEvent => ({
  type: "chunk",
  text,
  fromByte,
  endByte,
  totalBytes,
});

test("task log reducer appends streamed chunks and reports end state", () => {
  let state = reduceTaskLogState(INITIAL_TASK_LOG_STATE, snapshot("tail-1", 100, 106));
  assert.deepEqual(state, {
    text: "tail-1",
    cut: true,
    totalBytes: 106,
    done: false,
    failed: false,
  });
  state = reduceTaskLogState(state, chunk("-2", 106, 108, 108));
  assert.equal(state.text, "tail-1-2");
  assert.equal(state.totalBytes, 108);

  const same = reduceTaskLogState(state, { type: "status", task });
  assert.equal(same, state);

  state = reduceTaskLogState(state, { type: "end", reason: "completed" });
  assert.equal(state.done, true);
  assert.equal(state.failed, false);
});

test("task log reducer caps retained text to the tail window and marks cuts", () => {
  let state = reduceTaskLogState(INITIAL_TASK_LOG_STATE, snapshot("abcdef", 0, 6), 5);
  assert.equal(state.text, "bcdef");
  assert.equal(state.cut, true);

  state = reduceTaskLogState(state, chunk("XYZ", 6, 9), 5);
  assert.equal(state.text, "efXYZ");
  assert.equal(state.cut, true);

  let closed = reduceTaskLogState(INITIAL_TASK_LOG_STATE, snapshot("", 0, 0), 5);
  closed = reduceTaskLogState(closed, { type: "end", reason: "closed" }, 5);
  assert.equal(closed.done, false);

  closed = reduceTaskLogState(closed, { type: "end", reason: "failed", message: "boom" }, 5);
  assert.equal(closed.done, true);
  assert.equal(closed.failed, true);

  const restarted = reduceTaskLogState(closed, snapshot("fresh", 0, 5), 5);
  assert.equal(restarted.failed, false);
  assert.equal(restarted.done, false);
  assert.equal(restarted.text, "fresh");
});
