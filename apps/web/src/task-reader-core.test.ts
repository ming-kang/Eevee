import assert from "node:assert/strict";
import { test } from "node:test";
import { BackgroundTaskId, type BackgroundTaskRecord } from "@eevee/protocol";
import { type Translate, translate } from "./i18n-core.ts";
import {
  appendTailChunk,
  filterTasksByMode,
  formatTaskStart,
  matchesTaskQuery,
  previewTaskOutput,
  splitTaskCommand,
  taskQuickMenuModel,
} from "./task-reader-core.ts";
import {
  activeTaskCount,
  orderTasks,
  partitionTasks,
  taskDisplayLabel,
  taskRowResult,
} from "./worker-tasks-core.ts";

function task(
  id: number,
  command: string,
  status: BackgroundTaskRecord["status"],
  startedAt: number,
  endedAt?: number,
): BackgroundTaskRecord {
  return {
    id: BackgroundTaskId.from(id),
    command,
    status,
    startedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
  } as BackgroundTaskRecord;
}

test("active tasks lead and failures are never hoisted above newer finished tasks", () => {
  const tasks = [
    task(1, "old-fail", "failed", 10, 20),
    task(2, "recent-ok", "completed", 50, 60),
    task(3, "mid-ok", "completed", 30, 40),
    task(4, "running-old", "running", 15),
    task(5, "recent-fail", "timed_out", 70, 75),
    task(6, "running-new", "running", 55),
  ];
  assert.deepEqual(
    partitionTasks(tasks).active.map((t) => t.command),
    ["running-new", "running-old"],
  );
  assert.deepEqual(
    orderTasks(tasks).map((t) => t.command),
    ["running-new", "running-old", "recent-fail", "recent-ok", "mid-ok", "old-fail"],
  );
});

test("the task entry counts the same active statuses as the reader, never loaded history", () => {
  const history = Array.from({ length: 12 }, (_, i) => task(i + 1, "build", "completed", 10, 20));
  const active = (["queued", "running", "stopping"] as const).map((status, i) =>
    task(20 + i, "test", status, 30),
  );
  const issues = (["failed", "interrupted", "timed_out", "cancelled"] as const).map((status, i) =>
    task(30 + i, "test", status, 10, 25),
  );
  assert.equal(activeTaskCount(history), 0);
  assert.equal(activeTaskCount([...active.slice(0, 2), ...history.slice(2)]), 2);
  const all = [...active, ...history, ...issues];
  assert.equal(activeTaskCount(all), 3);
  assert.deepEqual(filterTasksByMode(all, "active", ""), active);
  assert.deepEqual(filterTasksByMode(all, "failed", ""), issues.slice(0, 3));
});

test("task rows show elapsed time instead of a success label, never counting up after completion", () => {
  const t: Translate = (key, params) => translate("en", key, params);
  const done = task(1, "build", "completed", 1000);
  assert.deepEqual(taskRowResult({ ...done, endedAt: 62000, exitCode: 0 }, 95000, t), {
    label: undefined,
    elapsed: "01:01",
    detailExit: "Exit code 0",
  });
  assert.deepEqual(taskRowResult(done, 95000, t), {
    label: undefined,
    elapsed: undefined,
    detailExit: undefined,
  });
  for (const status of ["running", "queued", "stopping"] as const) {
    const row = taskRowResult({ ...done, status }, 95000, t);
    assert.equal(row.label?.toLowerCase(), status);
    assert.equal(row.elapsed, "01:34");
  }
});

test("task detail times distinguish starts and finishes in the same minute", () => {
  const start = new Date(2026, 11, 29, 11, 2, 3).getTime();
  assert.equal(formatTaskStart(start, "en"), "11:02:03");
  assert.equal(formatTaskStart(start + 7000, "zh-CN"), "11:02:10");
});

test("task rows prefer a failure exit code and preserve the status when no code was recorded", () => {
  const t: Translate = (key, params) => translate("zh-CN", key, params);
  const failed = task(1, "test", "failed", 1000, 4000);
  assert.equal(taskRowResult(failed, 95000, t).label, "失败");
  assert.equal(taskRowResult({ ...failed, status: "timed_out" }, 95000, t).label, "已超时");
  assert.equal(taskRowResult({ ...failed, status: "interrupted" }, 95000, t).label, "已中断");
  assert.equal(taskRowResult({ ...failed, status: "cancelled" }, 95000, t).label, "已取消");
  for (const status of ["failed", "timed_out", "interrupted"] as const) {
    assert.deepEqual(taskRowResult({ ...failed, status, exitCode: 1 }, 95000, t), {
      label: "退出码 1",
      elapsed: "00:03",
      detailExit: undefined,
    });
  }
});

test("task labels expose different scripts and arguments behind long shared prefixes", () => {
  const prefix = 'env MODE=test TMP="a b" node .artifacts/t41/';
  const commands = [
    "check-width.mjs --mobile",
    "check-width.mjs --desktop",
    "render.mjs",
    "matrix.mjs",
  ];
  const labels = commands.map((command) => taskDisplayLabel(prefix + command));
  assert.deepEqual(labels, commands);
  assert.equal(taskDisplayLabel("  npm    run  lint   "), "npm run lint");
  assert.equal(taskDisplayLabel("node --test a.test.ts"), "node --test a.test.ts");
  assert.equal(taskDisplayLabel("curl https://example.org/api"), "curl https://example.org/api");
  const windows = taskDisplayLabel(
    String.raw`$env:MODE="test"; node "C:\work space\tests\check width.mjs" --fr`,
  );
  assert.equal(windows, "check width.mjs --fr");
  const long = taskDisplayLabel(
    `node --conditions=eevee-source --test ${"test/".repeat(20)}find.test.ts --pattern=${"x".repeat(80)} --mobile`,
  );
  assert.ok(long.length <= 64 && long.includes("…"));
  assert.ok(long.includes("find.test.ts") && long.endsWith("--mobile"));
});

test("task search and mode filters match full command, stripped summary, and id", () => {
  const tasks = [
    task(11, "FOO=bar npm run build", "running", 5),
    task(12, "npm test", "failed", 4, 6),
    task(13, "npm run lint", "completed", 3, 4),
  ];
  assert.deepEqual(
    filterTasksByMode(tasks, "all", "build FOO=bar").map((t) => t.command),
    ["FOO=bar npm run build"],
  );
  assert.deepEqual(
    filterTasksByMode(tasks, "active", "").map((t) => t.id),
    [BackgroundTaskId.from(11)],
  );
  assert.deepEqual(
    filterTasksByMode(tasks, "failed", "task-12").map((t) => t.id),
    [BackgroundTaskId.from(12)],
  );
  const lintTask = tasks[2];
  assert.ok(lintTask);
  assert.equal(matchesTaskQuery(lintTask, "   "), true);
});

test("long environment and shell assignment prefixes are separated from command summary", () => {
  assert.deepEqual(splitTaskCommand("node --test a.test.ts"), { summary: "node --test a.test.ts" });
  assert.deepEqual(splitTaskCommand('EEVEE_HOME=/tmp/x FOO="a b" node --test a.test.ts'), {
    summary: "node --test a.test.ts",
    prefix: 'EEVEE_HOME=/tmp/x FOO="a b"',
  });
  assert.deepEqual(
    splitTaskCommand(
      'home=$(mktemp -d) && EEVEE_HOME="$home" node --conditions=eevee-source /tmp/x.mjs',
    ),
    {
      summary: "node --conditions=eevee-source /tmp/x.mjs",
      prefix: 'home=$(mktemp -d) && EEVEE_HOME="$home"',
    },
  );
  assert.deepEqual(splitTaskCommand("env NODE_ENV=production npm run build"), {
    summary: "npm run build",
    prefix: "env NODE_ENV=production",
  });
  assert.deepEqual(splitTaskCommand("FOO=1 npm test && npm run lint"), {
    summary: "npm test && npm run lint",
    prefix: "FOO=1",
  });
  assert.deepEqual(splitTaskCommand('FOO="unclosed'), { summary: 'FOO="unclosed' });
  assert.deepEqual(splitTaskCommand("FOO=bar"), { summary: "FOO=bar" });
});

test("bounded output preview shows tail lines first and expands and collapses cleanly", () => {
  const text = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n");
  const collapsed = previewTaskOutput(text, false, 4, 8);
  assert.equal(collapsed.text, "line-7\nline-8\nline-9\nline-10");
  assert.equal(collapsed.hiddenCount, 6);
  assert.equal(collapsed.collapsible, false);

  const expanded = previewTaskOutput(text, true, 4, 8);
  assert.equal(
    expanded.text,
    ["line-3", "line-4", "line-5", "line-6", "line-7", "line-8", "line-9", "line-10"].join("\n"),
  );
  assert.equal(expanded.hiddenCount, 2);
  assert.equal(expanded.collapsible, true);

  assert.deepEqual(previewTaskOutput("", true), {
    text: "",
    hiddenCount: 0,
    totalLines: 0,
    collapsible: false,
  });
});

test("quick menu model shows one state at a time and never shows empty while first load is pending", () => {
  const running = task(1, "node a.mjs", "running", 5);
  const finished = task(2, "npm test", "completed", 3, 4);
  assert.deepEqual(taskQuickMenuModel([], false), { kind: "loading" });
  assert.deepEqual(taskQuickMenuModel([], true), { kind: "empty" });

  const onlyPast = taskQuickMenuModel([finished], true);
  assert.equal(onlyPast.kind, "ready");
  assert.deepEqual(onlyPast.kind === "ready" ? onlyPast.active : null, []);
  assert.deepEqual(onlyPast.kind === "ready" ? onlyPast.recent : null, [finished]);

  const busy = Array.from({ length: 7 }, (_, i) => task(20 + i, `cmd-${i}`, "running", 10 + i));
  const ready = taskQuickMenuModel([...busy, finished], true);
  assert.equal(ready.kind, "ready");
  if (ready.kind === "ready") {
    assert.equal(ready.active.length, 4);
    assert.equal(ready.recent.length, 1);
  }
  assert.equal(running.status, "running");
});

test("tail output chunk tracking uses byte cursors rather than absolute end offsets", () => {
  const base = { text: "abc", cut: false, endByte: 100_000 };
  const next = appendTailChunk(
    base,
    { text: "def", fromByte: 100_000, endByte: 100_003 },
    32 * 1024,
  );
  assert.deepEqual(next, { text: "abcdef", cut: false, endByte: 100_003 });

  const gap = appendTailChunk(
    next,
    { text: "zzz", fromByte: 100_010, endByte: 100_013 },
    32 * 1024,
  );
  assert.equal(gap.cut, true);

  const capped = appendTailChunk(
    { text: "abcdef", cut: false, endByte: 6 },
    { text: "ghi", fromByte: 6, endByte: 9 },
    4,
  );
  assert.deepEqual(capped, { text: "fghi", cut: true, endByte: 9 });
});
