import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, LiveDoc } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  BackgroundTaskId,
  type ShellToolDetails,
  TASK_NOTIFICATION_ENTRY_KIND,
} from "@eevee/protocol";
import {
  createTasksExtension,
  durableTaskIdOf,
  getConversationTask,
  killConversationTask,
  listConversationTasks,
  observeConversationTask,
  openTaskStream,
  readTaskOutput,
  ShellTaskCountsDoc,
} from "../src/extensions/tasks/index.ts";
import { handoffConversationTask, isOwnedBackgroundShellTask } from "../src/index.ts";
import {
  conversationEntries,
  createTestHarness,
  resultText,
  runTurn,
  type TestHarness,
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
  rawShellTasks,
  releaseCommand,
  taskHarness,
  taskIdFromText,
  taskRecord,
  waitForRecord,
} from "./task-fixture.ts";

async function attachedShellId(th: TestHarness, conv: Conversation): Promise<BackgroundTaskId> {
  let id: BackgroundTaskId | undefined;
  await waitFor(async () => {
    const live = await th.harness.snapshot(LiveDoc, conv.id, BACKGROUND_CONTEXT);
    const details = live?.tools?.[0]?.details as ShellToolDetails | undefined;
    if (details?.kind === "shell" && details.backgrounded === false) id = details.taskId;
    return id !== undefined;
  }, "a live shell with an attached task ID");
  assert.ok(id);
  return id;
}

test("backgroundAfterMs 0 disables automatic handoff for a slow sync command", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 0 });
    try {
      const conversation = await th.createConversation();
      const results = await runTurn(th, conversation, [
        toolMessage("bash", {
          command: "node -e \"setTimeout(() => console.log('slow-inline-ok'), 90)\"",
        }),
        textMessage("done"),
      ]);
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal(bash.isError, false);
      assert.ok(resultText(bash).includes("slow-inline-ok"));
      const details = bash.details as ShellToolDetails | undefined;
      assert.equal(details?.taskId, undefined);
      assert.equal(
        (await listConversationTasks(th.harness, conversation.id, BACKGROUND_CONTEXT)).length,
        0,
      );
      assert.equal(await hasNotification(conversation), false);
    } finally {
      await th.cleanup();
    }
  });
});

test("foreground bash hands off to a background task after backgroundAfterMs", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 30 });
    try {
      const conversation = await th.createConversation();
      const results = await runTurn(th, conversation, [
        toolMessage("bash", {
          command:
            'echo before-handoff && node -e "setTimeout(() => {}, 90)" && echo after-handoff',
        }),
        textMessage("moved"),
        textMessage("task done"),
      ]);
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal(bash.isError, false);
      assert.ok(resultText(bash).includes("before-handoff"), resultText(bash));
      const id = taskIdFromText(resultText(bash));
      const record = await waitForRecord(th, conversation.id, id, "completed");
      assert.equal(record.exitCode, 0);
      const read = await readTaskOutput(record, {});
      assert.ok(read.text.includes("before-handoff"), read.text);
      assert.ok(read.text.includes("after-handoff"), read.text);
      await waitFor(() => hasNotification(conversation), "task notification entry");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("a queued command hands off with full capacity, keeps its queue turn and notifies once", async () => {
  await withTempDir(async (dir) => {
    const { th, spawned } = await taskHarness(dir, {
      backgroundAfterMs: 60,
      maxActivePerConversation: 1,
      maxActiveTotal: 1,
    });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "wait-for blocker-gate && echo blocker-done", async: true }),
        textMessage("blocker submitted"),
      ]);
      const blocker = await boardTask(th, conv.id, 0);
      await waitForRecord(th, conv.id, blocker.id, "running");

      const turn = await runTurn(
        th,
        conv,
        [
          toolMessage("bash", { command: "wait-for second-gate && echo second-done" }),
          textMessage("queued handoff handle"),
          textMessage("noticed completion"),
          textMessage("noticed second"),
        ],
        "run queued sync command",
        { append: true },
      );
      const second = await boardTask(th, conv.id, 1);
      assert.equal(second.status, "queued");
      const bash = turn.find(
        (entry) => entry.toolName === "bash" && resultText(entry).includes(second.id),
      );
      assert.ok(bash, JSON.stringify(turn.map(resultText)));
      assert.equal((bash.details as ShellToolDetails | undefined)?.backgrounded, true);
      assert.equal(spawned.filter((command) => command.includes("second-done")).length, 0);

      await releaseCommand(dir, "blocker-gate");
      await waitForRecord(th, conv.id, blocker.id, "completed");
      await waitFor(
        () => spawned.some((command) => command.includes("second-done")),
        "queued task promoted after blocker finished",
      );
      await releaseCommand(dir, "second-gate");
      await waitForRecord(th, conv.id, second.id, "completed");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      const allNotices = (await conversationEntries(conv)).filter(
        (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
      );
      assert.equal(
        allNotices.filter((entry) => JSON.stringify(entry.data).includes(second.id)).length,
        1,
      );
      assert.equal(spawned.filter((command) => command.includes("second-done")).length, 1);
    } finally {
      await th.cleanup();
    }
  });
});

test("commands finishing around the handoff deadline always report success exactly once", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 30 });
    try {
      for (let round = 0; round < 40; round += 1) {
        const conv = await th.createConversation();
        const marker = `edge-${round}`;
        const results = await runTurn(
          th,
          conv,
          [
            toolMessage("bash", {
              command: `node -e "setTimeout(() => console.log('${marker}'), ${15 + (round % 20)})"`,
            }),
            textMessage("turn"),
            textMessage("noted"),
          ],
          "go",
        );
        const bash = results.find((entry) => entry.toolName === "bash");
        assert.ok(bash);
        assert.equal(bash.isError, false, resultText(bash));
        const [record] = await boardRecords(th, conv.id);
        const details = bash.details as ShellToolDetails | undefined;
        if (record === undefined) {
          assert.equal(details?.taskId, undefined);
          assert.ok(resultText(bash).includes(marker), resultText(bash));
          assert.equal(await hasNotification(conv), false);
          continue;
        }
        assert.equal(details?.backgrounded, true);
        assert.equal(details.taskId, record.id);
        const finished = await waitForRecord(th, conv.id, record.id, "completed");
        assert.equal((await readTaskOutput(finished, {})).text, `${marker}\n`);
        await waitFor(
          async () =>
            (await conversationEntries(conv)).filter(
              (entry) =>
                entry.kind === TASK_NOTIFICATION_ENTRY_KIND &&
                JSON.stringify(entry.data).includes(record.id),
            ).length === 1,
          "single handoff notification",
        );
        await conv.waitForIdle(BACKGROUND_CONTEXT);
        const notices = (await conversationEntries(conv)).filter(
          (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
        );
        assert.equal(notices.length, 1);
      }
    } finally {
      await th.cleanup();
    }
  });
});

test("a handed-off command survives stopping the turn and can be killed with its reason", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 25 });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "echo early && sleep 60" }),
        textMessage("moved"),
      ]);
      const { id } = await boardTask(th, conv.id);
      await conv.abort(BACKGROUND_CONTEXT);
      assert.equal((await taskRecord(th, conv.id, id))?.status, "running");
      const { record } = await killConversationTask(
        th.harness,
        conv.id,
        id,
        "tool",
        BACKGROUND_CONTEXT,
      );
      assert.equal(record?.cancelReason, "tool");
      assert.equal(await readFile(record?.logPath as string, "utf8"), "early\n");
    } finally {
      await th.cleanup();
    }
  });
});

test("a manual handoff never reaches a matching task ID in another Harness", async () => {
  await withTempDir(async (dir) => {
    const projects: TestHarness[] = [];
    try {
      const start = async (name: string) => {
        const { env, spawned } = fakeEnv(dir);
        const th = await createTestHarness({
          env,
          extensions: [
            createTasksExtension({
              backgroundAfterMs: 0,
              logPath: (conv, id) => join(dir, name, `${conv}-${id}.log`),
            }),
          ],
        });
        projects.push(th);
        const conv = await th.createConversation();
        th.faux.setResponses([
          toolMessage("bash", { command: `echo ${name} && sleep 60` }),
          textMessage("done"),
        ]);
        await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
        await waitFor(() => spawned.length === 1, `started ${name}`);
        const raw = (await rawShellTasks(th, conv.id))[0];
        assert.ok(raw);
        return { th, conv, id: BackgroundTaskId.from(raw.id) };
      };
      const first = await start("first");
      const second = await start("second");
      assert.equal(first.conv.id, second.conv.id);
      assert.equal(first.id, second.id);
      const request = handoffConversationTask(
        second.th.harness,
        second.conv.id,
        second.id,
        BACKGROUND_CONTEXT,
      );
      await waitFor(
        async () =>
          (await boardRecords(first.th, first.conv.id)).length > 0 ||
          (await boardRecords(second.th, second.conv.id)).length > 0,
        "handoff committed",
        2500,
      );
      assert.deepEqual(await boardRecords(first.th, first.conv.id), []);
      assert.equal((await request)?.command, "echo second && sleep 60");
    } finally {
      await Promise.all(projects.map((th) => th.cleanup()));
    }
  });
});

test("manual early handoff works while queued, advertises live details and is idempotent", async () => {
  await withTempDir(async (dir) => {
    const { th, spawned } = await taskHarness(dir, {
      backgroundAfterMs: 60_000,
      maxActiveTotal: 1,
      maxActivePerConversation: 1,
    });
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", {
          command: "wait-for mh-blocker && echo mh-blocker-done",
          async: true,
        }),
        textMessage("blocker"),
      ]);
      const blocker = await boardTask(th, conv.id, 0);
      await waitForRecord(th, conv.id, blocker.id, "running");

      const turnPromise = runTurn(
        th,
        conv,
        [
          toolMessage("bash", { command: "wait-for mh-gate && echo mh-done" }),
          textMessage("moved early"),
          textMessage("noted mh"),
        ],
        "run attached",
        { append: true },
      );

      const handoffId = await attachedShellId(th, conv);

      assert.equal(
        await getConversationTask(th.harness, conv.id, handoffId, BACKGROUND_CONTEXT),
        undefined,
      );
      const beforeCounts = await th.harness.snapshot(
        ShellTaskCountsDoc,
        conv.id,
        BACKGROUND_CONTEXT,
      );
      assert.equal(beforeCounts?.activeTaskIds.length, 1);
      const underlying = (await rawShellTasks(th, conv.id)).find(
        (task) => BackgroundTaskId.from(task.id) === handoffId,
      );
      assert.ok(underlying);
      assert.equal(isOwnedBackgroundShellTask(underlying, conv.id, underlying.id), false);

      const other = await th.createConversation();
      assert.equal(
        await handoffConversationTask(th.harness, other.id, handoffId, BACKGROUND_CONTEXT),
        undefined,
      );

      const detached = await handoffConversationTask(
        th.harness,
        conv.id,
        handoffId,
        BACKGROUND_CONTEXT,
      );
      assert.ok(detached);
      assert.equal(detached.id, handoffId);
      assert.equal(detached.status, "queued");

      const after = await th.harness.getTask(underlying.id, BACKGROUND_CONTEXT);
      assert.ok(after);
      assert.equal(isOwnedBackgroundShellTask(after, conv.id, after.id), true);
      const counts = await th.harness.snapshot(ShellTaskCountsDoc, conv.id, BACKGROUND_CONTEXT);
      assert.equal(counts?.activeTaskIds.length, 2);

      const again = await handoffConversationTask(
        th.harness,
        conv.id,
        handoffId,
        BACKGROUND_CONTEXT,
      );
      assert.ok(again);
      assert.equal(again.id, handoffId);
      assert.equal(
        await handoffConversationTask(
          th.harness,
          conv.id,
          BackgroundTaskId.from(99999),
          BACKGROUND_CONTEXT,
        ),
        undefined,
      );

      const results = await turnPromise;
      const bash = results.find(
        (entry) => entry.toolName === "bash" && resultText(entry).includes(handoffId),
      );
      assert.ok(bash, JSON.stringify(results.map(resultText)));
      assert.equal((bash.details as ShellToolDetails | undefined)?.backgrounded, true);
      assert.equal(spawned.filter((command) => command.includes("echo mh-done")).length, 0);

      await releaseCommand(dir, "mh-blocker");
      await releaseCommand(dir, "mh-gate");
      const finished = await waitForRecord(th, conv.id, handoffId, "completed");
      assert.equal(finished.exitCode, 0);
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(
        async () =>
          (await conversationEntries(conv)).some(
            (entry) =>
              entry.kind === TASK_NOTIFICATION_ENTRY_KIND &&
              JSON.stringify(entry.data).includes(handoffId),
          ),
        "handoff completion notice",
      );
      const notices = (await conversationEntries(conv)).filter(
        (entry) =>
          entry.kind === TASK_NOTIFICATION_ENTRY_KIND &&
          JSON.stringify(entry.data).includes(handoffId),
      );
      assert.equal(notices.length, 1);
      assert.ok((await boardRecords(th, conv.id)).some((record) => record.id === handoffId));
    } finally {
      await th.cleanup();
    }
  });
});

test("a handed-off command stays visible and settles once when Pi faults without a shell result", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const entered = Promise.withResolvers<void>();
    const execution = Promise.withResolvers<never>();
    env.exec = () => {
      entered.resolve();
      return execution.promise;
    };
    const { th } = await taskHarness(dir, { env, backgroundAfterMs: 0 });
    try {
      const conv = await th.createConversation();
      const turn = runTurn(th, conv, [
        toolMessage("bash", { command: "echo handoff" }),
        textMessage("Backgrounded."),
      ]);
      await entered.promise;
      const id = await attachedShellId(th, conv);
      assert.ok(await handoffConversationTask(th.harness, conv.id, id, BACKGROUND_CONTEXT));
      await turn;
      execution.reject(new Error("injected execution failure"));
      await th.harness.waitForTask(durableTaskIdOf(id), BACKGROUND_CONTEXT);
      const raw = (await rawShellTasks(th, conv.id))[0];
      assert.equal(raw?.state.outcome?.status, "faulted");
      const record = await taskRecord(th, conv.id, id);
      assert.equal(record?.status, "failed");
      assert.match(record?.error ?? "", /injected execution failure/);
      assert.deepEqual(await boardRecords(th, conv.id), [record]);
      await waitFor(async () => {
        const counts = await th.harness.snapshot(ShellTaskCountsDoc, conv.id, BACKGROUND_CONTEXT);
        return counts?.activeTaskIds.length === 0 && counts.failedTasks === 1;
      }, "the handed-off task left the active set");
    } finally {
      execution.reject(new Error("cleanup"));
      await th.cleanup();
    }
  });
});

test("handoffConversationTask rejects inline-settled shells and pure visibility predicate holds", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 60_000 });
    try {
      const conv = await th.createConversation();
      const results = await runTurn(th, conv, [
        toolMessage("bash", { command: "echo settled-inline-ok" }),
        textMessage("done"),
      ]);
      assert.ok(results.some((entry) => resultText(entry).includes("settled-inline-ok")));
      const raw = await rawShellTasks(th, conv.id);
      assert.equal(raw.length, 1);
      const record = raw[0];
      assert.ok(record);
      assert.equal(isOwnedBackgroundShellTask(record, conv.id, record.id), false);
      assert.equal(
        await handoffConversationTask(
          th.harness,
          conv.id,
          BackgroundTaskId.from(record.id),
          BACKGROUND_CONTEXT,
        ),
        undefined,
      );
      assert.deepEqual(await boardRecords(th, conv.id), []);
      const counts = await th.harness.snapshot(ShellTaskCountsDoc, conv.id, BACKGROUND_CONTEXT);
      assert.equal(counts, undefined, "inline calls never create a background counts document");
    } finally {
      await th.cleanup();
    }
  });
});

test("manual handoff while running keeps a readable log and stops inline output forwarding", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 60_000 });
    try {
      const conv = await th.createConversation();
      th.faux.setResponses([
        toolMessage("bash", {
          command: "echo before-detach && wait-for post-detach && echo after-detach",
        }),
        textMessage("handed off mid-run"),
        textMessage("noted mid-run"),
      ]);
      await conv.submit({ type: "input", content: "go mid" }, BACKGROUND_CONTEXT);
      const id = await attachedShellId(th, conv);
      await waitFor(
        async () =>
          JSON.stringify(
            (await th.harness.snapshot(LiveDoc, conv.id, BACKGROUND_CONTEXT)) ?? {},
          ).includes("before-detach"),
        "inline output before detach",
      );
      const record = await handoffConversationTask(th.harness, conv.id, id, BACKGROUND_CONTEXT);
      assert.ok(record);
      assert.equal(record.status, "running");
      assert.ok(record.logPath && existsSync(record.logPath), "log path readable at handoff");
      await releaseCommand(dir, "post-detach");
      await waitForRecord(th, conv.id, id, "completed");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      const bash = (await toolResults(conv)).find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.ok(resultText(bash).includes("before-detach"));
      assert.equal(
        resultText(bash).includes("after-detach"),
        false,
        "detached output must not continue into inline tool output",
      );
      const raw = await readTaskOutput(record, { mode: "head" });
      assert.ok(raw.text.includes("before-detach") && raw.text.includes("after-detach"), raw.text);
    } finally {
      await th.cleanup();
    }
  });
});

test("faulted handoff identity survives settle and reopen while un-handed-off faults stay hidden", async () => {
  await withTempDir(async (dir) => {
    const storage = new MemoryStorage();
    storage.close = () => Promise.resolve();
    const logPath = (c: number, t: BackgroundTaskId) => join(dir, `${c}-${t}.log`);
    const firstEnv = fakeEnv(dir).env;
    const execA = Promise.withResolvers<never>();
    const execB = Promise.withResolvers<never>();
    const enteredA = Promise.withResolvers<void>();
    const enteredB = Promise.withResolvers<void>();
    const inner = firstEnv.exec.bind(firstEnv);
    firstEnv.exec = (command, opts, ctx) => {
      const text = String(command);
      if (text.includes("fault-handoff-cmd")) {
        enteredA.resolve();
        return execA.promise;
      }
      if (text.includes("fault-attached-cmd")) {
        enteredB.resolve();
        return execB.promise;
      }
      return inner(command, opts, ctx);
    };
    const first = await taskHarness(dir, {
      env: firstEnv,
      storage,
      logPath,
      backgroundAfterMs: 60_000,
    });
    const th1 = first.th;
    let firstClosed = false;
    try {
      const convA = await th1.createConversation();
      const convB = await th1.createConversation();
      const turnA = runTurn(th1, convA, [
        toolMessage("bash", { command: "echo fault-handoff-cmd" }),
        textMessage("A handled."),
      ]);
      await enteredA.promise;
      const idA = await attachedShellId(th1, convA);
      assert.ok(await handoffConversationTask(th1.harness, convA.id, idA, BACKGROUND_CONTEXT));
      const beforeRecord = await getConversationTask(
        th1.harness,
        convA.id,
        idA,
        BACKGROUND_CONTEXT,
      );
      assert.ok(beforeRecord);
      const stream = await openTaskStream({
        conversationId: convA.id,
        record: beforeRecord,
        readTask: () => getConversationTask(th1.harness, convA.id, idA, BACKGROUND_CONTEXT),
        observeTask: (listener) =>
          observeConversationTask(th1.harness, convA.id, idA, (record) => listener(record)),
      });
      const streamStatuses: string[] = [];
      let streamEnded: string | undefined;
      stream.start({
        onChunk: () => {},
        onStatus: (task) => {
          streamStatuses.push(task.status);
        },
        onEnd: (reason) => {
          streamEnded = reason;
        },
      });
      await turnA;

      const turnB = runTurn(th1, convB, [
        toolMessage("bash", { command: "echo fault-attached-cmd" }),
        textMessage("B done."),
      ]);
      await enteredB.promise;
      const idB = await attachedShellId(th1, convB);

      execA.reject(new Error("handoff exec boom"));
      execB.reject(new Error("unhanded-off exec boom"));
      await Promise.all([
        turnB,
        th1.harness.waitForTask(durableTaskIdOf(idA), BACKGROUND_CONTEXT),
        th1.harness.waitForTask(durableTaskIdOf(idB), BACKGROUND_CONTEXT),
      ]);

      const rawA = (await rawShellTasks(th1, convA.id))[0];
      const rawB = (await rawShellTasks(th1, convB.id))[0];
      assert.equal(rawA?.state.outcome?.status, "faulted");
      assert.equal(rawB?.state.outcome?.status, "faulted");

      const recordA = await taskRecord(th1, convA.id, idA);
      assert.equal(recordA?.status, "failed");
      assert.match(recordA?.error ?? "", /handoff exec boom/);
      assert.deepEqual(await boardRecords(th1, convA.id), [recordA]);
      assert.equal(await taskRecord(th1, convB.id, idB), undefined);
      assert.deepEqual(await boardRecords(th1, convB.id), []);
      assert.equal(
        await getConversationTask(th1.harness, convB.id, idA, BACKGROUND_CONTEXT),
        undefined,
      );

      await waitFor(() => streamEnded !== undefined, "stream terminated on fault");
      assert.equal(streamStatuses.at(-1), "failed");
      assert.equal(streamEnded, "completed");

      await waitFor(async () => {
        const countsA = await th1.harness.snapshot(
          ShellTaskCountsDoc,
          convA.id,
          BACKGROUND_CONTEXT,
        );
        return (
          countsA?.activeTaskIds.length === 0 &&
          countsA.failedTasks === 1 &&
          countsA.faultedHandoffs.includes(durableTaskIdOf(idA))
        );
      }, "faulted handoff settled into faultedHandoffs evidence");

      await th1.harness.close(BACKGROUND_CONTEXT);
      await th1.cleanup();
      firstClosed = true;

      const second = await taskHarness(dir, {
        env: fakeEnv(dir).env,
        storage,
        logPath,
        backgroundAfterMs: 60_000,
      });
      try {
        second.th.harness.resume();
        const countsB = await second.th.harness.snapshot(
          ShellTaskCountsDoc,
          convB.id,
          BACKGROUND_CONTEXT,
        );
        assert.equal(countsB?.failedTasks ?? 0, 0);
        assert.equal(countsB?.faultedHandoffs.length ?? 0, 0);

        const reopenedA = await taskRecord(second.th, convA.id, idA);
        assert.equal(reopenedA?.status, "failed");
        assert.deepEqual(await boardRecords(second.th, convA.id), [reopenedA]);
        assert.equal(await taskRecord(second.th, convB.id, idB), undefined);
        assert.deepEqual(await boardRecords(second.th, convB.id), []);
        assert.equal(
          await getConversationTask(second.th.harness, convB.id, idA, BACKGROUND_CONTEXT),
          undefined,
        );

        assert.ok(reopenedA);
        const reopenedStream = await openTaskStream({
          conversationId: convA.id,
          record: reopenedA,
          readTask: () => getConversationTask(second.th.harness, convA.id, idA, BACKGROUND_CONTEXT),
          observeTask: (listener) =>
            observeConversationTask(second.th.harness, convA.id, idA, (record) => listener(record)),
        });
        assert.equal(reopenedStream.terminal, true);
        assert.equal(reopenedStream.snapshot.task.status, "failed");
      } finally {
        execA.reject(new Error("cleanup"));
        execB.reject(new Error("cleanup"));
        await second.th.cleanup();
      }
    } finally {
      execA.reject(new Error("cleanup"));
      execB.reject(new Error("cleanup"));
      if (!firstClosed) await th1.cleanup();
    }
  });
});
