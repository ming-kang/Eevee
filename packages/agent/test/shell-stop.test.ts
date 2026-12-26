import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, TaskId, Tx } from "@earendil-works/pi-durable";
import { ok } from "@earendil-works/pi-durable/env";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { type BackgroundTaskId, TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import {
  abortActiveShellTasks,
  abortBackgroundTask,
  durableTaskIdOf,
  type ShellResult,
  ShellTaskCountsDoc,
} from "../src/extensions/tasks/index.ts";
import { isOwnedShellTask } from "../src/index.ts";
import {
  conversationEntries,
  runTurn,
  textMessage,
  toolMessage,
  waitFor,
  withTempDir,
} from "./harness.ts";
import {
  boardTask,
  fakeEnv,
  hasNotification,
  rawShellTasks,
  taskHarness,
  taskRecord,
  waitForRecord,
} from "./task-fixture.ts";

test("durable cancel reason survives close before abort handler and notifies once on reopen", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const logPathFn = (conversationId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${conversationId}-${taskId}.log`);
    const base = fakeEnv(dir);
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const innerExec = base.env.exec.bind(base.env);
    base.env.exec = (command, opts, ctx) => {
      if (String(command).includes("hold-abort")) {
        return hold.then(() => ok({ exitCode: 0 }));
      }
      return innerExec(command, opts, ctx);
    };
    const first = await taskHarness(dir, { env: base.env, storage, logPath: logPathFn });
    const th1 = first.th;
    const conv = await th1.createConversation();
    const conversationId = conv.id;
    await runTurn(th1, conv, [
      toolMessage("bash", { command: "echo hold-abort && sleep 60", async: true }),
      textMessage("started"),
    ]);
    const { id } = await boardTask(th1, conversationId, 0);
    await waitForRecord(th1, conversationId, id, "running");

    const aborting = abortBackgroundTask(
      th1.harness,
      durableTaskIdOf(id),
      "user",
      BACKGROUND_CONTEXT,
    ).catch(() => undefined);
    await waitFor(async () => {
      const task = await th1.harness.getTask(durableTaskIdOf(id), BACKGROUND_CONTEXT);
      return task?.abortRequested === true;
    }, "abort mark committed before handler");
    const closingHarness = th1.harness.close(BACKGROUND_CONTEXT);
    releaseHold();
    await closingHarness;
    await aborting;

    const second = await taskHarness(dir, { env: base.env, storage, logPath: logPathFn });
    try {
      second.th.faux.setResponses([textMessage("noted")]);
      second.th.harness.resume();
      const record = await waitForRecord(second.th, conversationId, id, "cancelled");
      assert.equal(record.cancelReason, "user");
      const reopened = await second.th.harness.conversation(conversationId, BACKGROUND_CONTEXT);
      assert.ok(reopened);
      await reopened.waitForIdle(BACKGROUND_CONTEXT);
      const notes = (await conversationEntries(reopened)).filter(
        (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
      );
      assert.equal(notes.length, 1, JSON.stringify(notes.map((n) => n.data)));
      assert.equal((notes[0]?.data as { cancelReason?: string } | undefined)?.cancelReason, "user");
    } finally {
      await second.th.cleanup();
      await th1.cleanup();
    }
  });
});

test("abortActiveShellTasks uses inspect and cancels attached and background shells once", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "sleep 60", async: true }),
        textMessage("bg started"),
      ]);
      const bg = await boardTask(th, conv.id, 0);
      await waitForRecord(th, conv.id, bg.id, "running");

      th.faux.setResponses([toolMessage("bash", { command: "sleep 60" })]);
      await conv.submit({ type: "input", content: "attached" }, BACKGROUND_CONTEXT);
      let attachedId: TaskId | undefined;
      await waitFor(async () => {
        const tasks = await rawShellTasks(th, conv.id);
        const attached = tasks.find((t) => t.id !== durableTaskIdOf(bg.id));
        if (
          attached !== undefined &&
          isOwnedShellTask(attached, attached.conversationId, attached.id) &&
          attached.state.status === "running" &&
          attached.state.checkpoint.phase === "run" &&
          !attached.state.checkpoint.detached
        ) {
          attachedId = attached.id;
          return true;
        }
        return false;
      }, "attached shell running");
      assert.ok(attachedId !== undefined);

      const originalInspect = th.harness.inspect.bind(th.harness);
      let inspectCalls = 0;
      th.harness.inspect = (context: Context) => {
        inspectCalls++;
        return originalInspect(context);
      };
      th.faux.setResponses([textMessage("attached settled"), textMessage("bg settled")]);
      try {
        const count = await abortActiveShellTasks(th.harness, "shutdown", BACKGROUND_CONTEXT);
        assert.ok(count >= 2, `expected at least 2 active shell tasks, got ${count}`);
      } finally {
        th.harness.inspect = originalInspect;
      }

      const bgRecord = await waitForRecord(th, conv.id, bg.id, "cancelled");
      assert.equal(bgRecord.cancelReason, "shutdown");
      await waitFor(async () => {
        if (attachedId === undefined) return false;
        const task = await th.harness.getTask(attachedId, BACKGROUND_CONTEXT);
        return task?.state.status === "terminal";
      }, "attached shell terminal");
      assert.ok(attachedId !== undefined);
      const attachedTask = await th.harness.getTask(attachedId, BACKGROUND_CONTEXT);
      assert.equal(attachedTask?.state.status, "terminal");
      if (attachedTask?.state.status === "terminal") {
        const result = attachedTask.state.outcome.result as ShellResult | undefined;
        assert.equal(result?.cancelReason, "shutdown");
      }
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(inspectCalls >= 1, true);
      const notes = (await conversationEntries(conv)).filter(
        (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
      );
      assert.equal(notes.length, 1, "only the detached task should publish a completion notice");
    } finally {
      await th.cleanup();
    }
  });
});

test("closing signal rejects new shell tasks and blocks queued execution after slot release", async () => {
  await withTempDir(async (dir) => {
    const closing = new AbortController();
    const { th, spawned } = await taskHarness(dir, {
      closing: closing.signal,
      backgroundAfterMs: 60_000,
      maxActiveTotal: 1,
      maxActivePerConversation: 1,
    });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "sleep 60", async: true }),
        textMessage("blocker"),
      ]);
      const blocker = await boardTask(th, conv.id, 0);
      await waitForRecord(th, conv.id, blocker.id, "running");

      await runTurn(
        th,
        conv,
        [toolMessage("bash", { command: "echo NEVER_ASYNC_CLOSE", async: true }), textMessage("q")],
        "async queued",
        { append: true },
      );
      th.faux.appendResponses([
        toolMessage("bash", { command: "echo NEVER_SYNC_CLOSE" }),
        textMessage("sync settled"),
      ]);
      await conv.submit({ type: "input", content: "sync queued" }, BACKGROUND_CONTEXT);
      await waitFor(async () => {
        const tasks = await rawShellTasks(th, conv.id);
        return tasks.length === 3 && tasks.filter((t) => t.state.status !== "pending").length === 3;
      }, "queued tasks created");

      closing.abort();
      await th.harness.abortTask(durableTaskIdOf(blocker.id), BACKGROUND_CONTEXT);

      const afterClose = await runTurn(
        th,
        conv,
        [
          toolMessage("bash", { command: "echo NEW_AFTER_CLOSE", async: true }),
          textMessage("rejected"),
        ],
        "after close",
        { append: true },
      );
      const rejected = afterClose.find((entry) => entry.toolName === "bash");
      assert.ok(rejected);
      assert.equal(rejected.isError, true);

      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const tasks = await rawShellTasks(th, conv.id);
      assert.equal(tasks.length, 3);
      for (const task of tasks) {
        assert.equal(task.state.status, "terminal");
        if (task.id !== durableTaskIdOf(blocker.id)) {
          assert.notEqual(
            (task.state as { checkpoint?: { phase?: string } }).checkpoint?.phase,
            "run",
          );
        }
      }
      assert.equal(
        spawned.some((c) => c.includes("NEVER_ASYNC_CLOSE")),
        false,
      );
      assert.equal(
        spawned.some((c) => c.includes("NEVER_SYNC_CLOSE")),
        false,
      );
      assert.equal(
        spawned.some((c) => c.includes("NEW_AFTER_CLOSE")),
        false,
      );
    } finally {
      await th.cleanup();
    }
  });
});

test("committed stop intent before abortTask mark prevents execution after crash reopen", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const logPathFn = (conversationId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${conversationId}-${taskId}.log`);
    const firstEnv = fakeEnv(dir);
    const first = await taskHarness(dir, {
      env: firstEnv.env,
      storage,
      logPath: logPathFn,
      maxActiveTotal: 1,
      maxActivePerConversation: 1,
    });
    const th1 = first.th;
    const conv = await th1.createConversation();
    const conversationId = conv.id;
    await runTurn(th1, conv, [
      toolMessage("bash", { command: "sleep 60", async: true }),
      textMessage("blocker"),
    ]);
    const blocker = await boardTask(th1, conversationId, 0);
    await waitForRecord(th1, conversationId, blocker.id, "running");
    await runTurn(
      th1,
      conv,
      [
        toolMessage("bash", { command: "echo NEVER_RERUN_AFTER_CRASH", async: true }),
        textMessage("queued"),
      ],
      "queue",
      { append: true },
    );
    const queued = await boardTask(th1, conversationId, 1);
    await waitForRecord(th1, conversationId, queued.id, "queued");

    const crashingHarness = {
      commit: th1.harness.commit.bind(th1.harness),
      abortTask: () => Promise.reject(new Error("crash before abortTask")),
    };
    await assert.rejects(
      abortBackgroundTask(crashingHarness, durableTaskIdOf(queued.id), "user", BACKGROUND_CONTEXT),
      /crash before abortTask/,
    );
    const stillLive = await th1.harness.getTask(durableTaskIdOf(queued.id), BACKGROUND_CONTEXT);
    assert.equal(stillLive?.abortRequested, false);
    await th1.harness.close(BACKGROUND_CONTEXT);

    const secondEnv = fakeEnv(dir);
    const second = await taskHarness(dir, {
      env: secondEnv.env,
      storage,
      logPath: logPathFn,
      maxActiveTotal: 1,
      maxActivePerConversation: 1,
    });
    try {
      second.th.faux.setResponses([textMessage("noted user cancel")]);
      second.th.harness.resume();
      const record = await waitForRecord(second.th, conversationId, queued.id, "cancelled");
      assert.equal(record.cancelReason, "user");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(
        secondEnv.spawned.some((command) => command.includes("NEVER_RERUN_AFTER_CRASH")),
        false,
        `stopped task must not execute after reopen: ${JSON.stringify(secondEnv.spawned)}`,
      );
      const reopened = await second.th.harness.conversation(conversationId, BACKGROUND_CONTEXT);
      assert.ok(reopened);
      await reopened.waitForIdle(BACKGROUND_CONTEXT);
      const notes = (await conversationEntries(reopened)).filter(
        (entry) =>
          entry.kind === TASK_NOTIFICATION_ENTRY_KIND &&
          (entry.data as { taskId?: string } | undefined)?.taskId === queued.id,
      );
      assert.equal(notes.length, 1);
      assert.equal((notes[0]?.data as { cancelReason?: string } | undefined)?.cancelReason, "user");
    } finally {
      await second.th.cleanup();
      await th1.cleanup();
    }
  });
});

for (const scenario of ["stop committed", "stop intent read failure"] as const) {
  test(`run admission refuses to spawn: ${scenario}`, async () => {
    await withTempDir(async (dir) => {
      const { th, spawned } = await taskHarness(dir, { maxActiveTotal: 1 });
      try {
        const conv = await th.createConversation();
        await runTurn(th, conv, [
          toolMessage("bash", { command: "sleep 60", async: true }),
          textMessage("blocker"),
        ]);
        const blocker = await boardTask(th, conv.id, 0);
        await waitForRecord(th, conv.id, blocker.id, "running");
        const command = "echo SHOULD_NOT_RUN";
        await runTurn(
          th,
          conv,
          [toolMessage("bash", { command, async: true }), textMessage("target")],
          "queue target",
          { append: true },
        );
        const target = await boardTask(th, conv.id, 1);
        const id = durableTaskIdOf(target.id);

        type CommitWith = (
          change: (tx: Tx) => unknown,
          context: Context,
          scope?: { taskId?: TaskId },
          options?: unknown,
        ) => Promise<unknown>;
        const session = th.harness as unknown as { commitWith: CommitWith };
        const commit = session.commitWith.bind(session);
        let intercepted = false;
        session.commitWith = async (change, context, scope, options) => {
          if (scope?.taskId !== id || intercepted) return commit(change, context, scope, options);
          intercepted = true;
          if (scenario === "stop committed") {
            await abortBackgroundTask(
              {
                commit: th.harness.commit.bind(th.harness),
                abortTask: async () => "marked",
              },
              id,
              "user",
              context,
            );
            return commit(change, context, scope, options);
          }
          return commit(
            (tx) =>
              change(
                new Proxy(tx, {
                  get(target, key) {
                    const value = Reflect.get(target, key, target);
                    if (key !== "doc")
                      return typeof value === "function" ? value.bind(target) : value;
                    return (token: { definition: { kind: string } }, ...args: unknown[]) => {
                      if (token.definition.kind === "eevee.shell-cancel-reason")
                        throw new Error("injected stop-intent read failure");
                      return Reflect.apply(target.doc, target, [token, ...args]);
                    };
                  },
                }),
              ),
            context,
            scope,
            options,
          );
        };
        try {
          await th.harness.abortTask(durableTaskIdOf(blocker.id), BACKGROUND_CONTEXT);
          await th.harness.waitForTask(id, BACKGROUND_CONTEXT);
          assert.ok(intercepted);
          assert.ok(!spawned.some((item) => item.includes(command)));
          const record = await taskRecord(th, conv.id, target.id);
          if (scenario === "stop committed") {
            assert.equal(record?.status, "cancelled");
            assert.equal(record?.cancelReason, "user");
          } else {
            assert.equal(record?.status, "failed");
            assert.match(record?.error ?? "", /injected stop-intent read failure/);
            await waitFor(async () => {
              const counts = await th.harness.snapshot(
                ShellTaskCountsDoc,
                conv.id,
                BACKGROUND_CONTEXT,
              );
              return counts?.activeTaskIds.length === 0 && counts.failedTasks === 1;
            }, "a fault bypassing Shell finish is counted exactly once");
          }
        } finally {
          session.commitWith = commit;
        }
      } finally {
        await th.cleanup();
      }
    });
  });
}

for (const reason of ["user", "tool", "shutdown"] as const) {
  test(`phase=run stop intent (${reason}) committed before crash reopens as interrupted with source`, async () => {
    await withTempDir(async (dir) => {
      const storage = new MemoryStorage();
      storage.close = () => Promise.resolve();
      const logPathFn = (conversationId: ConversationId, taskId: BackgroundTaskId) =>
        join(dir, `${conversationId}-${taskId}.log`);
      const firstEnv = fakeEnv(dir);
      const first = await taskHarness(dir, { env: firstEnv.env, storage, logPath: logPathFn });
      const th1 = first.th;
      const conv = await th1.createConversation();
      const conversationId = conv.id;
      await runTurn(th1, conv, [
        toolMessage("bash", { command: "echo RUN_STOP && sleep 60", async: true }),
        textMessage("started"),
      ]);
      const { id } = await boardTask(th1, conversationId, 0);
      await waitForRecord(th1, conversationId, id, "running");

      await assert.rejects(
        abortBackgroundTask(
          {
            commit: th1.harness.commit.bind(th1.harness),
            abortTask: () => Promise.reject(new Error("crash before abortTask")),
          },
          durableTaskIdOf(id),
          reason,
          BACKGROUND_CONTEXT,
        ),
        /crash before abortTask/,
      );
      const beforeClose = await th1.harness.getTask(durableTaskIdOf(id), BACKGROUND_CONTEXT);
      assert.equal(beforeClose?.abortRequested, false);
      await th1.harness.close(BACKGROUND_CONTEXT);

      const secondEnv = fakeEnv(dir);
      const second = await taskHarness(dir, {
        env: secondEnv.env,
        storage,
        logPath: logPathFn,
      });
      try {
        second.th.faux.setResponses([textMessage("noted"), textMessage("again")]);
        second.th.harness.resume();
        const record = await waitForRecord(second.th, conversationId, id, "interrupted");
        assert.equal(record.cancelReason, reason, "known stop source must survive reopen");
        assert.match(record.error ?? "", /lost this task's execution handle/);
        assert.equal(
          secondEnv.spawned.some((command) => command.includes("RUN_STOP")),
          false,
          "phase=run task must never replay its command on recovery",
        );
        const reopened = await second.th.harness.conversation(conversationId, BACKGROUND_CONTEXT);
        assert.ok(reopened);
        await reopened.waitForIdle(BACKGROUND_CONTEXT);
        await new Promise((resolve) => setTimeout(resolve, 50));
        const notes = (await conversationEntries(reopened)).filter(
          (entry) =>
            entry.kind === TASK_NOTIFICATION_ENTRY_KIND &&
            (entry.data as { taskId?: string } | undefined)?.taskId === id,
        );
        if (reason === "tool") {
          assert.equal(notes.length, 0, "tool stop stays silent across crash recovery");
        } else {
          assert.equal(notes.length, 1, `${reason} stop notification survives reopen`);
          const data = notes[0]?.data as { status?: string; cancelReason?: string } | undefined;
          assert.equal(data?.status, "interrupted");
          assert.equal(data?.cancelReason, reason);
        }
      } finally {
        await second.th.cleanup();
        await th1.cleanup();
      }
    });
  });
}

test("closing-triggered env.exec rejection settles cancelled rather than failed", async () => {
  await withTempDir(async (dir) => {
    const closing = new AbortController();
    const base = fakeEnv(dir);
    const innerExec = base.env.exec.bind(base.env);
    base.env.exec = (command, opts, ctx) => {
      if (!String(command).includes("reject-on-abort")) return innerExec(command, opts, ctx);
      return new Promise((_, reject) => {
        const fail = () => reject(new Error("exec rejected on abort signal"));
        if (ctx?.abortSignal?.aborted) fail();
        else ctx?.abortSignal?.addEventListener("abort", fail, { once: true });
      });
    };
    const { th } = await taskHarness(dir, { env: base.env, closing: closing.signal });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "echo reject-on-abort", async: true }),
        textMessage("started"),
      ]);
      const { id } = await boardTask(th, conv.id, 0);
      await waitForRecord(th, conv.id, id, "running");
      closing.abort();
      await waitFor(
        async () => {
          const task = await th.harness.getTask(durableTaskIdOf(id), BACKGROUND_CONTEXT);
          return task?.state.status === "terminal";
        },
        "closing-cancelled task terminal",
        5_000,
      );
      const record = await taskRecord(th, conv.id, id);
      assert.equal(record?.status, "cancelled", JSON.stringify(record));
      assert.equal(record?.cancelReason, "shutdown");
      const counts = await th.harness.snapshot(ShellTaskCountsDoc, conv.id, BACKGROUND_CONTEXT);
      assert.equal(counts?.failedTasks ?? 0, 0);
      assert.equal(counts?.activeTaskIds.length, 0);
    } finally {
      await th.cleanup();
    }
  });
});

test("shutdown respects a committed tool stop even before abortTask reaches the process", async () => {
  await withTempDir(async (dir) => {
    const closing = new AbortController();
    const { th } = await taskHarness(dir, { closing: closing.signal });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "sleep 60", async: true }),
        textMessage("started"),
      ]);
      const { id } = await boardTask(th, conv.id, 0);
      await waitForRecord(th, conv.id, id, "running");
      await abortBackgroundTask(
        { commit: th.harness.commit.bind(th.harness), abortTask: async () => "marked" },
        durableTaskIdOf(id),
        "tool",
        BACKGROUND_CONTEXT,
      );
      closing.abort();
      const record = await waitForRecord(th, conv.id, id, "cancelled");
      assert.equal(record.cancelReason, "tool");
      assert.equal(await hasNotification(conv), false);
    } finally {
      await th.cleanup();
    }
  });
});

test("concurrent stop intents keep first writer reason and matching notification policy", async () => {
  for (const [first, second] of [
    ["user", "tool"],
    ["tool", "user"],
  ] as const) {
    await withTempDir(async (dir) => {
      const { th } = await taskHarness(dir);
      try {
        const conv = await th.createConversation();
        await runTurn(th, conv, [
          toolMessage("bash", { command: "sleep 60", async: true }),
          textMessage("started"),
        ]);
        const { id } = await boardTask(th, conv.id, 0);
        await waitForRecord(th, conv.id, id, "running");
        const durableId = durableTaskIdOf(id);

        const gateA = Promise.withResolvers<void>();
        const gateB = Promise.withResolvers<void>();
        const enteredA = Promise.withResolvers<void>();
        const enteredB = Promise.withResolvers<void>();
        const wrap = (gate: Promise<void>, entered: typeof enteredA) => ({
          commit: th.harness.commit.bind(th.harness),
          abortTask: async (taskId: TaskId, context: Context) => {
            entered.resolve();
            await gate;
            return th.harness.abortTask(taskId, context);
          },
        });

        const firstStop = abortBackgroundTask(
          wrap(gateA.promise, enteredA),
          durableId,
          first,
          BACKGROUND_CONTEXT,
        );
        await enteredA.promise;
        const secondStop = abortBackgroundTask(
          wrap(gateB.promise, enteredB),
          durableId,
          second,
          BACKGROUND_CONTEXT,
        );
        await enteredB.promise;
        th.faux.setResponses([textMessage("noted user")]);
        gateB.resolve();
        gateA.resolve();
        await Promise.all([firstStop, secondStop]);

        const record = await waitForRecord(th, conv.id, id, "cancelled");
        assert.equal(record.cancelReason, first);
        await conv.waitForIdle(BACKGROUND_CONTEXT);
        const notes = (await conversationEntries(conv)).filter(
          (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
        );
        assert.equal(notes.length, first === "user" ? 1 : 0, `${first} over ${second} policy`);
      } finally {
        await th.cleanup();
      }
    });
  }
});

test("a command that already succeeded before abortTask keeps its real success result", async () => {
  await withTempDir(async (dir) => {
    const base = fakeEnv(dir);
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof base.env.exec>>>();
    const entered = Promise.withResolvers<void>();
    const innerExec = base.env.exec.bind(base.env);
    base.env.exec = (command, opts, ctx) => {
      if (!String(command).includes("finish-success-race")) return innerExec(command, opts, ctx);
      entered.resolve();
      return gate.promise;
    };
    const { th } = await taskHarness(dir, { env: base.env });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "echo finish-success-race", async: true }),
        textMessage("started"),
      ]);
      const { id } = await boardTask(th, conv.id, 0);
      await entered.promise;

      await assert.rejects(
        abortBackgroundTask(
          {
            commit: th.harness.commit.bind(th.harness),
            abortTask: () => Promise.reject(new Error("abortTask not delivered yet")),
          },
          durableTaskIdOf(id),
          "user",
          BACKGROUND_CONTEXT,
        ),
        /abortTask not delivered/,
      );
      gate.resolve(ok({ exitCode: 0 }));
      const record = await waitForRecord(th, conv.id, id, "completed");
      assert.equal(record.exitCode, 0);
      assert.notEqual(record.status, "cancelled");
    } finally {
      gate.resolve(ok({ exitCode: 0 }));
      await th.cleanup();
    }
  });
});
