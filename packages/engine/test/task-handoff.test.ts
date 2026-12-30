import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type BackgroundTaskId,
  liveStateOf,
  parseTaskNotification,
  type ShellToolDetails,
  TASK_NOTIFICATION_ENTRY_KIND,
} from "@eevee/protocol";
import {
  apiError,
  lastMessage,
  messageText,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

test("manual handoff moves a live foreground Shell call to the same background task and log", async () => {
  await withTempDir(async (dir) => {
    const flagPath = join(dir, "release.flag").replace(/\\/g, "/");
    const scriptPath = join(dir, "handoff-child.mjs").replace(/\\/g, "/");
    await writeFile(
      scriptPath,
      [
        'import fs from "node:fs";',
        `const flag = ${JSON.stringify(flagPath)};`,
        "let i = 0;",
        'console.log("line-0");',
        "const timer = setInterval(() => {",
        "  i++;",
        '  console.log("line-" + i);',
        "  if (i >= 2 && fs.existsSync(flag)) {",
        "    clearInterval(timer);",
        '    console.log("after-flag");',
        "    process.exit(0);",
        "  }",
        "}, 50);",
      ].join("\n"),
    );
    const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
    const command = `${nodeBin} ${JSON.stringify(scriptPath)}`;

    await withTestEngine(
      async ({ client }) => {
        await client.patchSettings({ backgroundAfterMs: 60_000 });
        const projectId = (await client.createProject({ workspaces: [dir], title: "Handoff" }))
          .project.id;
        await client.sendRouterMessage(projectId, { text: "manual-handoff-start" });

        const owner = { kind: "router" } as const;
        let attached: BackgroundTaskId | undefined;
        for await (const event of client.streamAgent(
          projectId,
          { kind: "router" },
          {
            signal: AbortSignal.timeout(10_000),
          },
        )) {
          if (event.type !== "snapshot" && event.type !== "patch") continue;
          const slot = liveStateOf(event.view)?.tools?.find((tool) => tool.name === "bash");
          const details = slot?.details as ShellToolDetails | undefined;
          if (
            details?.kind === "shell" &&
            details.backgrounded === false &&
            slot?.output?.includes("line-0")
          ) {
            attached = details.taskId;
            break;
          }
        }
        assert.ok(attached, "the streaming command has an ID before handoff");
        const taskId = attached;
        assert.deepEqual((await client.listTasks(projectId, owner)).tasks, []);
        assert.deepEqual((await client.listProjectTasks(projectId)).tasks, []);
        await assert.rejects(
          client.lookupTask(projectId, undefined, taskId),
          apiError(404, "task_not_found"),
        );
        await assert.rejects(
          client.readTask(projectId, owner, taskId),
          apiError(404, "task_not_found"),
        );
        const handedOff = await client.handoffTask(projectId, owner, taskId);
        assert.equal(handedOff.task.id, taskId);
        assert.equal(handedOff.task.status, "running");
        const active = await client.listProjectTasks(projectId, { status: "active" });
        assert.deepEqual(active.tasks, [{ ...handedOff.task, owner }]);

        await writeFile(flagPath, "release");

        let finishedText = "";
        await waitFor(async () => {
          const slice = await client.readTask(projectId, owner, taskId, {
            mode: "head",
            bytes: 65536,
          });
          if (slice.task.status !== "completed") return false;
          finishedText = slice.output.text;
          return finishedText.includes("after-flag");
        }, "handed-off Shell task to finish naturally");
        assert.equal(finishedText.match(/line-0/g)?.length, 1);

        await waitFor(async () => {
          const listed = await client.listAgentEntries(
            projectId,
            { kind: "router" },
            {
              order: "ascending",
              limit: 100,
            },
          );
          const result = listed.entries
            .flatMap((entry) => entry.model ?? [])
            .find((message) => message.role === "toolResult" && message.toolName === "bash");
          const details = (result as { details?: ShellToolDetails } | undefined)?.details;
          return (
            details?.taskId === taskId &&
            details.backgrounded === true &&
            listed.entries.filter(
              (entry) =>
                entry.kind === TASK_NOTIFICATION_ENTRY_KIND &&
                parseTaskNotification(entry.data)?.taskId === taskId,
            ).length === 1
          );
        }, "tool result and completion notice for the same background task");

        await assert.rejects(
          client.handoffTask(projectId, owner, taskId),
          apiError(409, "task_not_running"),
        );
      },
      {
        dir,
        responseFactory: (context) => {
          const last = lastMessage(context);
          if (last?.role === "user" && messageText(last).includes("manual-handoff-start")) {
            return fauxAssistantMessage([fauxToolCall("bash", { command })], {
              stopReason: "toolUse",
            });
          }
          if (last?.role === "user" && messageText(last).startsWith("Background task ")) {
            return fauxAssistantMessage("Background task noted.");
          }
          if (last?.role === "toolResult" && last.toolName === "bash") {
            return fauxAssistantMessage("Shell turn finished.");
          }
          return fauxAssistantMessage("ack");
        },
      },
    );
  });
});
