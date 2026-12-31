import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  defineExtension,
  defineTool,
  LiveDoc,
} from "@earendil-works/pi-durable";
import { ExecutionError, err } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { obj, str } from "@earendil-works/pi-schema";
import {
  BackgroundTaskId,
  type ShellToolDetails,
  TASK_NOTIFICATION_ENTRY_KIND,
} from "@eevee/protocol";
import { createCachedCompactionExtension } from "../src/extensions/cached-compaction/index.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { createCodingToolsExtension } from "../src/extensions/coding-tools/index.ts";
import {
  BACKGROUND_SHELL_TASK_NAME,
  backgroundTaskRecordFromTask,
  createTasksExtension,
  readTaskOutput,
  runningTasksNote,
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
  notificationOf,
  rawShellTasks,
  releaseCommand,
  taskHarness,
  taskIdFromText,
  taskRecord,
  waitForRecord,
} from "./task-fixture.ts";

test("the removed background parameter cannot silently launch an inline command", async () => {
  await withTempDir(async (dir) => {
    const { th, spawned } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      const [result] = await runTurn(th, conv, [
        toolMessage("bash", { command: "echo unexpected", background: true }),
        textMessage("correcting the arguments"),
      ]);
      assert.deepEqual(spawned, []);
      assert.equal(result?.isError, true);
    } finally {
      await th.cleanup();
    }
  });
});

test("foreground bash under backgroundAfterMs completes inline without a notification", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 60_000 });
    try {
      const conversation = await th.createConversation();
      const results = await runTurn(th, conversation, [
        toolMessage("bash", { command: "echo fg-output" }),
        textMessage("done"),
      ]);
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal(bash.isError, false);
      assert.ok(resultText(bash).includes("fg-output"));
      assert.equal(await hasNotification(conversation), false);
      assert.equal(th.faux.state.callCount, 2);
    } finally {
      await th.cleanup();
    }
  });
});

test("bash async:true returns a taskId immediately, then wakes the conversation on completion", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      const results = await runTurn(th, conversation, [
        toolMessage("bash", { command: "wait-for gate && echo bg-output", async: true }),
        textMessage("started"),
        textMessage("task noted"),
      ]);
      const bash = results.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      assert.equal(bash.isError, false);
      const id = taskIdFromText(resultText(bash));
      await releaseCommand(dir, "gate");
      const record = await waitForRecord(th, conversation.id, id, "completed");
      assert.equal(record.exitCode, 0);
      assert.equal(record.shell, "bash");
      assert.equal(record.command, "wait-for gate && echo bg-output");
      await waitFor(() => hasNotification(conversation), "task notification entry");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      const modelText = JSON.stringify((await notificationOf(conversation))?.model ?? []);
      assert.ok(modelText.includes("bg-output"), modelText);
      assert.ok(modelText.includes(id), modelText);
      assert.ok((await readTaskOutput(record, {})).text.includes("bg-output"));
      assert.doesNotMatch(resultText(bash), /tasks\(/);
      assert.doesNotMatch(modelText, /tasks\(/);
      await waitFor(() => th.faux.state.callCount === 3, "notification wake turn");
      assert.equal(th.faux.state.callCount, 3);
    } finally {
      await th.cleanup();
    }
  });
});

test("shell tool emits typed details for foreground, nonzero, and background results", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { backgroundAfterMs: 60_000 });
    try {
      const conversation = await th.createConversation();
      await runTurn(th, conversation, [
        fauxAssistantMessage(
          [
            fauxToolCall("bash", { command: "echo ok-details" }),
            fauxToolCall("bash", { command: "echo partial-out && exit 7" }),
            fauxToolCall("bash", { command: "echo bg-details", async: true }),
          ],
          { stopReason: "toolUse" },
        ),
        textMessage("all done"),
        textMessage("bg finished"),
      ]);
      await waitFor(() => hasNotification(conversation), "background task notification");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      const bashResults = (await toolResults(conversation)).filter(
        (entry) => entry.toolName === "bash",
      );
      assert.equal(bashResults.length, 3);
      assert.equal(
        bashResults.some((entry) => entry.isError),
        true,
      );
      const detailsList = bashResults.map((entry) => entry.details as ShellToolDetails | undefined);
      const okDetails = detailsList.find((detail) => detail?.command === "echo ok-details");
      assert.ok(okDetails);
      assert.equal(okDetails.kind, "shell");
      assert.equal(okDetails.shell, "bash");
      assert.equal(okDetails.cwd, th.env.cwd);
      assert.equal(okDetails.exitCode, 0);
      const errEntry = bashResults.find((entry) => resultText(entry).includes("partial-out"));
      assert.ok(errEntry);
      assert.equal(errEntry.isError, true);
      assert.ok(resultText(errEntry).includes("code 7"), resultText(errEntry));
      const errDetails = detailsList.find((detail) => detail?.exitCode === 7);
      assert.equal(errDetails?.kind, "shell");
      const bgDetails = detailsList.find((detail) => detail?.command === "echo bg-details");
      assert.ok(bgDetails?.taskId);
      assert.equal(bgDetails.backgrounded, true);
      const bgRecord = await waitForRecord(th, conversation.id, bgDetails.taskId, "completed");
      assert.equal(bgRecord.exitCode, 0);
    } finally {
      await th.cleanup();
    }
  });
});

test("tasks tool lists, reads incrementally, filters by status and search, and kills by exact ID", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      const bg = async (command: string, label: string) => {
        const turn = await runTurn(
          th,
          conversation,
          [
            toolMessage("bash", {
              command: `wait-for ${label} && ${command}`,
              async: true,
            }),
            textMessage(`started ${label}`),
            textMessage(`${label} done`),
          ],
          label,
          { append: true },
        );
        const bash = turn.find((entry) => entry.toolName === "bash");
        assert.ok(bash);
        const calls = th.faux.state.callCount;
        await releaseCommand(dir, label);
        const record = await waitForRecord(
          th,
          conversation.id,
          taskIdFromText(resultText(bash)),
          "completed",
        );
        await waitFor(() => th.faux.state.callCount === calls + 1, `${label} wake turn`);
        await conversation.waitForIdle(BACKGROUND_CONTEXT);
        return record;
      };
      const first = await bg("echo alpha && echo BETA_HIT", "first");
      const second = await bg("echo two", "second");

      const results = await runTurn(
        th,
        conversation,
        [
          toolMessage("bash", { command: "echo listed-output && sleep 60", async: true }),
          toolMessage("tasks", { action: "list" }),
          async () => {
            const third = await boardTask(th, conversation.id, 2);
            await waitFor(async () => {
              const rec = await taskRecord(th, conversation.id, third.id);
              return (
                rec !== undefined && (await readTaskOutput(rec, {})).text.includes("listed-output")
              );
            }, `${third.id} stdout flush`);
            return toolMessage("tasks", { action: "read", taskId: third.id, mode: "head" });
          },
          toolMessage("tasks", { action: "list", status: "finished", limit: 1 }),
          toolMessage("tasks", { action: "list", status: "active" }),
          toolMessage("tasks", {
            action: "read",
            taskId: first.id,
            filter: "beta",
            contextLines: 1,
          }),
          async () =>
            toolMessage("tasks", {
              action: "kill",
              taskId: (await boardTask(th, conversation.id, 2)).id,
            }),
          textMessage("wrapped up"),
        ],
        "third",
        { append: true },
      );
      const third = await boardTask(th, conversation.id, 2);

      const list = results.find(
        (entry) =>
          entry.toolName === "tasks" &&
          resultText(entry).includes("Background tasks") &&
          resultText(entry).includes(third.id),
      );
      assert.ok(list);
      assert.equal(list.isError, false);
      assert.ok(resultText(list).includes("running"), resultText(list));

      const read = results.find(
        (entry) =>
          entry.toolName === "tasks" && resultText(entry).includes(`task ${third.id} \u2014`),
      );
      assert.ok(read);
      assert.ok(resultText(read).includes("next sinceBytes:"), resultText(read));

      const listFinished = results.find(
        (r) => r.toolName === "tasks" && resultText(r).includes("1 older finished omitted"),
      );
      assert.ok(listFinished);
      assert.ok(resultText(listFinished).includes(second.id));
      assert.equal(resultText(listFinished).includes(first.id), false);

      const listActive = results.find(
        (r) =>
          r.toolName === "tasks" &&
          resultText(r).includes(third.id) &&
          !resultText(r).includes(second.id),
      );
      assert.ok(listActive);

      const filteredRead = results.find(
        (r) => r.toolName === "tasks" && resultText(r).includes("BETA_HIT"),
      );
      assert.ok(filteredRead);
      assert.ok(resultText(filteredRead).includes("1- alpha"), resultText(filteredRead));
      assert.ok(resultText(filteredRead).includes("2: BETA_HIT"), resultText(filteredRead));

      const record = await waitForRecord(th, conversation.id, third.id, "cancelled");
      assert.equal(record.cancelReason, "tool");
      assert.ok(record.endedAt !== undefined);
      assert.ok((await readTaskOutput(record, {})).text.includes("listed-output"));
      const kill = results.find(
        (entry) => entry.toolName === "tasks" && resultText(entry).includes("cancelled"),
      );
      assert.ok(kill);
      assert.equal(kill.isError, false);
      const notifications = (await conversationEntries(conversation)).filter(
        (entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND,
      );
      assert.equal(notifications.length, 2);
    } finally {
      await th.cleanup();
    }
  });
});

test("tasks tool reports errors for missing, unknown, and already-ended taskIds", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      const started = await runTurn(th, conversation, [
        toolMessage("bash", { command: "wait-for gate && echo quick", async: true }),
        textMessage("started"),
        textMessage("noted"),
      ]);
      const bash = started.find((entry) => entry.toolName === "bash");
      assert.ok(bash);
      const id = taskIdFromText(resultText(bash));
      await releaseCommand(dir, "gate");
      await waitForRecord(th, conversation.id, id, "completed");
      await waitFor(() => hasNotification(conversation), "notification");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(() => th.faux.state.callCount === 3, "notification wake turn");
      const results = await runTurn(
        th,
        conversation,
        [
          toolMessage("tasks", { action: "read" }),
          toolMessage("tasks", { action: "kill", taskId: "task-99" }),
          toolMessage("tasks", { action: "kill", taskId: id }),
          textMessage("done"),
        ],
        "check",
        { append: true },
      );
      const tasksResults = results.filter((entry) => entry.toolName === "tasks");
      assert.equal(tasksResults.length, 3);
      for (const result of tasksResults) assert.equal(result.isError, true);
      const texts = tasksResults.map((result) => resultText(result));
      assert.ok(
        texts.some((text) => text.includes("taskId")),
        texts.join("|"),
      );
      assert.ok(
        texts.some((text) => text.includes("Unknown task")),
        texts.join("|"),
      );
      assert.ok(
        texts.some((text) => text.includes("already")),
        texts.join("|"),
      );
    } finally {
      await th.cleanup();
    }
  });
});

test("disk log mode writes the task output to a file readable after completion", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conversation = await th.createConversation();
      await runTurn(th, conversation, [
        toolMessage("bash", {
          command: "echo log-line-one && echo log-line-two",
          async: true,
        }),
        textMessage("started"),
        textMessage("noted"),
      ]);
      const record = await waitForRecord(
        th,
        conversation.id,
        (await boardTask(th, conversation.id)).id,
        "completed",
      );
      assert.ok(record.logPath !== undefined);
      const onDisk = await readFile(record.logPath, "utf8");
      assert.equal(onDisk, "log-line-one\nlog-line-two\n");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("powershell tool runs background tasks and foreground failures surface as errors", async () => {
  await withTempDir(async (dir) => {
    const unavailable = fakeEnv(dir);
    unavailable.env.exec = async () =>
      err(new ExecutionError("spawn_error", "PowerShell unavailable"));
    const failing = await taskHarness(dir, {
      backgroundAfterMs: 60_000,
      powerShell: true,
      env: unavailable.env,
    });
    try {
      const conv = await failing.th.createConversation();
      const results = await runTurn(failing.th, conv, [
        toolMessage("powershell", { command: "Write-Output nope" }),
        textMessage("ok"),
      ]);
      const ps = results.find((entry) => entry.toolName === "powershell");
      assert.ok(ps);
      assert.equal(ps.isError, true);
      assert.match(resultText(ps), /PowerShell unavailable/i);
    } finally {
      await failing.th.cleanup();
    }

    const { env } = fakeEnv(dir);
    const okHarness = await taskHarness(dir, {
      powerShell: { programs: [process.execPath] },
      env,
    });
    try {
      const conversation = await okHarness.th.createConversation();
      await runTurn(okHarness.th, conversation, [
        toolMessage("powershell", { command: "console.log('ps-bg-hello')", async: true }),
        textMessage("started ps"),
        textMessage("noted ps"),
      ]);
      const record = await waitForRecord(
        okHarness.th,
        conversation.id,
        (await boardTask(okHarness.th, conversation.id)).id,
        "completed",
      );
      assert.equal(record.shell, "powershell");
      assert.equal(record.exitCode, 0);
      await waitFor(() => hasNotification(conversation), "ps notification");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
      assert.ok((await readTaskOutput(record, {})).text.includes("ps-bg-hello"));
    } finally {
      await okHarness.th.cleanup();
    }
  });
});

test("async:true immediate spawn failure surfaces as a failed task with error notification", async () => {
  await withTempDir(async (dir) => {
    const env = new NodeExecutionEnv({ cwd: dir });
    env.exec = async () => err(new ExecutionError("spawn_error", "immediate spawn failure"));
    const { th } = await taskHarness(dir, { env });
    try {
      const conversation = await th.createConversation();
      await runTurn(th, conversation, [
        toolMessage("bash", { command: "bad-cmd", async: true }),
        textMessage("handled"),
      ]);
      const record = await waitForRecord(
        th,
        conversation.id,
        (await boardTask(th, conversation.id)).id,
        "failed",
      );
      assert.match(record.error ?? "", /immediate spawn failure/);
      await waitFor(() => hasNotification(conversation), "failure notification");
      await conversation.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("log truncation caps raw bytes and log write failures surface in the notice", async () => {
  await withTempDir(async (dir) => {
    const truncated = await taskHarness(dir, { maxLogBytes: 32 });
    try {
      const conv = await truncated.th.createConversation();
      await runTurn(truncated.th, conv, [
        toolMessage("bash", { command: `echo first-${"a".repeat(80)}`, async: true }),
        textMessage("s"),
        textMessage("n"),
      ]);
      const rec = await waitForRecord(
        truncated.th,
        conv.id,
        (await boardTask(truncated.th, conv.id)).id,
        "completed",
      );
      assert.equal(rec.logTruncated, true);
      const bytes = await readFile(rec.logPath as string);
      assert.ok(bytes.length <= 32, `log length ${bytes.length}`);
      assert.ok(!bytes.toString("utf8").includes("[output truncated"));
      assert.ok((await readTaskOutput(rec, {})).text.includes("first-"));
      await conv.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await truncated.th.cleanup();
    }

    const blockingFile = join(dir, "not-a-dir");
    await writeFile(blockingFile, "x");
    const failing = await taskHarness(dir, {
      logPath: (convId, taskId) => join(blockingFile, `${convId}-${taskId}.log`),
    });
    try {
      const conv = await failing.th.createConversation();
      await runTurn(failing.th, conv, [
        toolMessage("bash", { command: "echo log-error-ok", async: true }),
        textMessage("s"),
        textMessage("n"),
      ]);
      const rec = await waitForRecord(
        failing.th,
        conv.id,
        (await boardTask(failing.th, conv.id)).id,
        "completed",
      );
      assert.ok(rec.logError !== undefined && rec.logError.length > 0);
      await waitFor(() => hasNotification(conv), "log error notification");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      const note = await notificationOf(conv);
      assert.ok(JSON.stringify(note?.model ?? []).includes("log write failed"));
    } finally {
      await failing.th.cleanup();
    }
  });
});

test("a compaction checkpoint lists background tasks still running", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const captured: Array<{ messages: readonly unknown[] }> = [];
    const logPath = (conversationId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${conversationId}-${taskId}.log`);
    let th!: TestHarness;
    th = await createTestHarness({
      env,
      extensions: [
        createCodingToolsExtension(),
        createTasksExtension({ logPath, getHarness: () => th.harness }),
        createCachedCompactionExtension({
          checkpoint: async (_compaction, api, context) => {
            const note = await runningTasksNote(th.harness, api.conversationId, context);
            return {
              blocks:
                note === undefined ? [] : [`<background-tasks>\n${note}\n</background-tasks>`],
            };
          },
        }),
      ],
      settings: {
        compaction: {
          enabled: true,
          keepRecentTokens: 15,
          reserveTokens: 1000,
          backgroundTokens: 0,
        },
      },
    });
    try {
      th.faux.setResponses([
        () => textMessage("First turn response with plenty of tokens to compact later."),
        () =>
          toolMessage("bash", {
            command: `sleep 60 # ${"long argument ".repeat(100)}\ncommand tail`,
            async: true,
          }),
        () => textMessage("Background task started and running."),
        () => textMessage("## Goal\nCompacted summary."),
        (ctx: { messages: readonly unknown[] }) => {
          captured.push(ctx);
          return textMessage("Turn after compaction.");
        },
      ]);
      const conv = await th.createConversation();
      await runTurn(th, conv, undefined, "turn one");
      const started = await runTurn(th, conv, undefined, "start bg");
      const shell = started.find((e) => e.toolName === "bash");
      assert.ok(shell);
      const id = taskIdFromText(resultText(shell));
      await waitForRecord(th, conv.id, id, "running");
      const compactTaskId = await conv.compact(undefined, BACKGROUND_CONTEXT);
      await th.harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await runTurn(th, conv, undefined, "continue after compact");
      const checkpoint = (await conversationEntries(conv)).find((e) => e.kind === "pi.compaction");
      const text = JSON.stringify(checkpoint?.model ?? []);
      assert.match(text, /<background-tasks>/);
      assert.ok(text.includes(`${id} [running]: sleep 60`), text);
      assert.doesNotMatch(text, /command tail/);
      assert.ok(text.indexOf("<background-tasks>") > text.indexOf("## Goal"));
      assert.equal(captured.length, 1);
      assert.ok(JSON.stringify(captured[0]?.messages).includes(`${id} [running]: sleep 60`));
    } finally {
      await th.cleanup();
    }
  });
});

test("a failing foreground command is not a background task and counts no failure", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", { command: "exit 3" }),
        textMessage("saw the failure"),
      ]);
      assert.deepEqual(await boardRecords(th, conv.id), []);
      const counts = await th.harness.snapshot(ShellTaskCountsDoc, conv.id, BACKGROUND_CONTEXT);
      assert.equal(counts?.failedTasks ?? 0, 0);
    } finally {
      await th.cleanup();
    }
  });
});

test("truncated foreground output keeps a complete log and small output leaves none", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      const results = await runTurn(th, conv, [
        toolMessage("bash", {
          command: `node -e "for (let i = 0; i < 3000; i++) console.log('row-' + i)"`,
        }),
        toolMessage("bash", { command: "echo small" }),
        textMessage("done"),
      ]);
      const large = results.find((entry) => resultText(entry).includes("row-2999"));
      assert.ok(large);
      const path = (large.details as ShellToolDetails | undefined)?.spillPath;
      assert.ok(path, JSON.stringify(large?.details));
      assert.ok(resultText(large).includes(path));
      const log = await readFile(path, "utf8");
      assert.ok(log.startsWith("row-0\n") && log.endsWith("row-2999\n"));
      assert.deepEqual(
        (await readdir(dir)).filter((name) => name.endsWith(".log")),
        [basename(path)],
      );
    } finally {
      await th.cleanup();
    }
  });
});

test("foreground output streams while the command is still running", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      th.faux.setResponses([toolMessage("bash", { command: "echo live-line && sleep 60" })]);
      await conv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
      await waitFor(
        async () =>
          JSON.stringify(
            (await th.harness.snapshot(LiveDoc, conv.id, BACKGROUND_CONTEXT)) ?? {},
          ).includes("live-line\\n"),
        "live output",
      );
      await conv.abort(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("a task that reports its log path already has a readable log", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir);
    try {
      const conv = await th.createConversation();
      const missing: string[] = [];
      const observation = th.harness.observeCommits({
        advance: ({ changes }) => {
          for (const change of changes) {
            if (change.type !== "task" || change.value.kind !== BACKGROUND_SHELL_TASK_NAME)
              continue;
            const { logPath } = backgroundTaskRecordFromTask(change.value, th.logPath);
            if (logPath !== undefined && !existsSync(logPath)) missing.push(logPath);
          }
        },
        end: () => {},
      });
      await runTurn(th, conv, [
        toolMessage("bash", { command: "echo ready", async: true }),
        textMessage("started"),
        textMessage("noted"),
      ]);
      await waitForRecord(th, conv.id, (await boardTask(th, conv.id)).id, "completed");
      observation.detach();
      assert.deepEqual(missing, []);
    } finally {
      await th.cleanup();
    }
  });
});

test("explicit async acknowledges submission without claiming running and exposes async schema", async () => {
  await withTempDir(async (dir) => {
    const { th } = await taskHarness(dir, { maxActiveTotal: 1, maxActivePerConversation: 1 });
    try {
      const agent = await (await th.createConversation()).agent(BACKGROUND_CONTEXT);
      const bashTool = agent.tools.find((tool) => tool.name === "bash");
      assert.ok(bashTool);
      const props =
        (bashTool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
      assert.ok("async" in props);
      assert.ok(!("background" in props));

      const conv = await th.createConversation();
      await runTurn(th, conv, [
        toolMessage("bash", {
          command: "wait-for ack-blocker && echo ack-blocker-done",
          async: true,
        }),
        textMessage("blocker"),
      ]);
      const results = await runTurn(
        th,
        conv,
        [
          toolMessage("bash", { command: "echo ack-second-done", async: true }),
          textMessage("submitted"),
          textMessage("noticed"),
        ],
        "second",
        { append: true },
      );
      const bash = results.find(
        (entry) => entry.toolName === "bash" && resultText(entry).startsWith("Submitted"),
      );
      assert.ok(bash, JSON.stringify(results.map(resultText)));
      const text = resultText(bash);
      assert.match(text, /^Submitted background task task-[1-9][0-9]*\./);
      assert.doesNotMatch(text, /started|running|queued/i);
      const id = taskIdFromText(text);
      const record = await taskRecord(th, conv.id, id);
      assert.ok(record);
      assert.equal((bash.details as ShellToolDetails | undefined)?.taskId, id);
      assert.equal((bash.details as ShellToolDetails | undefined)?.backgrounded, true);
      await releaseCommand(dir, "ack-blocker");
      await waitForRecord(th, conv.id, id, "completed");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

test("code mode shell calls are strict sync by default and explicit async works inside them", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const logPath = (convId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${convId}-${taskId}.log`);
    let th!: TestHarness;
    th = await createTestHarness({
      env,
      extensions: [
        createCodemodeExtension({ timeoutMs: 15_000 }),
        createCodingToolsExtension(),
        createTasksExtension({
          backgroundAfterMs: 25,
          logPath,
          getHarness: () => th.harness,
        }),
      ],
    });
    try {
      const conv = await th.createConversation();
      const syncResults = await runTurn(th, conv, [
        toolMessage("codemode", {
          code: `const r = await tools.bash(${JSON.stringify({ command: "node -e \"setTimeout(() => console.log('cm-sync-ok'), 120)\"" })}); return JSON.stringify({ output: r.output, exitCode: r.exitCode, taskId: r.taskId ?? null });`,
        }),
        textMessage("script done"),
      ]);
      const cm = syncResults.find((entry) => entry.toolName === "codemode");
      assert.ok(cm, JSON.stringify(syncResults.map(resultText)));
      assert.equal(cm.isError, false, resultText(cm));
      assert.ok(resultText(cm).includes("cm-sync-ok"), resultText(cm));
      assert.ok(!resultText(cm).includes("task-"), resultText(cm));
      assert.deepEqual(await boardRecords(th, conv.id), []);
      assert.equal(await hasNotification(conv), false);

      th.faux.appendResponses([
        toolMessage("codemode", {
          code: `const r = await tools.bash({ command: "wait-for cm-gate && echo cm-async-ok", async: true }); return JSON.stringify(r);`,
        }),
        textMessage("async submitted in script"),
        textMessage("cm async noticed"),
      ]);
      const asyncResults = await runTurn(th, conv, undefined, "run async script", { append: true });
      const cmAsync = asyncResults.find((entry) => entry.toolName === "codemode");
      assert.ok(cmAsync);
      assert.equal(cmAsync.isError, false, resultText(cmAsync));
      const id = taskIdFromText(resultText(cmAsync));
      const rec = await taskRecord(th, conv.id, id);
      assert.ok(rec);
      assert.ok(rec.status === "queued" || rec.status === "running", rec.status);
      await releaseCommand(dir, "cm-gate");
      await waitForRecord(th, conv.id, id, "completed");
      await waitFor(() => hasNotification(conv), "code mode async completion notice");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      await th.cleanup();
    }
  });
});

type SchemaProps = { properties?: Record<string, { description?: string }> };

function propDescription(schema: unknown, key: string): string {
  return (schema as SchemaProps).properties?.[key]?.description ?? "";
}

test("tasks read receipts and schemas distinguish filter matches, scan limits, and sinceBytes semantics", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const logPath = (convId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${convId}-${taskId}.log`);
    let th!: TestHarness;
    th = await createTestHarness({
      env,
      extensions: [
        createCodemodeExtension({ timeoutMs: 15_000 }),
        createCodingToolsExtension(),
        createTasksExtension({
          backgroundAfterMs: 60_000,
          logPath,
          getHarness: () => th.harness,
        }),
      ],
    });
    try {
      const conv = await th.createConversation();
      const hitCmd =
        "node -e \"for (let i = 0; i < 100; i++) console.log('HIT ' + String(i).padStart(2, '0') + ' ' + 'x'.repeat(90))\"";
      const started = await runTurn(
        th,
        conv,
        [
          toolMessage("bash", { command: `wait-for hit-gate && ${hitCmd}`, async: true }),
          textMessage("started"),
          textMessage("hit task done"),
        ],
        "start hits",
      );
      const bashStart = started.find((e) => e.toolName === "bash");
      assert.ok(bashStart);
      const taskId = taskIdFromText(resultText(bashStart));
      await releaseCommand(dir, "hit-gate");
      await waitForRecord(th, conv.id, taskId, "completed");
      await waitFor(() => hasNotification(conv), "hit completion notification");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(() => th.faux.state.callCount === 3, "hit notification wake turn");

      const readTasksText = async (
        args: Record<string, unknown>,
        label: string,
      ): Promise<string> => {
        await runTurn(th, conv, [toolMessage("tasks", args), textMessage(label)], label, {
          append: true,
        });
        const page = await conv.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT);
        const texts: string[] = [];
        for (const entry of page.items) {
          if (entry.kind !== "pi.tool-result") continue;
          const model = (entry as { model?: unknown[] }).model ?? [];
          for (const msg of model) {
            if ((msg as { toolName?: string }).toolName === "tasks") {
              texts.push(resultText(msg as Parameters<typeof resultText>[0]));
            }
          }
        }
        const last = texts.at(-1);
        assert.ok(last !== undefined, `no tasks result for ${label}`);
        return last;
      };

      const tailText = await readTasksText(
        { action: "read", taskId, filter: "HIT", bytes: 256 },
        "read tail",
      );
      assert.ok(tailText.includes("Showing the last 2 of 100 matching lines."), tailText);
      assert.ok(tailText.includes("Scanned bytes [0, 9800) of 9800."), tailText);
      assert.ok(tailText.includes("99: HIT 98 "), tailText);
      assert.ok(tailText.includes("100: HIT 99 "), tailText);
      assert.match(tailText, /next sinceBytes: 9800 /);
      assert.ok(tailText.includes("98 omitted matching lines"), tailText);
      assert.ok(!/matched 2 of 100/.test(tailText), tailText);

      const headText = await readTasksText(
        { action: "read", taskId, filter: "HIT", bytes: 256, mode: "head" },
        "read head",
      );
      assert.ok(headText.includes("Showing the first 2 of 100 matching lines."), headText);

      const unfilteredTail = await readTasksText(
        { action: "read", taskId, sinceBytes: 500, bytes: 256, mode: "tail" },
        "read unfiltered",
      );
      assert.ok(unfilteredTail.includes("bytes 9544..9800 of 9800"), unfilteredTail);
      assert.match(unfilteredTail, /next sinceBytes: 9800 \(byte lower bound/);
      assert.ok(unfilteredTail.includes("endByte: 9544"), unfilteredTail);

      const agent = await conv.agent(BACKGROUND_CONTEXT);
      const tasksTool = agent.tools.find((tool) => tool.name === "tasks");
      assert.ok(tasksTool);
      assert.ok(tasksTool.description.includes("Completion notices arrive automatically"));
      const tasksParams = propDescription(tasksTool.parameters, "sinceBytes");
      assert.match(tasksParams, /lower bound/i);
      assert.match(tasksParams, /filter/i);
      const tasksOut = (tasksTool as unknown as { structuredOutputSchema?: unknown })
        .structuredOutputSchema;
      assert.match(propDescription(tasksOut, "sinceBytes"), /omitted/i);
      assert.match(propDescription(tasksOut, "totalMatchedLines"), /scanned/i);
      assert.match(propDescription(tasksOut, "matchedLines"), /shown|output/i);

      const cm = (
        await runTurn(
          th,
          conv,
          [
            toolMessage("codemode", {
              code: `const r = await tools.tasks({ action: "read", taskId: ${JSON.stringify(taskId)}, filter: "HIT", bytes: 256 }); return JSON.stringify({ matchedLines: r.matchedLines, totalMatchedLines: r.totalMatchedLines, fromByte: r.fromByte, endByte: r.endByte, totalBytes: r.totalBytes, sinceBytes: r.sinceBytes, scanTruncated: r.scanTruncated, output: r.output });`,
            }),
            textMessage("cm tasks done"),
          ],
          "cm read tasks",
          { append: true },
        )
      )
        .filter((e) => e.toolName === "codemode")
        .at(-1);
      assert.ok(cm && !cm.isError, resultText(cm ?? { content: [] }));
      const cmValue = JSON.parse(
        resultText(cm).slice(resultText(cm).indexOf("{"), resultText(cm).lastIndexOf("}") + 1),
      ) as Record<string, unknown>;
      assert.equal(cmValue.matchedLines, 2);
      assert.equal(cmValue.totalMatchedLines, 100);
      assert.equal(cmValue.fromByte, 0);
      assert.equal(cmValue.endByte, 9800);
      assert.equal(cmValue.totalBytes, 9800);
      assert.equal(cmValue.sinceBytes, 9800);
      assert.equal(cmValue.scanTruncated, false);
      assert.ok(String(cmValue.output).includes("100: HIT 99"));
    } finally {
      await releaseCommand(dir, "hit-gate");
      await th.cleanup();
    }
  });
});

test("shell background handoff distinguishes taskId handle from completion for text and code mode", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const logPath = (convId: ConversationId, taskId: BackgroundTaskId) =>
      join(dir, `${convId}-${taskId}.log`);
    let th!: TestHarness;
    th = await createTestHarness({
      env,
      extensions: [
        createCodemodeExtension({ timeoutMs: 15_000 }),
        createCodingToolsExtension(),
        createTasksExtension({
          backgroundAfterMs: 25,
          logPath,
          getHarness: () => th.harness,
        }),
      ],
    });
    try {
      const conv = await th.createConversation();
      const handedOff = await runTurn(
        th,
        conv,
        [
          toolMessage("bash", { command: "wait-for detach-gate && echo detach-done" }),
          textMessage("detached noted"),
          textMessage("detach finished"),
        ],
        "handoff",
      );
      const fgBash = handedOff.find((e) => e.toolName === "bash");
      assert.ok(fgBash);
      const fgText = resultText(fgBash);
      assert.match(fgText, /has not finished/);
      assert.match(fgText, /automatic/i);
      assert.match(fgText, /poll/i);
      const fgId = taskIdFromText(fgText);
      await releaseCommand(dir, "detach-gate");
      await waitForRecord(th, conv.id, fgId, "completed");
      await waitFor(() => hasNotification(conv), "detach completion notice");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(() => th.faux.state.callCount === 3, "detach wake turn");

      const cmResults = await runTurn(
        th,
        conv,
        [
          toolMessage("codemode", {
            code: `const r = await tools.bash({ command: "wait-for cm-bg-gate && echo cm-bg-done", async: true }); return JSON.stringify(r);`,
          }),
          textMessage("cm submitted"),
          textMessage("cm finished"),
        ],
        "cm async",
        { append: true },
      );
      const cm = cmResults.filter((e) => e.toolName === "codemode").at(-1);
      assert.ok(cm && !cm.isError, resultText(cm ?? { content: [] }));
      const jsonStart = resultText(cm).indexOf("{");
      const payload = JSON.parse(
        resultText(cm).slice(jsonStart, resultText(cm).lastIndexOf("}") + 1),
      ) as { output: string; truncated: boolean; taskId: string };
      assert.equal(typeof payload.taskId, "string");
      assert.match(payload.taskId, /^task-\d+$/);
      assert.equal(payload.output, "");
      assert.equal(payload.truncated, false);

      const agent = await conv.agent(BACKGROUND_CONTEXT);
      const bashTool = agent.tools.find((tool) => tool.name === "bash");
      assert.ok(bashTool);
      assert.match(bashTool.description, /taskId.*not/i);
      assert.match(bashTool.description, /automatic/i);
      assert.match(bashTool.description, /poll/i);
      const bashOut = (bashTool as unknown as { structuredOutputSchema?: unknown })
        .structuredOutputSchema;
      const taskIdDesc = propDescription(bashOut, "taskId");
      assert.match(taskIdDesc, /handle|still/i);
      assert.match(taskIdDesc, /automatic/i);

      await releaseCommand(dir, "cm-bg-gate");
      await waitForRecord(th, conv.id, BackgroundTaskId.parse(payload.taskId), "completed");
      await waitFor(() => hasNotification(conv), "cm bg completion notice");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(() => th.faux.state.callCount === 6, "cm bg wake turn");
    } finally {
      await releaseCommand(dir, "detach-gate");
      await releaseCommand(dir, "cm-bg-gate");
      await th.cleanup();
    }
  });
});

test("nested executeTool shell calls are strict sync and not eligible for manual handoff", async () => {
  await withTempDir(async (dir) => {
    const { env } = fakeEnv(dir);
    const nestedCaller = defineTool({
      name: "call_bash_nested",
      description: "Calls bash through executeTool.",
      parameters: obj({ command: str() }),
      execute: async (args, api, context) => {
        const nested = await api.executeTool("bash", { command: args.command }, context);
        return {
          output: [{ type: "text", text: JSON.stringify(nested.structuredOutput ?? null) }],
        };
      },
    });
    let th!: TestHarness;
    th = await createTestHarness({
      env,
      extensions: [
        createCodingToolsExtension(),
        createTasksExtension({
          backgroundAfterMs: 20,
          logPath: (convId, taskId) => join(dir, `${convId}-${taskId}.log`),
          getHarness: () => th.harness,
        }),
        defineExtension({ name: "test.nested-shell-caller", tools: [nestedCaller] }),
      ],
    });
    try {
      const conv = await th.createConversation();
      th.faux.setResponses([
        toolMessage("call_bash_nested", { command: "wait-for strict-gate && echo strict-done" }),
        textMessage("nested finished"),
      ]);
      await conv.submit({ type: "input", content: "go nested" }, BACKGROUND_CONTEXT);
      await waitFor(
        async () => (await rawShellTasks(th, conv.id)).length === 1,
        "nested shell task created",
      );
      const raw = (await rawShellTasks(th, conv.id))[0];
      assert.ok(raw);
      await waitFor(async () => {
        const t = await th.harness.getTask(raw.id, BACKGROUND_CONTEXT);
        return t?.state.status === "running";
      }, "nested shell running past backgroundAfterMs");
      await new Promise((resolve) => setTimeout(resolve, 80));
      const stillRunning = await th.harness.getTask(raw.id, BACKGROUND_CONTEXT);
      assert.ok(
        stillRunning && stillRunning.state.status === "running",
        "strict nested call must not hand off on timer",
      );
      assert.equal(isOwnedBackgroundShellTask(stillRunning, conv.id, raw.id), false);
      assert.deepEqual(await boardRecords(th, conv.id), []);
      assert.equal(
        await handoffConversationTask(
          th.harness,
          conv.id,
          BackgroundTaskId.from(raw.id),
          BACKGROUND_CONTEXT,
        ),
        undefined,
      );
      await releaseCommand(dir, "strict-gate");
      await conv.waitForIdle(BACKGROUND_CONTEXT);
      const results = await toolResults(conv);
      const outer = results.find((entry) => entry.toolName === "call_bash_nested");
      assert.ok(outer, JSON.stringify(results.map(resultText)));
      assert.ok(resultText(outer).includes("strict-done"), resultText(outer));
      assert.ok(!resultText(outer).includes("task-"), resultText(outer));
      assert.equal(await hasNotification(conv), false);
    } finally {
      await th.cleanup();
    }
  });
});
