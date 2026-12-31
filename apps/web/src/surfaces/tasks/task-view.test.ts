import assert from "node:assert/strict";
import test from "node:test";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
} from "@eevee/protocol";
import {
  commandDisplayLabel,
  commandLabelParts,
  filterTasks,
  logStartByte,
  taskLookupId,
  taskResultMeta,
  taskWindow,
} from "./task-view.ts";

function task(status: BackgroundTaskStatus, n = 1): BackgroundTaskRecord {
  return { id: BackgroundTaskId.from(n), status, startedAt: 1000, command: `npm run check-${n}` };
}

test("command labels strip leading assignments, not arguments, and keep the distinguishing script", () => {
  const prefix = `env CI=1 CONFIG="with spaces" TMP='/my temp' node /tmp/${"projects/".repeat(20)}`;
  assert.equal(
    commandDisplayLabel(`${prefix}check-width.mjs --mobile`),
    "check-width.mjs --mobile",
  );
  assert.equal(commandDisplayLabel(`${prefix}check-color.mjs --dark`), "check-color.mjs --dark");
  assert.equal(
    commandDisplayLabel("  A= B=ok npm   run test KEY=value  "),
    "npm run test KEY=value",
  );
  assert.equal(commandDisplayLabel("git diff -- apps/web"), "git diff -- apps/web");
});

test("quoted Windows paths and long shared arguments keep the filename and meaningful suffix", () => {
  const command = String.raw`"C:\Program Files\nodejs\node.exe" "D:\a b\scripts\check-width.mjs" --mobile`;
  assert.equal(commandDisplayLabel(command), "check-width.mjs --mobile");
  const common = `node ./scripts/verify.mjs --filter=${"x".repeat(160)}`;
  const desktop = commandDisplayLabel(`${common} --desktop`);
  assert.notEqual(desktop, commandDisplayLabel(`${common} --mobile`));
  assert.match(desktop, /^verify\.mjs .*….*--desktop$/);
  assert.ok(desktop.length <= 80);
});

test("log redirection is recognizable without tail and exit boilerplate", () => {
  assert.equal(
    commandDisplayLabel(
      "npm run check >.reports/project/check-history.log 2>&1; result=$?; tail -22 .reports/project/check-history.log; exit $result",
    ),
    "npm run check > …/check-history.log",
  );
  assert.equal(commandDisplayLabel("echo 'hello; not a redirect'"), "echo 'hello; not a redirect'");
});

test("non-BMP arguments count as one character each without duplicating the command suffix", () => {
  const short = `echo ${"💡".repeat(40)}`;
  assert.equal(commandDisplayLabel(short), short);
  const long = commandDisplayLabel(`echo ${"💡".repeat(90)} --report`);
  assert.equal(Array.from(long).length, 72);
  assert.ok(long.isWellFormed() && long.endsWith("--report"));
});

test("command label parts leave normal commands whole and keep long command tails without a second ellipsis", () => {
  for (const short of ["npm run test", "git diff -- apps/web", 'node -e "console.log(43)"']) {
    assert.deepEqual(commandLabelParts(short), { start: commandDisplayLabel(short), end: "" });
  }

  const one = commandLabelParts('node -e "setTimeout(() => {}, 600000)" -- worker-transcript-sync');
  const two = commandLabelParts(
    'node -e "setTimeout(() => {}, 600000)" -- 老车站候车室逐字稿核对任务编号043',
  );
  assert.ok(one.end.length > 0 && two.end.length > 0);
  assert.notEqual(one.end, two.end);
  assert.ok(one.end.endsWith("script-sync") && two.end.endsWith("任务编号043"));
  assert.equal(
    one.start + one.end,
    'node -e "setTimeout(() => {}, 600000)" -- worker-transcript-sync',
  );
  assert.equal(
    two.start + two.end,
    'node -e "setTimeout(() => {}, 600000)" -- 老车站候车室逐字稿核对任务编号043',
  );

  const long = commandLabelParts(
    `node ./scripts/${"deep/".repeat(30)}verify.mjs --filter=${"x".repeat(120)} --mobile`,
  );
  assert.ok(long.start.length > 0 && long.end.endsWith("--mobile"));
  assert.ok(!long.start.includes("…"));

  const emoji = commandLabelParts(`echo ${"💡".repeat(60)} --done`);
  assert.ok(emoji.end.endsWith("--done") && !emoji.end.includes("…"));
  assert.ok(emoji.start.isWellFormed() && emoji.end.isWellFormed());
  assert.equal(emoji.start + emoji.end, `echo ${"💡".repeat(60)} --done`);
});

test("success is duration-only; wall time comes from actual start and end, never the last output", () => {
  const completed = { ...task("completed"), exitCode: 0, lastOutputAt: 1200 };
  assert.deepEqual(taskResultMeta({ ...completed, endedAt: 13000 }), {
    kind: "duration",
    duration: "00:12",
  });
  assert.equal(taskResultMeta({ ...completed, endedAt: 90_062_000 }).duration, "25:01:01");
  assert.equal(taskResultMeta({ ...completed, endedAt: 1000 }).duration, "00:00");
  assert.equal(taskResultMeta(completed, 6000).kind, "none");
  assert.equal(taskResultMeta({ ...completed, endedAt: 500 }).kind, "none");
});

test("failed tasks prefer an actual exit code; other statuses use the shared labels", () => {
  for (const status of ["failed", "timed_out", "interrupted"] as const) {
    assert.equal(taskResultMeta(task(status)).kind, "failedLabel");
    assert.deepEqual(taskResultMeta({ ...task(status), exitCode: 0, endedAt: 2200 }), {
      kind: "exitCode",
      exitCode: 0,
      duration: "00:01",
    });
  }
  for (const status of ["running", "queued", "stopping"] as const) {
    assert.deepEqual(taskResultMeta(task(status), 62000), {
      kind: "statusLabel",
      duration: "01:01",
    });
  }
  assert.equal(taskResultMeta(task("cancelled")).kind, "statusLabel");
});

test("filters use protocol states and a case-insensitive command or ID search without reordering", () => {
  const tasks = (
    [
      "running",
      "cancelled",
      "failed",
      "timed_out",
      "queued",
      "interrupted",
      "completed",
      "stopping",
    ] as const
  ).map((status, i) => task(status, i + 1));
  assert.deepEqual(filterTasks(tasks, "failed", ""), [tasks[2]]);
  assert.deepEqual(filterTasks(tasks, "timed_out", ""), [tasks[3]]);
  assert.deepEqual(filterTasks(tasks, "interrupted", ""), [tasks[5]]);
  assert.deepEqual(filterTasks(tasks, "all", " NpM "), tasks);
  assert.deepEqual(filterTasks([...tasks, task("completed", 71)], "all", "TASK-7"), [tasks[6]]);
  assert.deepEqual(filterTasks(tasks, "failed", "CHECK-7"), []);
});

test("only an exact task ID can trigger a historical lookup", () => {
  assert.equal(taskLookupId(" Task-51 "), BackgroundTaskId.from(51));
  assert.equal(taskLookupId("51"), BackgroundTaskId.from(51));
  for (const input of ["task-", "task-0", "run 51", "t-51", "task-51x", "1.0", "9999999999999999"])
    assert.equal(taskLookupId(input), undefined);
});

test("both views page through more than three matching tasks", () => {
  const tasks = Array.from({ length: 100 }, (_, i) => task("completed", i + 1));
  assert.deepEqual(taskWindow(tasks, 25), { rows: tasks.slice(0, 25), hasMore: true });
  assert.deepEqual(taskWindow(tasks, 50), { rows: tasks.slice(0, 50), hasMore: true });
  assert.deepEqual(taskWindow(tasks, 100), { rows: tasks, hasMore: false });
});

test("backward paging counts the visible tail in UTF-8 bytes, not JS characters", () => {
  assert.equal(logStartByte({ text: "中🙂\n", endByte: 108 }), 100);
  assert.equal(logStartByte({ text: "end", endByte: 3 }), 0);
});
