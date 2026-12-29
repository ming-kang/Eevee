import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BackgroundTaskId, type TaskNotification } from "@eevee/protocol";
import type { Prose, TranscriptItem, Worked } from "./transcript.ts";
import { findMatches } from "./transcript-targets.ts";
import { workerFocus } from "./worker-exchange.ts";
import {
  isPureSuccessResult,
  mergeWorkerTaskResults,
  taskResultLabel,
  taskResultState,
} from "./worker-task-notices.ts";

function notice(id: number, status: TaskNotification["status"] = "completed"): Prose {
  const command = `node .artifacts/t41/matrix.mjs --case-${id}`;
  return {
    kind: "notice",
    key: `${id}:0`,
    text: command,
    at: id * 100,
    task: {
      taskId: BackgroundTaskId.from(id),
      command,
      status,
      ...(status === "failed" && { exitCode: 1 }),
    },
  };
}

function work(key: string): Worked {
  return {
    kind: "worked",
    key: `worked:${key}`,
    steps: [{ key, name: "bash", output: "", status: "done" }],
    autoOpen: false,
    live: false,
    startedAt: 10,
  };
}

test("successful returns join consecutive work under its original key without replacing steps", () => {
  const before = work("before");
  const after = { ...work("after"), live: true, liveThinking: "Checking", startedAt: 350 };
  const results = [1, 2, 3, 4].map((id) => notice(id));
  const [initial] = mergeWorkerTaskResults([before, ...results, after]);
  assert.ok(initial?.kind === "worked");
  assert.equal(initial.key, before.key);
  assert.equal(initial.taskResults?.length, 4);
  assert.equal(initial.steps[0], before.steps[0]);
  assert.equal(initial.steps[1], after.steps[0]);
  assert.equal(initial.startedAt, before.startedAt);
  assert.equal(initial.live, true);
  assert.equal(initial.liveThinking, "Checking");
  assert.equal(before.taskResults, undefined);
  assert.equal(before.steps.length, 1);
  const rows = mergeWorkerTaskResults([initial, notice(4), notice(5), notice(5)]);
  assert.equal(rows.length, 1);
  const [joined] = rows;
  assert.ok(joined?.kind === "worked");
  assert.equal(joined.key, before.key);
  assert.deepEqual(
    joined.taskResults?.map(({ key }) => key),
    ["1:0", "2:0", "3:0", "4:0", "5:0"],
  );
  assert.equal(joined.taskResults?.[0]?.at, 100);
  assert.ok(joined.taskResults?.every((result) => !("durationMs" in result)));
  assert.equal(initial.taskResults?.length, 4);
});

test("an unsuccessful return breaks work, stays outside it and keeps its status and script", () => {
  for (const status of ["failed", "timed_out", "cancelled", "interrupted"] as const) {
    const problem = notice(3, status);
    assert.equal(isPureSuccessResult(problem), false);
    const rows = mergeWorkerTaskResults([
      work("first"),
      notice(1),
      notice(2),
      problem,
      notice(4),
      notice(5),
      work("last"),
    ]);
    const [first, card, last] = rows;
    assert.equal(rows.length, 3);
    assert.ok(first?.kind === "worked" && card?.kind === "notice" && last?.kind === "worked");
    assert.equal(card.key, problem.key);
    assert.deepEqual(
      first.taskResults?.map(({ status }) => status),
      ["completed", "completed"],
    );
    const issue = card.taskResults?.[0];
    assert.equal(issue?.status, status);
    assert.equal(issue?.exitCode, status === "failed" ? 1 : undefined);
    assert.equal(taskResultLabel(issue?.command ?? ""), "matrix.mjs --case-3");
    assert.deepEqual(
      [...(first.taskResults ?? []), ...(card.taskResults ?? [])].map(({ taskId }) => taskId),
      ["task-1", "task-2", "task-3", "task-4", "task-5"],
    );
    assert.equal(last.taskResults, undefined);
  }
});

test("a failure without an exit code shows the first line of the reason, not the model wrapper", () => {
  const task = notice(3, "failed").task;
  assert.ok(task);
  const failure = { ...task, exitCode: undefined, error: "  Killed by SIGTERM\r\nstack trace" };
  assert.equal(taskResultState(failure, "zh-CN"), "失败 · Killed by SIGTERM");
  assert.equal(taskResultState({ ...failure, error: "" }, "en"), "Failed");
  const rows = mergeWorkerTaskResults([{ ...notice(3), task: failure }, notice(4)]);
  assert.equal(findMatches(rows, "SIGTERM")[0]?.key, "3:0");
  assert.deepEqual(findMatches(rows, "stack trace"), []);
});

test("a previously grouped mixed return never hides its failure inside adjacent work", () => {
  const card = mergeWorkerTaskResults([notice(1), notice(2, "failed")]);
  const rows = mergeWorkerTaskResults([work("before"), ...card, work("after")]);
  assert.deepEqual(
    rows.map(({ kind }) => kind),
    ["worked", "notice", "worked"],
  );
});

test("a standalone result keeps its key as a mixed batch grows; transcript boundaries are hard stops", () => {
  const first = notice(1);
  assert.ok(isPureSuccessResult(first));
  for (const more of [[], [notice(2)], [notice(2), notice(3, "failed"), notice(4)]]) {
    const rows = mergeWorkerTaskResults([first, ...more]);
    assert.equal(rows.length, 1);
    const [card] = rows;
    assert.ok(card?.kind === "notice");
    assert.equal(card.key, first.key);
    assert.equal(card.taskResults?.length, more.length + 1);
  }
  const boundaries: TranscriptItem[] = [
    { kind: "assistant", key: "reply", text: "Update" },
    { kind: "user", key: "question", text: "What happened?" },
    { kind: "notice", key: "notice", text: "Pause" },
    { kind: "error", key: "error", text: "Unavailable" },
    { kind: "date", key: "day", date: "2026-12-30" },
    { kind: "gap", key: "gap", after: 1, before: 4 },
  ];
  for (const boundary of boundaries) {
    assert.equal(isPureSuccessResult(boundary), false);
    const rows = mergeWorkerTaskResults([work("a"), first, boundary, notice(4), work("b")]);
    assert.deepEqual(
      rows.map(({ key }) => key),
      ["worked:a", boundary.key, "4:0", "worked:b"],
    );
    assert.equal(rows[1], boundary);
  }
});

test("find and jump address every result by its original entry, including the first in a card", () => {
  const rows = mergeWorkerTaskResults([
    work("a"),
    notice(1),
    notice(2),
    notice(3, "failed"),
    notice(4),
  ]);
  const targets = [
    ["1:0", "worked:a"],
    ["2:0", "worked:a"],
    ["3:0", "3:0"],
    ["4:0", "3:0"],
  ];
  assert.deepEqual(
    findMatches(rows, "node .artifacts").map(({ key, groupKey }) => [key, groupKey]),
    targets,
  );
  for (const [key, groupKey] of targets) {
    assert.ok(key);
    assert.deepEqual(workerFocus(rows, key), { key: groupKey, stepKey: key });
  }
  assert.deepEqual(findMatches(rows, "退出码 1", "zh-CN"), [
    { key: "3:0", groupKey: "3:0", occurrence: 0 },
  ]);
  assert.deepEqual(
    findMatches(rows, "已完成", "zh-CN").map(({ key }) => key),
    ["1:0", "2:0", "4:0"],
  );
  assert.equal(findMatches(rows, "task-4")[0]?.key, "4:0");
});

test("a command preview isolates punctuation when clipped from the left and keeps its full title", () => {
  const source = readFileSync(new URL("./tool-step.tsx", import.meta.url), "utf8");
  assert.match(source, /<code className="tool-summary"[^>]*title=\{detail\}/);
  assert.match(
    source,
    /<span className="tool-command-tail">\s*<bdi dir="ltr">\{detail\.slice\(0, 512\)\}<\/bdi>/,
  );
});

test("labels discard shared paths and assignments without losing distinctive script arguments", () => {
  const label = taskResultLabel(
    'CI=1 DIR="path with spaces" node .artifacts/t41/check-width.mjs --mobile',
  );
  assert.equal(label, "check-width.mjs --mobile");
  assert.equal(taskResultLabel('node "C:\\QA Lab\\desktop.mjs" --dark'), "desktop.mjs --dark");
  assert.equal(taskResultLabel("npm run check"), "npm run check");
  const prefix = `node .artifacts/t41/matrix.mjs --data ${"x".repeat(120)} --browser `;
  const chromium = taskResultLabel(`${prefix}chromium`);
  assert.notEqual(chromium, taskResultLabel(`${prefix}firefox`));
  assert.match(chromium, /^matrix\.mjs .*….*chromium$/);
  assert.ok(chromium.length < 72);
});
