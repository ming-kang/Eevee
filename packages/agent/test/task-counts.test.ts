import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness, TaskId, TaskQuery, Tx } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  abortBackgroundTask,
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundTaskRecord,
  durableTaskIdOf,
  pendingTasksInTx,
  reconcileShellTaskCounts,
  runningTasksNote,
  ShellTaskCountsDoc,
  shellTaskCountsOf,
} from "../src/extensions/tasks/index.ts";
import { runTurn, textMessage, toolMessage, waitFor, withTempDir } from "./harness.ts";
import { boardTask, rawShellTasks, taskHarness, waitForRecord } from "./task-fixture.ts";

function instrumentTx(harness: Harness) {
  const original = harness.commit.bind(harness);
  const state = { taskReads: 0, scans: [] as TaskQuery[] };
  const patched = (change: (tx: Tx) => unknown, context: Context) =>
    original((tx) => {
      const wrapped = new Proxy(tx, {
        get(targetTx, key) {
          if (key === "task") {
            return (id: TaskId) => {
              state.taskReads++;
              return targetTx.task(id);
            };
          }
          if (key === "scanTasks") {
            return (query: TaskQuery, limit: number, cursor?: never) => {
              state.scans.push(query);
              return targetTx.scanTasks(query, limit, cursor);
            };
          }
          const value = Reflect.get(targetTx, key, targetTx);
          return typeof value === "function" ? value.bind(targetTx) : value;
        },
      });
      return change(wrapped);
    }, context);
  harness.commit = patched as typeof harness.commit;
  return {
    state,
    restore: () => {
      harness.commit = original;
    },
  };
}

test("pendingTasksInTx scans only Pi live statuses for owned background tasks", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    const { th } = await taskHarness(dir, { storage });
    try {
      const conv = await th.createConversation();
      for (let i = 0; i < 3; i++) {
        await runTurn(
          th,
          conv,
          [toolMessage("bash", { command: `echo inline-${i}` }), textMessage("inline done")],
          `inline ${i}`,
          { append: i > 0 },
        );
      }
      await runTurn(th, conv, [
        toolMessage("bash", { command: "echo quick-bg && exit 1", async: true }),
        textMessage("bg"),
      ]);
      const failed = await boardTask(th, conv.id, 0);
      await waitForRecord(th, conv.id, failed.id, "failed");
      await runTurn(
        th,
        conv,
        [toolMessage("bash", { command: "sleep 60", async: true }), textMessage("active")],
        "active bg",
        { append: true },
      );
      const active = await boardTask(th, conv.id, 1);
      await waitForRecord(th, conv.id, active.id, "running");

      const probe = instrumentTx(th.harness);
      let pending: BackgroundTaskRecord[] = [];
      try {
        pending = await th.harness.commit(
          (tx) => pendingTasksInTx(tx, conv.id),
          BACKGROUND_CONTEXT,
        );
      } finally {
        probe.restore();
      }

      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.id, active.id);
      assert.equal(probe.state.scans.length, 4);
      const notes = instrumentTx(th.harness);
      try {
        assert.match(
          (await runningTasksNote(th.harness, conv.id, BACKGROUND_CONTEXT)) ?? "",
          /sleep 60/,
        );
        assert.ok(
          notes.state.scans.every(({ status }) => status !== undefined && status !== "terminal"),
          "building current context does not scan the full task history",
        );
      } finally {
        notes.restore();
      }
      for (const query of probe.state.scans) {
        assert.equal(query.conversationId, conv.id);
        assert.equal(query.background, true);
        assert.ok(
          query.status === "pending" ||
            query.status === "running" ||
            query.status === "waiting" ||
            query.status === "sleeping",
          `unexpected status scan: ${query.status}`,
        );
      }
      assert.ok((await rawShellTasks(th, conv.id)).length >= 5);
      const scans: TaskQuery[] = [];
      const scan = storage.scanTasks.bind(storage);
      storage.scanTasks = (query, ...args) => {
        if (query.kind === BACKGROUND_SHELL_TASK_NAME) scans.push(query);
        return scan(query, ...args);
      };
      await runTurn(
        th,
        conv,
        [toolMessage("tasks", { action: "list", status: "active" }), textMessage("done")],
        "list active tasks",
        { append: true },
      );
      assert.ok(
        scans.length > 0 && scans.every((query) => query.status && query.status !== "terminal"),
        "an active-only tasks call must not read finished history",
      );
    } finally {
      await th.cleanup();
    }
  });
});

test("reconcileShellTaskCounts settles stale tracked ids by point task lookup only", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "exit 4", async: true }),
        textMessage("fail bg"),
      ]);
      const failed = await boardTask(th, conv.id, 0);
      await waitForRecord(th, conv.id, failed.id, "failed");
      await runTurn(
        th,
        conv,
        [toolMessage("bash", { command: "sleep 60", async: true }), textMessage("live bg")],
        "live bg",
        { append: true },
      );
      const live = await boardTask(th, conv.id, 1);
      await waitForRecord(th, conv.id, live.id, "running");

      await th.harness.commit(async (tx) => {
        const counts = await tx.doc(ShellTaskCountsDoc, conv.id);
        counts.activeTaskIds = [durableTaskIdOf(failed.id), durableTaskIdOf(live.id)];
        counts.failedTasks = 0;
      }, BACKGROUND_CONTEXT);

      const probe = instrumentTx(th.harness);
      try {
        const result = await reconcileShellTaskCounts(th.harness, [conv.id], BACKGROUND_CONTEXT);
        assert.deepEqual(result.get(conv.id), { activeTasks: 1, failedTasks: 1 });
      } finally {
        probe.restore();
      }

      assert.equal(probe.state.taskReads, 2);
      assert.deepEqual(probe.state.scans, []);
      const settled = await th.harness.snapshot(ShellTaskCountsDoc, conv.id, BACKGROUND_CONTEXT);
      assert.equal(settled?.activeTaskIds.length, 1);
      assert.equal(settled?.failedTasks, 1);
      await abortBackgroundTask(th.harness, durableTaskIdOf(live.id), "user", BACKGROUND_CONTEXT);
      await th.harness.waitForTask(durableTaskIdOf(live.id), BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("phase=run crash reopen settles interrupted once and keeps counts exact", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const first = await taskHarness(dir, { storage });
    const conv = await first.th.createConversation();
    await runTurn(first.th, conv, [
      toolMessage("bash", { command: "echo BEFORE_CRASH && sleep 60", async: true }),
      textMessage("started"),
    ]);
    const task = await boardTask(first.th, conv.id, 0);
    await waitForRecord(first.th, conv.id, task.id, "running");
    await first.th.harness.close(BACKGROUND_CONTEXT);
    await first.th.cleanup();

    const second = await taskHarness(dir, { storage });
    try {
      second.th.harness.resume();
      const record = await waitForRecord(second.th, conv.id, task.id, "interrupted");
      assert.ok(record.logPath !== undefined || record.error !== undefined);
      await waitFor(async () => {
        const counts = await second.th.harness.snapshot(
          ShellTaskCountsDoc,
          conv.id,
          BACKGROUND_CONTEXT,
        );
        return shellTaskCountsOf(counts).activeTasks === 0 && counts?.failedTasks === 1;
      }, "interrupted recovery counts converge");
    } finally {
      await second.th.cleanup();
    }
  });
});
