import assert from "node:assert/strict";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import { parseConversationView, parseFilePart, type SendTicketRequest } from "@eevee/protocol";
import { EeveeApiError, type TaskOwner, type TaskStreamEvent } from "@eevee/protocol/client";
import {
  lastMessage,
  messageText,
  startTestEngine,
  type TestEngineContext,
  waitFor,
  withTempDir,
  withTestEngine,
} from "./helpers.ts";

let sharedCtx: TestEngineContext | undefined;
async function sharedEngine(): Promise<TestEngineContext> {
  sharedCtx ??= await startTestEngine();
  return sharedCtx;
}
after(async () => {
  await sharedCtx?.close();
});

const workerConversations = new Map<string, number>();

function workerConversation(ticketId: string): number {
  const conversationId = workerConversations.get(ticketId);
  assert.ok(conversationId !== undefined, `Missing Worker for ${ticketId}`);
  return conversationId;
}

function owner(ticketId: string, conversationId = workerConversation(ticketId)): TaskOwner {
  return { kind: "ticket", ticketId, conversationId };
}

async function startTicket(
  client: import("@eevee/protocol/client").EeveeClient,
  projectId: string,
  title: string,
  content: string,
): Promise<string> {
  const { ticket } = await client.createTicket(projectId, { title });
  const { conversationId } = await client.sendTicket(projectId, ticket.id, {
    content,
    target: { kind: "start", title },
  });
  workerConversations.set(ticket.id, conversationId);
  return ticket.id;
}

test("withdraws a queued steer without stopping the Router, and restores remaining steers on Stop", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    const prompts = join(ws, ".agents", "prompts");
    await mkdir(prompts, { recursive: true });
    await writeFile(join(prompts, "hold.md"), "Hold the run for $1");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let routedText = "";
    const brain: FauxResponseFactory = async (context) => {
      const last = lastMessage(context);
      routedText = last ? messageText(last) : "";
      await held;
      return fauxAssistantMessage("Finished");
    };
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(Array.from({ length: 30 }, () => brain));
    const { client, engine } = sharedCtx;
    {
      const { project } = await client.createProject({ title: "Queue", workspaces: [ws] });
      const handle = await engine.openProject(project.id);
      assert.deepEqual(await client.listPromptTemplates(project.id), {
        templates: [{ name: "hold", description: "Hold the run for $1" }],
      });
      await client.sendRouterMessage(project.id, { text: "/hold testing" });
      await waitFor(() => routedText !== "", "generation to start");
      assert.match(routedText, /Hold the run for testing/);
      await client.sendRouterMessage(project.id, { text: "First steer" });
      await client.sendRouterMessage(project.id, { text: "Second steer" });
      const watch = await handle.router.watch();
      const [first, second] = parseConversationView(
        JSON.parse(JSON.stringify(watch.value)),
      ).queuedInputs;
      await watch.stop();
      assert.equal(first?.mode, "steer");
      assert.equal(second?.mode, "steer");
      assert.deepEqual(await client.withdrawRouterInput(project.id, first.id), {
        restored: [{ id: first.id, text: "First steer" }],
      });
      assert.deepEqual(await client.withdrawRouterInput(project.id, first.id), { restored: [] });
      assert.equal((await client.getProjectState(project.id)).router.activity, "running");
      const stopping = client.stopRouter(project.id);
      await waitFor(async () => {
        const view = await handle.router.watch();
        try {
          return (
            parseConversationView(JSON.parse(JSON.stringify(view.value))).queuedInputs.length === 0
          );
        } finally {
          await view.stop();
        }
      }, "Stop to withdraw queued input");
      release();
      assert.deepEqual(await stopping, { restored: [{ id: second.id, text: "Second steer" }] });
    }
  });
});

test("router, ticket, inbox, and task routes enforce representative 405 Allow headers and strict param/query validation", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const sharedCtx = await sharedEngine();
    const { client, url } = sharedCtx;
    {
      const projectId = (await client.createProject({ workspaces: [ws], title: "Validation" }))
        .project.id;

      for (const [method, path, allow] of [
        ["POST", `/projects/${projectId}/router/entries`, "GET"],
        ["PUT", `/projects/${projectId}/tickets`, "GET, POST"],
        ["POST", `/projects/${projectId}/tickets/tk-11111111/workers/1/tasks/task-1`, "GET"],
        ["GET", `/projects/${projectId}/tickets/tk-11111111/workers/1/tasks/task-1/kill`, "POST"],
      ] as const) {
        const res = await fetch(`${url}/api${path}`, { method });
        assert.equal(res.status, 405, `${method} ${path}`);
        assert.equal(res.headers.get("allow"), allow);
      }

      for (const path of [
        `/projects/${projectId}/router/entries?limit=0`,
        `/projects/${projectId}/router/entries?order=sideways`,
        `/projects/${projectId}/router/entries?cursor=not!valid`,
        `/projects/${projectId}/tickets/tk-11111111/workers/0/entries`,
        `/projects/${projectId}/tickets/tk-11111111/workers/01/stream`,
        `/projects/${projectId}/tickets/tk-11111111/workers/9007199254740992/tasks`,
        `/projects/${projectId}/tickets/tk-11111111/workers/1/tasks?status=bogus`,
        `/projects/${projectId}/tickets/tk-11111111/workers/1/tasks?limit=101`,
        `/projects/${projectId}/tickets/tk-11111111/workers/1/tasks/task-1?mode=middle`,
        `/projects/${projectId}/tickets/tk-11111111/workers/1/tasks/task-1?bytes=0`,
        `/projects/${projectId}/tickets/tk-11111111/workers/1/tasks/task-1?filter=${encodeURIComponent("/[/")}`,
        `/projects/${projectId}/tickets/tk-11111111/workers/1/tasks/task-1?contextLines=1`,
      ]) {
        const res = await fetch(`${url}/api${path}`);
        assert.equal(res.status, 400, path);
      }
    }
  });
});

test("listRouterEntries paginates ascending/descending, enforces min/max bounds, and rejects bad cursors", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const paginationBrain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      const text = last?.role === "user" ? messageText(last) : "";
      return fauxAssistantMessage(`reply ${text.replace("msg ", "")}`);
    };
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(Array.from({ length: 30 }, () => paginationBrain));
    const { client, engine } = sharedCtx;
    {
      const projectId = (await client.createProject({ workspaces: [ws], title: "History" })).project
        .id;
      const handle = await engine.openProject(projectId);
      for (const text of ["msg 1", "msg 2", "msg 3"]) {
        await client.sendRouterMessage(projectId, { text });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      }
      const collect = async (order: "ascending" | "descending") => {
        const ids: number[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listRouterEntries(projectId, {
            order,
            limit: 2,
            ...(cursor === undefined ? {} : { cursor }),
          });
          ids.push(...page.entries.map((entry) => entry.id));
          cursor = page.nextCursor;
        } while (cursor !== undefined);
        return ids;
      };
      const asc = await collect("ascending");
      assert.ok(asc.length >= 6);
      assert.deepEqual(
        asc,
        [...asc].sort((a, b) => a - b),
      );
      assert.deepEqual([...(await collect("descending"))].reverse(), asc);

      const lo = asc[1];
      const hi = asc[asc.length - 2];
      assert.ok(lo !== undefined && hi !== undefined);
      const bounded = await client.listRouterEntries(projectId, {
        order: "ascending",
        minEntryId: lo,
        maxEntryId: hi,
        limit: 50,
      });
      assert.deepEqual(
        bounded.entries.map((entry) => entry.id),
        asc.slice(1, -1),
      );

      const firstAscPage = await client.listRouterEntries(projectId, {
        order: "ascending",
        limit: 2,
      });
      for (const cursor of [
        Buffer.from(JSON.stringify([1, 2]), "utf8").toString("base64url"),
        Buffer.from("{not-json", "utf8").toString("base64url"),
      ]) {
        await assert.rejects(
          client.listRouterEntries(projectId, { cursor }),
          (error: unknown) =>
            error instanceof EeveeApiError &&
            error.status === 400 &&
            error.error.code === "invalid_query",
        );
      }
      await assert.rejects(
        client.listRouterEntries(projectId, {
          order: "descending",
          cursor: firstAscPage.nextCursor,
        }),
        (error: unknown) =>
          error instanceof EeveeApiError &&
          error.status === 400 &&
          error.error.code === "invalid_query",
      );
    }
  });
});

test("answerInbox and dismissInbox handle valid answers, 404, 400 count mismatch, and 409 inbox_closed", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("ask-me")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ask_user", {
                kind: "question",
                questions: [
                  {
                    question: "Port?",
                    options: [{ label: "3000" }, { label: "8080" }],
                    recommended: "3000",
                  },
                  {
                    question: "Checks?",
                    multiSelect: true,
                    options: [
                      { label: "Lint", description: "Check style", preview: "`npm run lint`" },
                      { label: "Tests" },
                    ],
                  },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("The user answered your questions")) {
          return fauxAssistantMessage("using port 8080 on localhost");
        }
        if (text.includes("The user dismissed your review request")) {
          return fauxAssistantMessage("noted dismissed review");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "ask_user") {
        return fauxAssistantMessage("waiting for user answers");
      }
      return fauxAssistantMessage("ok");
    };
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(Array.from({ length: 30 }, () => brain));
    const { client, engine } = sharedCtx;
    {
      const projectId = (await client.createProject({ workspaces: [ws], title: "Inbox" })).project
        .id;
      const handle = await engine.openProject(projectId);

      await assert.rejects(
        client.answerInbox(projectId, "inb-99", { answers: ["a"] }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "inbox_not_found",
      );
      await assert.rejects(
        client.dismissInbox(projectId, "inb-99"),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "inbox_not_found",
      );

      await client.sendRouterMessage(projectId, { text: "ask-me" });
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.inbox.some((item) => item.id === "inb-1" && item.status === "pending");
      }, "inbox item inb-1 to be recorded");

      await assert.rejects(
        client.answerInbox(projectId, "inb-1", { answers: ["only-one"] }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 400 &&
          err.error.code === "invalid_request",
      );
      const answered = await client.answerInbox(projectId, "inb-1", {
        answers: ["8080", "Lint, Tests"],
      });
      assert.equal(answered.item.id, "inb-1");
      assert.equal(answered.item.status, "answered");
      if (answered.item.payload.kind === "question") {
        assert.deepEqual(answered.item.payload.answers, ["8080", "Lint, Tests"]);
      }
      await assert.rejects(
        client.answerInbox(projectId, "inb-1", { answers: ["8080", "Lint, Tests"] }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "inbox_closed",
      );
      await waitFor(async () => {
        const page = await client.listRouterEntries(projectId, { order: "descending" });
        return page.entries.some((entry) =>
          JSON.stringify(entry).includes("using port 8080 on localhost"),
        );
      }, "router to resume after inbox answer");

      const reviewItem = await handle.inbox.create(
        { kind: "review", summary: "Check generated output" },
        BACKGROUND_CONTEXT,
      );
      const dismissed = await client.dismissInbox(projectId, reviewItem.id);
      assert.equal(dismissed.item.status, "dismissed");
      await assert.rejects(
        client.dismissInbox(projectId, reviewItem.id),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "inbox_closed",
      );
      await assert.rejects(
        client.answerInbox(projectId, reviewItem.id, { response: "too late" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "inbox_closed",
      );
      await waitFor(async () => {
        const page = await client.listRouterEntries(projectId, { order: "descending" });
        return page.entries.some((entry) =>
          JSON.stringify(entry).includes("noted dismissed review"),
        );
      }, "router to receive dismiss notice");
    }
  });
});

test("readWorkerTask supports head/tail/sinceBytes and killWorkerTask cancels task and wakes Worker with cancelled-by-user notice", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
    const longTaskCmd = `${nodeBin} -e 'let i=0; const t=setInterval(()=>{ i++; process.stdout.write("tick-"+i+"\\n"); }, 50); setTimeout(()=>clearInterval(t), 15000);'`;
    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("launch-bg-task")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: longTaskCmd, background: true })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("cancelled by the user")) {
          return fauxAssistantMessage("worker noted user cancellation");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return fauxAssistantMessage("started background task-1");
      }
      return fauxAssistantMessage("ack");
    };
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(Array.from({ length: 30 }, () => brain));
    const { client } = sharedCtx;
    {
      const projectId = (await client.createProject({ workspaces: [ws], title: "Tasks" })).project
        .id;
      const workerId = await startTicket(client, projectId, "Runner", "launch-bg-task");
      await waitFor(async () => {
        const view = await client.listTasks(projectId, owner(workerId));
        return view.tasks.some((t) => t.id === "task-1" && t.status === "running");
      }, "worker task-1 to start running");
      await waitFor(async () => {
        const entries = await client.listTicketRunEntries(
          projectId,
          workerId,
          workerConversation(workerId),
          { order: "ascending" },
        );
        return entries.entries.some((e) => JSON.stringify(e).includes("started background task-1"));
      }, "worker initial turn to settle");

      let slice = await client.readTask(projectId, owner(workerId), "task-1", {
        mode: "head",
        bytes: 256,
      });
      await waitFor(async () => {
        slice = await client.readTask(projectId, owner(workerId), "task-1", {
          mode: "head",
          bytes: 256,
        });
        return slice.output.text.includes("tick-1\n") && slice.output.text.includes("tick-2\n");
      }, "initial background output ticks");
      const firstCursor = slice.output.endByte;
      assert.ok(firstCursor > 0);

      let incremental = await client.readTask(projectId, owner(workerId), "task-1", {
        sinceBytes: firstCursor,
      });
      await waitFor(async () => {
        incremental = await client.readTask(projectId, owner(workerId), "task-1", {
          sinceBytes: firstCursor,
        });
        return incremental.output.endByte > firstCursor;
      }, "incremental output after firstCursor");
      assert.equal(incremental.output.fromByte, firstCursor);
      assert.equal(incremental.output.text.includes("tick-1\n"), false);
      assert.ok(
        (
          await client.readTask(projectId, owner(workerId), "task-1", {
            mode: "tail",
            bytes: 256,
          })
        ).output.text.length > 0,
      );

      await assert.rejects(
        client.readTask(projectId, owner("tk-99999999", 999999), "task-1"),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "ticket_not_found",
      );
      await assert.rejects(
        client.readTask(projectId, owner(workerId), "task-999"),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 404 && err.error.code === "task_not_found",
      );

      const killed = await client.killTask(projectId, owner(workerId), "task-1");
      assert.equal(killed.task.status, "cancelled");
      assert.equal(killed.task.cancelReason, "user");
      await assert.rejects(
        client.killTask(projectId, owner(workerId), "task-1"),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 409 &&
          err.error.code === "task_not_running",
      );
      await waitFor(
        async () => (await client.getTicket(projectId, workerId)).ticket.status === "review",
        "worker to settle after kill",
      );
      const workerAfterKill = await client.listTicketRunEntries(
        projectId,
        workerId,
        workerConversation(workerId),
        { limit: 500 },
      );
      assert.ok(
        workerAfterKill.entries.some((e) => JSON.stringify(e).includes("cancelled by the user")),
      );
      assert.deepEqual(
        (await client.listTasks(projectId, owner(workerId), { status: "active" })).tasks,
        [],
      );
    }
  });
});

test("listWorkerTasks, filtered/paged readWorkerTask, ambiguous prefix 400, and streamWorkerTask SSE over HTTP", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
    const firstCmd = `${nodeBin} -e 'console.log("line-1"); console.log("line-2"); console.log("ERR: boom-marker"); console.log("line-4");'`;
    const quickCmd = `${nodeBin} -e 'console.log("ok")'`;
    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user" && messageText(last).includes("launch-many")) {
        return fauxAssistantMessage(
          [
            fauxToolCall("bash", { command: firstCmd, background: true }),
            ...Array.from({ length: 9 }, () =>
              fauxToolCall("bash", { command: quickCmd, background: true }),
            ),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "user" && messageText(last).includes("Background task")) {
        return fauxAssistantMessage("worker noted task event");
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return fauxAssistantMessage("started background command");
      }
      return fauxAssistantMessage("ack");
    };
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(Array.from({ length: 30 }, () => brain));
    const { client } = sharedCtx;
    {
      const projectId = (await client.createProject({ workspaces: [ws], title: "TaskStream" }))
        .project.id;
      const workerId = await startTicket(client, projectId, "Streamer", "launch-many");

      await waitFor(async () => {
        const view = await client.listTasks(projectId, owner(workerId), {
          status: "finished",
          limit: 20,
        });
        return view.tasks.length === 10;
      }, "all ten quick tasks to finish");

      assert.equal(
        (await client.listTasks(projectId, owner(workerId), { status: "active" })).tasks.length,
        0,
      );
      const limited = await client.listTasks(projectId, owner(workerId), {
        status: "finished",
        limit: 3,
      });
      assert.deepEqual(
        limited.tasks.map((t) => t.id),
        ["task-8", "task-9", "task-10"],
      );

      const filtered = await client.readTask(projectId, owner(workerId), "task-1", {
        filter: "BOOM-MARKER",
        contextLines: 1,
      });
      assert.equal(filtered.output.matchedLines, 1);
      assert.ok(filtered.output.text.includes("2- line-2"));
      assert.ok(filtered.output.text.includes("3: ERR: boom-marker"));
      assert.ok(filtered.output.text.includes("4- line-4"));
      const isAmbiguous = (err: unknown): boolean =>
        err instanceof EeveeApiError && err.status === 400 && err.error.code === "task_ambiguous";
      await assert.rejects(client.readTask(projectId, owner(workerId), "1"), isAmbiguous);
      await assert.rejects(client.killTask(projectId, owner(workerId), "1"), isAmbiguous);
      await assert.rejects(async () => {
        for await (const _evt of client.streamTask(projectId, owner(workerId), "1")) {
        }
      }, isAmbiguous);

      const terminalEvents: TaskStreamEvent[] = [];
      for await (const evt of client.streamTask(projectId, owner(workerId), "task-1")) {
        terminalEvents.push(evt);
      }
      assert.deepEqual(
        terminalEvents.map((e) => e.type),
        ["snapshot", "end"],
      );
      const [snapshot, end] = terminalEvents;
      assert.ok(snapshot?.type === "snapshot");
      if (snapshot?.type === "snapshot") {
        assert.equal(snapshot.task.status, "completed");
        assert.ok(snapshot.output.text.includes("ERR: boom-marker"));
      }
      assert.ok(end?.type === "end");
      if (end?.type === "end") assert.equal(end.reason, "terminal");
    }
  });
});

test("HTTP returns 410 log_unavailable when a finished worker task disk log is deleted, and streamWorkerTask closes on server shutdown", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user" && messageText(last).includes("run-steady")) {
        return fauxAssistantMessage(
          [
            fauxToolCall("bash", {
              command: `${nodeBin} -e 'console.log("steady"); setTimeout(() => {}, 15000);'`,
              background: true,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "user" && messageText(last).includes("run-quick")) {
        return fauxAssistantMessage(
          [
            fauxToolCall("bash", {
              command: `${nodeBin} -e 'console.log("finished-log-line");'`,
              background: true,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return fauxAssistantMessage("started background task");
      }
      return fauxAssistantMessage("ack");
    };

    let projectId = "";
    let quickId = "";
    let logPath = "";
    await withTestEngine(
      async ({ client }) => {
        projectId = (await client.createProject({ workspaces: [ws], title: "LogGone" })).project.id;
        quickId = await startTicket(client, projectId, "TaskLog", "run-quick");
        await waitFor(async () => {
          const res = await client.listTasks(projectId, owner(quickId), { status: "finished" });
          const finished = res.tasks.find((t) => t.id === "task-1");
          if (finished?.logPath) logPath = finished.logPath;
          return finished !== undefined;
        }, "task-1 to finish");
        assert.match(
          (await client.readTask(projectId, owner(quickId), "task-1")).output.text,
          /finished-log-line/,
        );
        assert.ok(logPath.length > 0);
      },
      { dir, dataDir: home, responseFactory: brain },
    );
    await rm(logPath, { force: true });
    await withTestEngine(
      async ({ client, foreground }) => {
        const isLogUnavailable = (err: unknown): boolean =>
          err instanceof EeveeApiError &&
          err.status === 410 &&
          err.error.code === "log_unavailable";
        await assert.rejects(
          client.readTask(projectId, owner(quickId), "task-1"),
          isLogUnavailable,
        );
        await assert.rejects(async () => {
          for await (const _evt of client.streamTask(projectId, owner(quickId), "task-1")) {
          }
        }, isLogUnavailable);

        const steadyId = await startTicket(client, projectId, "Keeper", "run-steady");
        await waitFor(async () => {
          const view = await client.listTasks(projectId, owner(steadyId));
          return view.tasks.some((t) => t.id === "task-1" && t.status === "running");
        }, "steady task-1 running before server close");
        const events: TaskStreamEvent[] = [];
        const streamDone = (async () => {
          for await (const evt of client.streamTask(projectId, owner(steadyId), "task-1")) {
            events.push(evt);
          }
        })();
        await waitFor(() => events.length >= 1, "snapshot received before server close");
        await foreground.close();
        await streamDone;
        const lastEvent = events.at(-1);
        assert.equal(lastEvent?.type, "end");
        if (lastEvent?.type === "end") assert.equal(lastEvent.reason, "closed");
      },
      { dir, dataDir: home, responseFactory: brain },
    );
  });
});

const image = {
  kind: "inline",
  name: "view.png",
  mimeType: "image/png",
  data: Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489",
    "hex",
  ).toString("base64"),
} as const;

test("Worker messages share Router attachments, workspace mentions, templates and skills; retries are scoped to the Ticket", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "app");
    const skills = join(ws, ".agents", "skills", "inspect");
    const prompts = join(ws, ".agents", "prompts");
    await mkdir(skills, { recursive: true });
    await mkdir(prompts, { recursive: true });
    await writeFile(
      join(skills, "SKILL.md"),
      "---\nname: inspect\ndescription: Inspect files\n---\nUse the project conventions.",
    );
    await writeFile(join(prompts, "inspect.md"), "/skill:inspect Inspect $1 and @notes.md");
    await writeFile(join(ws, "notes.md"), "Workspace note.");
    const seen: Message[] = [];
    const summaries: string[] = [];
    const openingStarted = Promise.withResolvers<void>();
    const releaseOpening = Promise.withResolvers<void>();
    let holdOpening = true;
    const responseFactory: FauxResponseFactory = async (ctx) => {
      const m = lastMessage(ctx);
      if (m?.role === "user" && messageText(m).startsWith("Stop working on the current task.")) {
        summaries.push(messageText(m));
        return fauxAssistantMessage("Layout inspected.");
      }
      if (m?.role === "user" && !messageText(m).startsWith("Ticket tk-")) {
        seen.push(m);
        if (holdOpening) {
          holdOpening = false;
          openingStarted.resolve();
          await releaseOpening.promise;
        }
      }
      return fauxAssistantMessage("Inspected.");
    };
    await withTestEngine(
      async ({ client }) => {
        const {
          project: { id },
        } = await client.createProject({ workspaces: [ws] });
        const { ticket: t } = await client.createTicket(id, {
          title: "Layout",
          body: "Check small screens.",
        });
        const input: SendTicketRequest = {
          content: "/inspect layout",
          target: { kind: "start", title: "Inspect layout" },
          attachments: [image, { kind: "workspace", workspace: 0, path: "notes.md" }],
          requestId: "message-1",
        };
        const first = await client.sendTicket(id, t.id, input);
        await openingStarted.promise;
        assert.equal(seen.length, 1);
        const m = seen[0];
        assert.ok(m?.role === "user" && Array.isArray(m.content));
        const text = messageText(m);
        assert.match(text, /Check small screens/);
        assert.match(text, /Use the project conventions/);
        assert.match(text, /Inspect layout/);
        assert.match(text, /Workspace note/);
        assert.equal(
          m.content.filter((p) => p.type === "text" && parseFilePart(p.text)?.path === "notes.md")
            .length,
          1,
        );
        assert.ok(m.content.some((p) => p.type === "image" && p.data === image.data));
        const page = await client.listTicketRunEntries(id, t.id, first.conversationId);
        const opening = page.entries.find((entry) => entry.kind === "pi.user");
        assert.match(JSON.stringify(opening), /blobUrl/);
        assert.ok(!JSON.stringify(opening).includes(image.data));
        await rename(join(ws, "notes.md"), join(ws, "moved.md"));
        const replay = await client.sendTicket(id, t.id, input);
        assert.equal(replay.ticket.workers.at(-1)?.n, 1);
        assert.equal(replay.ticket.status, "running");
        await assert.rejects(
          client.sendTicket(id, t.id, { ...input, content: "Different" }),
          (e: unknown) =>
            e instanceof EeveeApiError &&
            e.status === 422 &&
            e.error.code === "idempotency_mismatch",
        );
        const second = await client.sendTicket(id, t.id, {
          target: { kind: "send", conversationId: first.conversationId },
          attachments: [image],
          requestId: "message-2",
        });
        assert.equal(
          second.ticket.workers.at(-1)?.conversationId,
          first.ticket.workers.at(-1)?.conversationId,
        );
        releaseOpening.resolve();
        await waitFor(
          async () => (await client.getTicket(id, t.id)).ticket.status === "review",
          "image-only answer",
        );
        assert.equal(seen.length, 2);
        const img = seen[1];
        assert.ok(
          img?.role === "user" && Array.isArray(img.content) && img.content[0]?.type === "image",
        );
        const late = await client.sendTicket(id, t.id, {
          target: { kind: "send", conversationId: first.conversationId },
          content: "Too late",
          requestId: "message-3",
        });
        assert.equal(late.reportId, "R-00001");
        assert.equal(late.conversationId, first.conversationId);
        assert.equal(late.run, first.run);
        assert.equal(seen.length, 2);
        const compact = await client.compactTicket(id, t.id, first.conversationId, {
          instructions: "Keep layout details",
        });
        assert.equal(compact.ok, true);
        assert.equal(compact.compacted, true);
        assert.equal((await client.compactTicket(id, t.id, first.conversationId)).compacted, false);
        assert.equal(summaries.length, 1);
        assert.match(summaries[0] ?? "", /Keep layout details/);
        assert.equal((await client.getTicket(id, t.id)).ticket.workers.at(-1)?.n, 1);
        const { ticket: other } = await client.createTicket(id, { title: "Second" });
        await assert.rejects(
          client.compactTicket(id, other.id, first.conversationId),
          (e: unknown) => e instanceof EeveeApiError && e.status === 404,
        );
        await assert.rejects(
          client.sendTicket(id, other.id, {
            target: { kind: "start", title: "Other Ticket" },
            attachments: [{ kind: "workspace", workspace: 5, path: "notes.md" }],
          }),
          (e: unknown) => e instanceof EeveeApiError && e.status === 400,
        );
        assert.equal((await client.getTicket(id, other.id)).ticket.workers.length, 0);
        await client.sendTicket(id, other.id, {
          content: "Another assignment",
          target: { kind: "start", title: "Another assignment" },
          requestId: "message-1",
        });
        await waitFor(() => seen.length === 3, "other Ticket accepts same requestId");
      },
      { dir, userHomeDir: null, responseFactory },
    );
  });
});

test("Worker follow-up waits past the tool round, deduplicates and produces only the final report", async () => {
  const gate = Promise.withResolvers<void>();
  let started = false;
  let postTools: string[] = [];
  const reports: string[] = [];
  const responseFactory: FauxResponseFactory = async (ctx) => {
    const m = lastMessage(ctx);
    const text = m ? messageText(m) : "";
    if (text.startsWith("Ticket tk-")) {
      reports.push(text);
      return fauxAssistantMessage("Ack.");
    }
    if (text.endsWith("Hold me")) {
      started = true;
      await gate.promise;
      return fauxAssistantMessage([fauxToolCall("ticket", { action: "read" })], {
        stopReason: "toolUse",
      });
    }
    if (m?.role === "toolResult") {
      postTools = ctx.messages.filter((x) => x.role === "user").map(messageText);
      return fauxAssistantMessage("First answer.");
    }
    return fauxAssistantMessage(text === "After that" ? "Final answer." : "Unexpected.");
  };
  await withTestEngine(
    async ({ client, dir, engine }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      const tid = await startTicket(client, id, "Guide", "Hold me");
      try {
        await waitFor(() => started, "held Worker");
        const sent = {
          content: "After that",
          target: { kind: "send", conversationId: workerConversation(tid) },
          mode: "followUp",
          requestId: "follow-1",
        } as const;
        await Promise.all([client.sendTicket(id, tid, sent), client.sendTicket(id, tid, sent)]);
        const handle = await engine.openProject(id);
        const watch = await handle.tickets.watch(tid, workerConversation(tid));
        try {
          const queued = parseConversationView(
            JSON.parse(JSON.stringify(watch.value)),
          ).queuedInputs;
          assert.deepEqual(
            queued.map((q) => [q.mode, q.text]),
            [["followUp", "After that"]],
          );
        } finally {
          await watch.stop();
        }
        await assert.rejects(
          client.sendTicket(id, tid, { ...sent, mode: "steer" }),
          (e: unknown) => e instanceof EeveeApiError && e.status === 422,
        );
      } finally {
        gate.resolve();
      }
      await waitFor(() => reports.length > 0, "final handoff");
      const { ticket } = await client.getTicket(id, tid);
      assert.equal(ticket.workers.at(-1)?.n, 1);
      assert.equal((await client.getTicketResult(id, tid, 1)).result.text, "Final answer.");
      assert.ok(postTools.some((s) => s.includes("Hold me")) && !postTools.includes("After that"));
      assert.equal(reports.length, 1);
      assert.match(reports[0] ?? "", /Final answer/);
      assert.doesNotMatch(reports[0] ?? "", /First answer/);
    },
    { responseFactory },
  );
});

test("Worker rejects images before starting a text-only model", async () => {
  await withTestEngine(
    async ({ client, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      const { ticket } = await client.createTicket(id, { title: "Text only" });
      await assert.rejects(
        client.sendTicket(id, ticket.id, {
          target: { kind: "start", title: "Inspect image" },
          attachments: [image],
        }),
        (e: unknown) =>
          e instanceof EeveeApiError &&
          e.status === 400 &&
          e.message.includes("cannot read images"),
      );
      assert.equal((await client.getTicket(id, ticket.id)).ticket.status, "draft");
    },
    { faux: fauxProvider({ models: [{ id: "faux-1", input: ["text"] }] }) },
  );
});
