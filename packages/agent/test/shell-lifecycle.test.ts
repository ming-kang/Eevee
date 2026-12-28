import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { BackgroundTaskId, type ShellToolDetails } from "@eevee/protocol";
import {
  abortActiveShellTasks,
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundTaskRecord,
  backgroundTaskRecordFromTask,
  durableTaskIdOf,
  killConversationTask,
  readTaskOutput,
  type ShellResult,
  ShellTaskCountsDoc,
  TaskLogUnavailableError,
} from "../src/extensions/tasks/index.ts";
import { isOwnedBackgroundShellTask } from "../src/index.ts";
import {
  resultText,
  runTurn,
  textMessage,
  toolMessage,
  toolResults,
  waitFor,
  withTempDir,
} from "./harness.ts";
import {
  boardRecords,
  boardTask,
  fakeEnv,
  hasNotification,
  notificationOf,
  rawShellTasks,
  releaseCommand,
  taskHarness,
  taskIdFromText,
  taskRecord,
  waitForRecord,
} from "./task-fixture.ts";

test("conversation.abort() spares background tasks; abort({background:true}) kills them", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      const started = await runTurn(th, conversation, [
        toolMessage("bash", { command: "sleep 60", async: true }),
        textMessage("running it"),
      ]);
      const bash = started.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      const id = taskIdFromText(resultText(bash));
      await waitForRecord(th, conversation.id, id, "running");
      await conversation.abort(BACKGROUND_CONTEXT);
      assert.equal((await taskRecord(th, conversation.id, id))?.status, "running");
      await conversation.abort(BACKGROUND_CONTEXT, { background: true });
      const record = await waitForRecord(th, conversation.id, id, "cancelled");
      assert.equal(record.cancelReason, "abort");
      assert.ok(record.endedAt !== undefined);
      assert.equal(await hasNotification(conversation), false);
      assert.equal(th.faux.state.callCount, 2);
    } finally {
      await th.cleanup();
    }
  });
});

test("shell tasks inject project values without recording them", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const exec = env.exec.bind(env);
    const marker = "synthetic-private-value";
    let received: string | undefined;
    env.exec = (command, opts, context) => {
      received = opts?.env?.LAB_MARKER;
      return exec(command, opts, context);
    };
    const { th } = await taskHarness(dir, {
      env,
      shellEnvironment: () => ({ revision: "initial", values: { LAB_MARKER: marker } }),
    });
    try {
      const conversation = await th.createConversation();
      await runTurn(th, conversation, [
        toolMessage("bash", { command: "echo ok" }),
        textMessage("done"),
      ]);
      assert.equal(received, marker);
      const tasks = await rawShellTasks(th, conversation.id);
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0]?.state.status, "terminal");
      assert.equal(JSON.stringify(tasks).includes(marker), false);
    } finally {
      await th.cleanup();
    }
  });
});

test("invalid environment values are not copied into spawn errors", async () => {
  await withTempDir(async (dir) => {
    const marker = "synthetic-invalid-value";
    const { th, spawned } = await taskHarness(dir, {
      shellEnvironment: () => ({ revision: "invalid", values: { LAB_MARKER: `${marker}\0` } }),
    });
    try {
      const conversation = await th.createConversation();
      const [result] = await runTurn(th, conversation, [
        toolMessage("bash", { command: "echo ok" }),
        textMessage("done"),
      ]);
      assert.deepEqual(spawned, []);
      assert.ok(result?.isError);
      assert.equal(
        JSON.stringify(await rawShellTasks(th, conversation.id)).includes(marker),
        false,
      );
    } finally {
      await th.cleanup();
    }
  });
});

test("host restart recovers a running task as interrupted and reads finished logs from disk", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const logPathFn = (conversationId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${conversationId}-${taskId}.log`);
    const { env } = fakeEnv(dir);
    const first = await taskHarness(dir, { env, storage, logPath: logPathFn });
    const th1 = first.th;
    const conversation = await th1.createConversation();
    const conversationId = conversation.id;
    await runTurn(th1, conversation, [
      toolMessage("bash", {
        command: `node -e "for (let i = 1; i <= 40; i++) console.log('line-' + String(i).padStart(2, '0') + '-' + 'x'.repeat(16))"`,
        async: true,
      }),
      textMessage("started"),
      textMessage("finished"),
    ]);
    const finishedId = (await boardTask(th1, conversationId, 0)).id;
    const finishedRecord = await waitForRecord(th1, conversationId, finishedId, "completed");
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(finishedRecord.logPath && existsSync(finishedRecord.logPath));
    await runTurn(
      th1,
      conversation,
      [toolMessage("bash", { command: "sleep 600", async: true }), textMessage("running it")],
      "again",
      { append: true },
    );
    const interruptedId = (await boardTask(th1, conversationId, 1)).id;
    assert.notEqual(interruptedId, finishedId);
    await waitForRecord(th1, conversationId, interruptedId, "running");
    await th1.harness.close(BACKGROUND_CONTEXT);
    const relocated = (conv: ConversationId, id: BackgroundTaskId) =>
      join(dir, `new-${conv}-${id}.log`);
    const interruptedLogPath = relocated(conversationId, interruptedId);
    await writeFile(interruptedLogPath, "partial log\n");
    await writeFile(relocated(conversationId, finishedId), "new home\n");

    const second = await taskHarness(dir, { env, storage, logPath: relocated });
    const th2 = second.th;
    try {
      th2.faux.setResponses([textMessage("recovered")]);
      th2.harness.resume();
      const interrupted = await waitForRecord(th2, conversationId, interruptedId, "interrupted");
      assert.match(interrupted.error ?? "", /restarted/);
      assert.equal(interrupted.logPath, interruptedLogPath);

      const moved = await boardTask(th2, conversationId);
      assert.equal((await readTaskOutput(moved)).text, "new home\n");
      assert.ok((await readTaskOutput(finishedRecord, {})).text.includes("line-40-"));

      const reopened = await th2.harness.conversation(conversationId, BACKGROUND_CONTEXT);
      assert.ok(reopened);
      await waitFor(() => hasNotification(reopened), "interruption notification");
      const notification = await notificationOf(reopened);
      const data = notification?.data as { status?: string; taskId?: string } | undefined;
      assert.equal(data?.status, "interrupted");
      assert.equal(data?.taskId, interruptedId);
      const notice = JSON.stringify(notification?.model ?? []);
      assert.ok(notice.includes(JSON.stringify(interruptedLogPath).slice(1, -1)), notice);
      assert.ok(notice.includes("12 bytes"), notice);
      assert.equal(await readFile(interruptedLogPath, "utf8"), "partial log\n");
      await reopened.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(th2.faux.state.callCount, 1);

      await rm(relocated(conversationId, finishedId));
      await assert.rejects(
        readTaskOutput(moved, {}),
        (error) =>
          error instanceof TaskLogUnavailableError &&
          error.code === "log_unavailable" &&
          error.taskId === finishedId &&
          error.logPath === moved.logPath,
      );
      const results = await runTurn(
        th2,
        reopened,
        [
          toolMessage("tasks", { action: "read", taskId: finishedId }),
          textMessage("saw missing log"),
        ],
        "read again",
        { append: true },
      );
      const readRes = results.find((entry) => entry.toolName === "tasks");
      assert.ok(readRes);
      assert.equal(readRes.isError, true);
      assert.ok(
        readRes.diagnostics?.some((d) => d.severity === "error" && d.code === "log_unavailable"),
        JSON.stringify(readRes.diagnostics),
      );
    } finally {
      await th2.cleanup();
      await th1.cleanup();
    }
  });
});

test("slots enforce admission limits, queued tasks promote, and killing queued tasks never spawns them", async () => {
  await withTempDir(async (dir) => {
    const { th, spawned } = await taskHarness(dir, {
      maxActivePerConversation: 2,
      maxActiveTotal: 3,
    });
    const longCmd = "sleep 60";
    try {
      const conv1 = await th.createConversation();
      const results1 = await runTurn(th, conv1, [
        toolMessage("bash", { command: longCmd, async: true }),
        toolMessage("bash", { command: longCmd, async: true }),
        toolMessage("bash", { command: "echo promoted-conv1", async: true }),
        textMessage("conv1 queued"),
      ]);
      const bashResults = results1.filter((entry) => entry.toolName === "bash");
      assert.equal(bashResults.length, 3);
      const c1Records = await boardRecords(th, conv1.id);
      assert.equal(c1Records.length, 3);
      for (const entry of bashResults) {
        assert.match(resultText(entry), /^Submitted background task task-[1-9][0-9]*\./);
      }
      await waitFor(async () => {
        const statuses = await Promise.all(
          c1Records.map((record) => taskRecord(th, conv1.id, record.id)),
        );
        return (
          statuses.filter((record) => record?.status === "running").length === 2 &&
          statuses.filter((record) => record?.status === "queued").length === 1
        );
      }, "conv1 two running and one queued");
      const statuses1 = await Promise.all(
        c1Records.map((record) => taskRecord(th, conv1.id, record.id)),
      );
      const c1Third = statuses1.find((record) => record?.status === "queued");
      const running1 = statuses1.filter((record) => record?.status === "running");
      assert.ok(c1Third);
      assert.equal(running1.length, 2);
      const [c1First, c1Second] = running1;
      assert.ok(c1First && c1Second);
      const queuedConv1 = bashResults.find((entry) => resultText(entry).includes(c1Third.id));
      assert.ok(queuedConv1);

      const conv2 = await th.createConversation();
      const results2 = await runTurn(
        th,
        conv2,
        [
          toolMessage("bash", { command: longCmd, async: true }),
          toolMessage("bash", { command: "echo promoted-conv2", async: true }),
          toolMessage("bash", { command: "echo NEVER_SPAWN_USER", async: true }),
          textMessage("conv2 queued"),
        ],
        "go2",
        { append: true },
      );
      const conv2Bash = results2.filter((entry) => entry.toolName === "bash");
      assert.equal(conv2Bash.length, 3);
      for (const entry of conv2Bash) {
        assert.match(resultText(entry), /^Submitted background task task-[1-9][0-9]*\./);
      }
      const c2Records = await boardRecords(th, conv2.id);
      assert.equal(c2Records.length, 3);
      await waitFor(async () => {
        const statuses = await Promise.all(
          c2Records.map((record) => taskRecord(th, conv2.id, record.id)),
        );
        return (
          statuses.filter((record) => record?.status === "running").length === 1 &&
          statuses.filter((record) => record?.status === "queued").length === 2
        );
      }, "conv2 one running and two queued");
      const statuses2 = (
        await Promise.all(c2Records.map((record) => taskRecord(th, conv2.id, record.id)))
      ).filter((record): record is BackgroundTaskRecord => record !== undefined);
      const c2Running = statuses2.find((record) => record.status === "running");
      const c2Queued = statuses2.filter((record) => record.status === "queued");
      assert.ok(c2Running && c2Queued.length === 2);
      const promoted2 = c2Records.find((record) => record.command === "echo promoted-conv2");
      assert.ok(promoted2);
      const c2Second = promoted2;
      const c2Third = c2Queued.find((record) => record.id !== c2Second.id);
      assert.ok(c2Third);
      assert.ok(conv2Bash.some((entry) => resultText(entry).includes(c2Second.id)));
      assert.ok(conv2Bash.some((entry) => resultText(entry).includes(c2Third.id)));

      await runTurn(
        th,
        conv1,
        [
          toolMessage("tasks", { action: "kill", taskId: c1Third.id }),
          textMessage("killed queued conv1"),
        ],
        "kill queued",
        { append: true },
      );
      const cancelledQueued = await waitForRecord(th, conv1.id, c1Third.id, "cancelled");
      assert.equal(cancelledQueued.cancelReason, "tool");
      assert.equal((await readTaskOutput(cancelledQueued, {})).totalBytes, 0);
      assert.equal(cancelledQueued.logPath, undefined);

      th.faux.appendResponses([
        textMessage("noted user cancel"),
        textMessage("conv2 noted promoted"),
      ]);
      const queuedThird = await waitForRecord(th, conv2.id, c2Third.id, "queued");
      const killRes = await killConversationTask(
        th.harness,
        conv2.id,
        queuedThird.id,
        "user",
        BACKGROUND_CONTEXT,
      );
      assert.equal(killRes.status, "cancelled");
      assert.equal(killRes.record?.cancelReason, "user");
      await waitFor(() => hasNotification(conv2), "user-cancelled queued task notification");

      const firstKill = await killConversationTask(
        th.harness,
        conv1.id,
        c1First.id,
        "tool",
        BACKGROUND_CONTEXT,
      );
      assert.equal(firstKill.status, "cancelled");
      const promotedConv2 = await waitForRecord(th, conv2.id, c2Second.id, "completed");
      assert.equal(promotedConv2.exitCode, 0);
      assert.ok((await readTaskOutput(promotedConv2, {})).text.includes("promoted-conv2"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(
        spawned.some((c) => c.includes("promoted-conv1") || c.includes("NEVER_SPAWN_USER")),
        false,
        `queued cancelled tasks must never spawn: ${JSON.stringify(spawned)}`,
      );
      await conv1.waitForIdle(BACKGROUND_CONTEXT);
      await conv2.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("aborting a queued durable task cancels it without starting the command", async () => {
  await withTempDir(async (dir) => {
    const { th, spawned } = await taskHarness(dir, { maxActiveTotal: 1 });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "sleep 60", async: true }),
        textMessage("blocker"),
      ]);
      await waitForRecord(th, conv.id, (await boardTask(th, conv.id, 0)).id, "running");
      await runTurn(
        th,
        conv,
        [toolMessage("bash", { command: "echo queued-never", async: true }), textMessage("queued")],
        "queue",
        { append: true },
      );
      const queued = await boardTask(th, conv.id, 1);
      await waitForRecord(th, conv.id, queued.id, "queued");
      await th.harness.abortTask(durableTaskIdOf(queued.id), BACKGROUND_CONTEXT);
      const record = await waitForRecord(th, conv.id, queued.id, "cancelled");
      assert.equal(record.cancelReason, "abort");
      assert.equal(record.logPath, undefined);
      assert.equal(
        spawned.some((command) => command.includes("echo queued-never")),
        false,
      );
      assert.equal(await hasNotification(conv), false);
    } finally {
      await th.cleanup();
    }
  });
});

for (const rotated of [false, true]) {
  test(`restart interrupts the holder and ${rotated ? "rejects a stale" : "runs a matching"} queued shell environment`, async () => {
    await withTempDir(async (dir) => {
      const storage = new MemoryStorage();
      storage.close = () => Promise.resolve();
      const logPath = (conversationId: ConversationId, taskId: BackgroundTaskId) =>
        join(dir, `${conversationId}-${taskId}.log`);
      const { env, spawned } = fakeEnv(dir);
      let revision = "initial";
      const shellEnvironment = () => ({ revision, values: { LAB_VALUE: `synthetic-${revision}` } });
      const first = await taskHarness(dir, {
        env,
        storage,
        logPath,
        maxActiveTotal: 1,
        shellEnvironment,
      });
      const conv = await first.th.createConversation();
      const conversationId = conv.id;
      await runTurn(first.th, conv, [
        toolMessage("bash", { command: "sleep 60", async: true }),
        textMessage("blocker"),
      ]);
      const holder = await boardTask(first.th, conversationId, 0);
      await waitForRecord(first.th, conversationId, holder.id, "running");
      await runTurn(
        first.th,
        conv,
        [
          toolMessage("bash", { command: "echo queued-after-restart", async: true }),
          textMessage("queued"),
        ],
        "queue",
        { append: true },
      );
      const queued = await boardTask(first.th, conversationId, 1);
      await waitForRecord(first.th, conversationId, queued.id, "queued");
      await first.th.harness.close(BACKGROUND_CONTEXT);

      if (rotated) revision = "replaced";
      const second = await taskHarness(dir, {
        env,
        storage,
        logPath,
        maxActiveTotal: 1,
        shellEnvironment,
      });
      try {
        second.th.faux.setResponses([textMessage("note1"), textMessage("note2")]);
        second.th.harness.resume();
        await waitForRecord(second.th, conversationId, holder.id, "interrupted");
        if (rotated) {
          const rejected = await waitForRecord(second.th, conversationId, queued.id, "failed");
          assert.match(rejected.error ?? "", /environment changed/);
          assert.deepEqual(spawned, ["sleep 60"]);
          return;
        }
        const completed = await waitForRecord(second.th, conversationId, queued.id, "completed");
        assert.equal(completed.exitCode, 0);
        assert.ok((await readTaskOutput(completed, {})).text.includes("queued-after-restart"));
      } finally {
        await second.th.cleanup();
        await first.th.cleanup();
      }
    });
  });
}

test("stopping the conversation aborts a running foreground command", async () => {
  await withTempDir(async (dir) => {
    const { th, spawned } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      th.faux.setResponses([toolMessage("bash", { command: "sleep 60" })]);
      await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
      await waitFor(() => spawned.length === 1, "foreground spawn");
      assert.deepEqual(await boardRecords(th, conv.id), []);
      await conv.abort(BACKGROUND_CONTEXT);
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      const bash = (await toolResults(conv)).find((entry) => entry.toolName === "bash");
      assert.equal(bash?.isError, true);
      assert.deepEqual(await boardRecords(th, conv.id), []);
    } finally {
      await th.cleanup();
    }
  });
});

test("a handed-off command reports interrupted after a restart instead of running again", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const { env, spawned } = fakeEnv(dir);
    const first = await taskHarness(dir, { env, storage, backgroundAfterMs: 25 });
    const conv = await first.th.createConversation();
    await runTurn(first.th, conv, [
      toolMessage("bash", { command: "echo early && sleep 60" }),
      textMessage("moved"),
    ]);
    const { id } = await boardTask(first.th, conv.id);
    await first.th.harness.close(BACKGROUND_CONTEXT);
    const second = await taskHarness(dir, { env, storage, backgroundAfterMs: 25 });
    try {
      second.th.faux.setResponses([textMessage("noted")]);
      second.th.harness.resume();
      await waitForRecord(second.th, conv.id, id, "interrupted");
      assert.equal(spawned.length, 1);
    } finally {
      await second.th.cleanup();
      await first.th.cleanup();
    }
  });
});

test("projects shutting down together keep their own cancel reasons", async () => {
  await withTempDir(async (dir) => {
    const harnesses = await Promise.all(
      ["a", "b"].map((name) =>
        taskHarness(dir, { logPath: (conv, task) => join(dir, name, `${conv}-${task}.log`) }),
      ),
    );
    try {
      const started = await Promise.all(
        harnesses.map(async ({ th }) => {
          const conv = await th.createConversation();
          await runTurn(th, conv, [
            toolMessage("bash", { command: "sleep 60", async: true }),
            textMessage("started"),
          ]);
          const { id } = await boardTask(th, conv.id);
          await waitForRecord(th, conv.id, id, "running");
          th.faux.setResponses([textMessage("noted")]);
          return { th, conv, id };
        }),
      );
      assert.equal(started[0]?.id, started[1]?.id);
      await Promise.all(
        started.map(({ th }) => abortActiveShellTasks(th.harness, "shutdown", BACKGROUND_CONTEXT)),
      );
      for (const { th, conv, id } of started) {
        const record = await taskRecord(th, conv.id, id);
        assert.equal(record?.cancelReason, "shutdown");
      }
    } finally {
      for (const { th } of harnesses) await th.cleanup();
    }
  });
});

test("async submission publishes the active count in the same commit as the task ID", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    const counts: number[] = [];
    const observation = th.harness.observeCommits({
      advance: ({ changes }) => {
        if (
          !changes.some(
            (c) =>
              c.type === "task" &&
              c.value.kind === BACKGROUND_SHELL_TASK_NAME &&
              c.value.state.status === "pending",
          )
        )
          return;
        for (const change of changes) {
          if (
            change.type === "document" &&
            change.kind !== "retire" &&
            change.record.kind === ShellTaskCountsDoc.definition.kind
          ) {
            if (Array.isArray(change.value.activeTaskIds))
              counts.push(change.value.activeTaskIds.length);
          }
        }
      },
      end: () => {},
    });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "sleep 60", async: true }),
        textMessage("submitted"),
      ]);
      assert.deepEqual(counts, [1]);
    } finally {
      observation.detach();
      await th.cleanup();
    }
  });
});

test("a durable run checkpoint precedes every shell side effect", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const { th } = await taskHarness(dir, { env });
    const running = new Set<string>();
    const unprotected: string[] = [];
    const exec = env.exec.bind(env);
    env.exec = (command, opts, context) => {
      if (!running.has(String(command))) unprotected.push(String(command));
      return exec(command, opts, context);
    };
    const observation = th.harness.observeCommits({
      advance: ({ changes }) => {
        for (const change of changes) {
          if (change.type !== "task" || change.value.kind !== BACKGROUND_SHELL_TASK_NAME) continue;
          const record = backgroundTaskRecordFromTask(change.value);
          if (record.status === "running") running.add(record.command);
        }
      },
      end: () => {},
    });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "echo inline" }),
        toolMessage("bash", { command: "echo submitted", async: true }),
        textMessage("done"),
        textMessage("noted"),
      ]);
      await waitForRecord(th, conv.id, (await boardTask(th, conv.id)).id, "completed");
      assert.equal(running.size, 2);
      assert.deepEqual(unprotected, []);
    } finally {
      observation.detach();
      await th.cleanup();
    }
  });
});

test("execution timeout applies from actual execution after queue wait", async () => {
  await withTempDir(async (dir) => {
    const base = fakeEnv(dir);
    const execCalls: Array<{ timeout?: number }> = [];
    const innerExec = base.env.exec.bind(base.env);
    base.env.exec = (command, opts, ctx) => {
      if (String(command).includes("timeout-marker")) {
        execCalls.push({ ...(opts?.timeout === undefined ? {} : { timeout: opts.timeout }) });
      }
      return innerExec(command, opts, ctx);
    };
    const { th } = await taskHarness(dir, {
      env: base.env,
      backgroundAfterMs: 5_000,
      maxActiveTotal: 1,
      maxActivePerConversation: 1,
    });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "wait-for timeout-blocker && echo tb-done", async: true }),
        textMessage("blocker"),
      ]);
      const blocker = await boardTask(th, conv.id, 0);
      await waitForRecord(th, conv.id, blocker.id, "running");

      const turnPromise = runTurn(
        th,
        conv,
        [
          toolMessage("bash", { command: "timeout-marker", timeout: 0.05 }),
          textMessage("inline after queue"),
        ],
        "run timed command",
        { append: true },
      );
      await waitFor(
        async () => (await rawShellTasks(th, conv.id)).length === 2,
        "timed command queued",
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(execCalls.length, 0, "timed command must not execute while queued");
      await releaseCommand(dir, "timeout-blocker");
      const results = await turnPromise;
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal(bash.isError, false, resultText(bash));
      assert.equal((bash.details as ShellToolDetails | undefined)?.timedOut, undefined);
      assert.equal(execCalls.length, 1);
      assert.equal(execCalls[0]?.timeout, 0.05);
    } finally {
      await th.cleanup();
    }
  });
});

test("attached running shell interrupted on restart is invisible and never replayed", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const { env, spawned } = fakeEnv(dir);
    const logPath = (convId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${convId}-${taskId}.log`);
    const first = await taskHarness(dir, {
      env,
      storage,
      logPath,
      backgroundAfterMs: 60_000,
    });
    const conv = await first.th.createConversation();
    first.th.faux.setResponses([toolMessage("bash", { command: "sleep 600" })]);
    await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);

    await waitFor(async () => {
      const tasks = await rawShellTasks(first.th, conv.id);
      const t = tasks[0];
      return (
        t !== undefined &&
        t.state.status === "running" &&
        (t.state.checkpoint as { phase?: string }).phase === "run"
      );
    }, "attached shell running in phase run");
    const before = (await rawShellTasks(first.th, conv.id))[0];
    assert.ok(before);
    assert.equal(isOwnedBackgroundShellTask(before, conv.id, before.id), false);
    assert.deepEqual(await boardRecords(first.th, conv.id), []);
    await first.th.harness.close(BACKGROUND_CONTEXT);

    const second = await taskHarness(dir, {
      env,
      storage,
      logPath,
      backgroundAfterMs: 60_000,
    });
    try {
      second.th.faux.setResponses([textMessage("recovered")]);
      second.th.harness.resume();
      await waitFor(async () => {
        const t = await second.th.harness.getTask(before.id, BACKGROUND_CONTEXT);
        return t?.state.status === "terminal";
      }, "attached shell terminal after restart");
      const after = await second.th.harness.getTask(before.id, BACKGROUND_CONTEXT);
      assert.ok(after && after.state.status === "terminal");
      if (after?.state.status !== "terminal") return;
      const outcome = after.state.outcome;
      assert.equal(
        outcome.status === "completed" ? (outcome.result as ShellResult).status : "other",
        "interrupted",
      );
      assert.equal(isOwnedBackgroundShellTask(after, conv.id, after.id), false);
      assert.deepEqual(await boardRecords(second.th, conv.id), []);
      assert.equal(spawned.filter((c) => c.includes("sleep 600")).length, 1);
      const reopened = await second.th.harness.conversation(conv.id, BACKGROUND_CONTEXT);
      assert.ok(reopened);
      await reopened.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(await hasNotification(reopened), false);
    } finally {
      await second.th.cleanup();
      await first.th.cleanup();
    }
  });
});

test("turn abort cancels an attached queued command without spawning it", async () => {
  await withTempDir(async (dir) => {
    const { th, spawned } = await taskHarness(dir, {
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

      th.faux.setResponses([
        toolMessage("bash", { command: "echo NEVER_ATTACHED_QUEUED && sleep 60" }),
      ]);
      await conv.submit({ type: "input", content: "go attached" }, BACKGROUND_CONTEXT);
      await waitFor(
        async () => (await rawShellTasks(th, conv.id)).length === 2,
        "attached queued task created",
      );
      const attachedRaw = (await rawShellTasks(th, conv.id)).find(
        (task) => BackgroundTaskId.from(task.id) !== blocker.id,
      );
      assert.ok(attachedRaw);
      assert.equal(isOwnedBackgroundShellTask(attachedRaw, conv.id, attachedRaw.id), false);

      await conv.abort(BACKGROUND_CONTEXT);
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(async () => {
        const t = await th.harness.getTask(attachedRaw.id, BACKGROUND_CONTEXT);
        return t?.state.status === "terminal";
      }, "attached queued task terminal after turn abort");
      assert.equal(
        spawned.some((c) => c.includes("NEVER_ATTACHED_QUEUED")),
        false,
      );
      const board = await boardRecords(th, conv.id);
      assert.deepEqual(
        board.map((record) => record.id),
        [blocker.id],
      );
      const counts = await th.harness.snapshot(ShellTaskCountsDoc, conv.id, BACKGROUND_CONTEXT);
      assert.equal(counts?.activeTaskIds.length, 1);
    } finally {
      await th.cleanup();
    }
  });
});
