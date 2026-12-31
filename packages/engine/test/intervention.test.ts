import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
import { withdrawRouterQuestion } from "@eevee/core";
import {
  type AgentRef,
  API_PREFIX,
  ApiErrorSchema,
  BackgroundTaskId,
  formatEeveeRef,
  INPUT_ENTRY_KIND,
  inboxStateOf,
  type ProjectId,
  parseWithSchema,
  QuestionId,
  routerInputData,
  selectQueuedInputs,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { EeveeApiError, type TaskStreamEvent, taskLogPath } from "@eevee/protocol/client";
import {
  apiError,
  createRouterWork,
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

async function startTicket(
  engine: TestEngineContext["engine"],
  projectId: ProjectId,
  title: string,
  content: string,
) {
  using work = await createRouterWork(engine, projectId);
  const ticket = await work.create({ content: `# ${title}\n` });
  const { workerId } = await work.send(
    ticket.id,
    { kind: "start", profile: "Balanced", title },
    content,
  );
  return { kind: "worker", ticketId: ticket.id, workerId } as const;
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
      using lease = await engine.acquireProject(project.id);
      const { handle } = lease;
      assert.deepEqual(await client.listPromptTemplates(project.id), {
        templates: [{ name: "hold", description: "Hold the run for $1" }],
      });
      await client.sendRouterMessage(project.id, { text: "/hold testing" });
      await waitFor(() => routedText !== "", "generation to start");
      assert.match(routedText, /Hold the run for testing/);
      const firstDraft = {
        text: "First steer",
        attachments: [await uploadImage(client, project.id)],
      };
      const [currentRoot] = project.workspaces;
      assert.ok(currentRoot);
      const secondDraft = {
        text: "/hold test",
        annotations: [{ excerpt: "图 6", feedback: "复核" }],
        attachments: [
          { kind: "workspace" as const, workspace: currentRoot.key, path: "review.txt" },
        ],
      };
      await writeFile(join(ws, "review.txt"), "Original version");
      await client.sendRouterMessage(project.id, firstDraft);
      await client.sendRouterMessage(project.id, { ...secondDraft, requestId: "queue-2" });
      const watch = await handle.agents.watch({ kind: "router" });
      const [first, second] = selectQueuedInputs(
        inboxStateOf(JSON.parse(JSON.stringify(watch.value))),
      );
      await watch.stop();
      assert.equal(first?.mode, "steer");
      assert.equal(second?.mode, "steer");
      assert.equal(second.text, secondDraft.text);
      assert.equal(second.entryKind, INPUT_ENTRY_KIND);
      assert.deepEqual(await client.withdrawRouterInput(project.id, first.id), {
        restored: [{ id: first.id, ...firstDraft }],
      });
      assert.deepEqual(await client.listRouterReturns(project.id), {
        restored: [{ id: first.id, ...firstDraft }],
      });
      await client.dismissRouterReturn(project.id, first.id);
      assert.deepEqual(await client.withdrawRouterInput(project.id, first.id), { restored: [] });
      assert.equal((await client.getProjectState(project.id)).router.activity, "running");
      const stopping = client.stopRouter(project.id);
      await waitFor(async () => {
        const view = await handle.agents.watch({ kind: "router" });
        try {
          return (
            selectQueuedInputs(inboxStateOf(JSON.parse(JSON.stringify(view.value)))).length === 0
          );
        } finally {
          await view.stop();
        }
      }, "Stop to withdraw queued input");
      release();
      assert.deepEqual(await stopping, { restored: [{ id: second.id, ...secondDraft }] });
    }
  });
});

test("router, ticket, question, and task routes enforce representative 405 Allow headers and strict param/query validation", async () => {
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
        ["GET", `/projects/${projectId}/router/stop`, "POST"],
        ["PUT", `/projects/${projectId}/tickets`, "GET"],
        ["POST", `/projects/${projectId}/tickets/t-1/workers/w-1/tasks/task-1`, "GET"],
        ["GET", `/projects/${projectId}/tickets/t-1/workers/w-1/tasks/task-1/kill`, "POST"],
        ["GET", `/projects/${projectId}/tickets/t-1/workers/w-1/tasks/task-1/handoff`, "POST"],
        ["GET", `/projects/${projectId}/questions/q-1/answer`, "POST"],
      ] as const) {
        const res = await fetch(`${url}${API_PREFIX}${path}`, { method });
        assert.equal(res.status, 405, `${method} ${path}`);
        assert.equal(res.headers.get("allow"), allow);
      }

      const post = (path: string, body?: unknown) =>
        fetch(`${url}${API_PREFIX}/projects/${projectId}${path}`, {
          method: "POST",
          ...(body === undefined
            ? {}
            : {
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
              }),
        });
      assert.equal((await post("/tickets/t-1/edit", {})).status, 404);
      assert.equal((await post("/tickets/t-1/edit", { oldText: "a", newText: "b" })).status, 404);
      assert.equal((await post("/tickets/t-1/close-cascade", {})).status, 404);
      assert.equal(
        (await post("/tickets/t-1/close", { revision: 1, requestId: "missing-close" })).status,
        404,
      );
      assert.equal((await post("/tickets/t-1/workers/w-1/close")).status, 404);
      assert.equal((await post("/tickets/t-1/stop", {})).status, 404);
      assert.equal((await post("/tickets/t-1/aside", {})).status, 404);

      for (const path of [
        `/projects/${projectId}/router/entries?limit=0`,
        `/projects/${projectId}/router/entries?order=sideways`,
        `/projects/${projectId}/router/entries?cursor=not!valid`,
        `/projects/${projectId}/tickets/t-1/workers/w-0/entries`,
        `/projects/${projectId}/tickets/t-1/workers/w-9007199254740992/tasks`,
        `/projects/${projectId}/tickets/t-1/workers/w-1/tasks?status=bogus`,
        `/projects/${projectId}/tickets/t-1/workers/w-1/tasks?limit=101`,
        `/projects/${projectId}/tickets/t-1/workers/w-1/tasks/task-1?mode=middle`,
        `/projects/${projectId}/tickets/t-1/workers/w-1/tasks/task-1?bytes=0`,
        `/projects/${projectId}/tickets/t-1/workers/w-1/tasks/task-1?filter=${encodeURIComponent("/[/")}`,
        `/projects/${projectId}/tickets/t-1/workers/w-1/tasks/task-1?contextLines=1`,
      ]) {
        const res = await fetch(`${url}${API_PREFIX}${path}`);
        assert.equal(res.status, 400, path);
      }
    }
  });
});

test("listAgentEntries paginates ascending/descending, enforces min/max bounds, and rejects bad cursors", async () => {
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
      using lease = await engine.acquireProject(projectId);
      const { handle } = lease;
      for (const text of ["msg 1", "msg 2", "msg 3"]) {
        await client.sendRouterMessage(projectId, { text });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      }
      const collect = async (order: "ascending" | "descending") => {
        const ids: number[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listAgentEntries(
            projectId,
            { kind: "router" },
            {
              order,
              limit: 2,
              ...(cursor === undefined ? {} : { cursor }),
            },
          );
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
      const bounded = await client.listAgentEntries(
        projectId,
        { kind: "router" },
        {
          order: "ascending",
          minEntryId: lo,
          maxEntryId: hi,
          limit: 50,
        },
      );
      assert.deepEqual(
        bounded.entries.map((entry) => entry.id),
        asc.slice(1, -1),
      );

      const firstAscPage = await client.listAgentEntries(
        projectId,
        { kind: "router" },
        {
          order: "ascending",
          limit: 2,
        },
      );
      for (const cursor of [
        Buffer.from(JSON.stringify([1, 2]), "utf8").toString("base64url"),
        Buffer.from("{not-json", "utf8").toString("base64url"),
      ]) {
        await assert.rejects(
          client.listAgentEntries(projectId, { kind: "router" }, { cursor }),
          (error: unknown) =>
            error instanceof EeveeApiError &&
            error.status === 400 &&
            error.error.code === "invalid_request",
        );
      }
      await assert.rejects(
        client.listAgentEntries(
          projectId,
          { kind: "router" },
          {
            order: "descending",
            cursor: firstAscPage.nextCursor,
          },
        ),
        (error: unknown) =>
          error instanceof EeveeApiError &&
          error.status === 400 &&
          error.error.code === "invalid_request",
      );
    }
  });
});

test("answerQuestion handles valid answers, 404, 400 count mismatch, duplicate dedupe, and 409 after withdrawal", async () => {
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
      const projectId = (await client.createProject({ workspaces: [ws], title: "Questions" }))
        .project.id;
      using lease = await engine.acquireProject(projectId);
      const { handle } = lease;

      await assert.rejects(
        client.answerQuestion(projectId, QuestionId.from(99), { answers: ["a"] }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "question_not_found",
      );
      const invalid = await fetch(
        `${sharedCtx.url}${API_PREFIX}/projects/${projectId}/questions/inb-1/answer`,
        { method: "POST", body: JSON.stringify({ answers: ["a"] }) },
      );
      assert.equal(invalid.status, 400);
      assert.equal(parseWithSchema(ApiErrorSchema, await invalid.json()).code, "invalid_request");
      const questionId = QuestionId.from(1);

      await client.sendRouterMessage(projectId, { text: "ask-me" });
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.questions.some((item) => item.id === questionId && item.status === "pending");
      }, "question q-1 to be recorded");
      await waitFor(async () => {
        const { entryId } = await client.locateQuestion(projectId, questionId);
        if (!entryId) return false;
        const { entries } = await client.listAgentEntries(
          projectId,
          { kind: "router" },
          {
            minEntryId: entryId,
            maxEntryId: entryId,
          },
        );
        return (
          entries[0]?.model?.some((m) => m.role === "toolResult" && m.toolName === "ask_user") ??
          false
        );
      }, "question to point to its committed ask_user result");
      await assert.rejects(
        client.locateQuestion(projectId, QuestionId.from(99)),
        (err: unknown) => err instanceof EeveeApiError && err.status === 404,
      );

      await assert.rejects(
        client.answerQuestion(projectId, questionId, { answers: ["only-one"] }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 400 &&
          err.error.code === "invalid_request",
      );
      const answered = await client.answerQuestion(projectId, questionId, {
        answers: ["8080", "Lint, Tests"],
      });
      assert.equal(answered.item.id, "q-1");
      assert.equal(answered.item.status, "answered");
      assert.deepEqual(answered.item.answers, ["8080", "Lint, Tests"]);
      assert.equal(answered.item.items.length, 2);
      const duplicate = await client.answerQuestion(projectId, questionId, {
        answers: ["8080", "Lint, Tests"],
      });
      assert.deepEqual(duplicate.item, answered.item);
      await assert.rejects(
        client.answerQuestion(projectId, questionId, { answers: ["3000", "Lint"] }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 409 &&
          err.error.code === "question_closed",
      );
      await waitFor(async () => {
        const page = await client.listAgentEntries(
          projectId,
          { kind: "router" },
          { order: "descending" },
        );
        return page.entries.some((entry) =>
          JSON.stringify(entry).includes("using port 8080 on localhost"),
        );
      }, "router to resume after question answer");

      const stale = await handle.questions.create({
        items: [{ question: "Check generated output?" }],
      });
      const withdrawn = await withdrawRouterQuestion(handle.harness, stale.id, BACKGROUND_CONTEXT);
      assert.equal(withdrawn.status, "withdrawn");
      assert.equal(withdrawn.answers, undefined);
      await assert.rejects(
        client.answerQuestion(projectId, stale.id, { answers: ["too late"] }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 409 &&
          err.error.code === "question_closed",
      );
    }
  });
});

test("readTask supports head/tail/sinceBytes and killTask cancels an active task without disturbing the Worker reply", async () => {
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
            [fauxToolCall("bash", { command: longTaskCmd, async: true })],
            { stopReason: "toolUse" },
          );
        }
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return fauxAssistantMessage("started background task");
      }
      return fauxAssistantMessage("ack");
    };
    const sharedCtx = await sharedEngine();
    sharedCtx.faux?.setResponses(Array.from({ length: 30 }, () => brain));
    const { client } = sharedCtx;
    {
      const projectId = (await client.createProject({ workspaces: [ws], title: "Tasks" })).project
        .id;
      const owner = await startTicket(sharedCtx.engine, projectId, "Runner", "launch-bg-task");
      await waitFor(async () => {
        const view = await client.listTasks(projectId, owner);
        return view.tasks.some((t) => t.status === "running");
      }, "worker task to start running");
      const taskId = (await client.listTasks(projectId, owner)).tasks[0]?.id;
      assert.ok(taskId);
      await waitFor(async () => {
        const entries = await client.listAgentEntries(
          projectId,
          { kind: "worker", ticketId: owner.ticketId, workerId: owner.workerId },
          {
            order: "ascending",
          },
        );
        return entries.entries.some((e) => JSON.stringify(e).includes("started background task"));
      }, "worker initial turn to settle");

      let slice = await client.readTask(projectId, owner, taskId, {
        mode: "head",
        bytes: 256,
      });
      await waitFor(async () => {
        slice = await client.readTask(projectId, owner, taskId, {
          mode: "head",
          bytes: 256,
        });
        return slice.output.text.includes("tick-1\n") && slice.output.text.includes("tick-2\n");
      }, "initial background output ticks");
      const firstCursor = slice.output.endByte;
      assert.ok(firstCursor > 0);

      let incremental = await client.readTask(projectId, owner, taskId, {
        sinceBytes: firstCursor,
      });
      await waitFor(async () => {
        incremental = await client.readTask(projectId, owner, taskId, {
          sinceBytes: firstCursor,
        });
        return incremental.output.endByte > firstCursor;
      }, "incremental output after firstCursor");
      assert.equal(incremental.output.fromByte, firstCursor);
      assert.equal(incremental.output.text.includes("tick-1\n"), false);
      assert.ok(
        (
          await client.readTask(projectId, owner, taskId, {
            mode: "tail",
            bytes: 256,
          })
        ).output.text.length > 0,
      );

      await assert.rejects(
        client.readTask(
          projectId,
          { kind: "worker", ticketId: TicketId.from(99999999), workerId: WorkerId.from(999999) },
          taskId,
        ),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "ticket_not_found",
      );
      await assert.rejects(
        client.readTask(projectId, owner, BackgroundTaskId.from(999)),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 404 && err.error.code === "task_not_found",
      );

      const beforeWorker = (await client.getTicket(projectId, owner.ticketId)).ticket.workers.find(
        (item) => item.id === owner.workerId,
      );
      const killed = await client.killTask(projectId, owner, taskId);
      assert.equal(killed.task.status, "cancelled");
      assert.equal(killed.task.cancelReason, "user");
      assert.equal("detached" in killed.task, false);
      await assert.rejects(
        client.killTask(projectId, owner, taskId),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 409 &&
          err.error.code === "task_not_running",
      );
      await waitFor(async () => {
        const { ticket } = await client.getTicket(projectId, owner.ticketId);
        const w = ticket.workers.find((item) => item.id === owner.workerId);
        return w?.activity === "idle" && w.reply?.entryId !== beforeWorker?.reply?.entryId;
      }, "worker handled user kill steer and settled idle");
      assert.equal(
        (await client.getTicket(projectId, owner.ticketId)).ticket.workers.find(
          (item) => item.id === owner.workerId,
        )?.closedAt,
        undefined,
      );
      assert.deepEqual((await client.listTasks(projectId, owner, { status: "active" })).tasks, []);
    }
  });
});

test("Worker tasks support paging, filtered reads and live output with exact task IDs over HTTP", async () => {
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
            fauxToolCall("bash", { command: firstCmd, async: true }),
            ...Array.from({ length: 9 }, () =>
              fauxToolCall("bash", { command: quickCmd, async: true }),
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
      const owner = await startTicket(sharedCtx.engine, projectId, "Streamer", "launch-many");

      await waitFor(async () => {
        const view = await client.listTasks(projectId, owner, {
          status: "finished",
          limit: 20,
        });
        return view.tasks.length === 10;
      }, "all ten quick tasks to finish");

      assert.equal(
        (await client.listTasks(projectId, owner, { status: "active" })).tasks.length,
        0,
      );
      const { tasks } = await client.listTasks(projectId, owner, { status: "finished", limit: 20 });
      const limited = await client.listTasks(projectId, owner, {
        status: "finished",
        limit: 3,
      });
      assert.deepEqual(
        limited.tasks.map((t) => t.id),
        tasks.slice(-3).map((task) => task.id),
      );

      const taskId = tasks[0]?.id;
      assert.ok(taskId);
      const filtered = await client.readTask(projectId, owner, taskId, {
        filter: "BOOM-MARKER",
        contextLines: 1,
      });
      assert.equal(filtered.output.matchedLines, 1);
      assert.ok(filtered.output.text.includes("2- line-2"));
      assert.ok(filtered.output.text.includes("3: ERR: boom-marker"));
      assert.ok(filtered.output.text.includes("4- line-4"));
      const prefix = BackgroundTaskId.from(Math.trunc(BackgroundTaskId.number(taskId) / 10));
      assert.ok(tasks.some((task) => task.id.startsWith(prefix) && task.id !== prefix));
      assert.ok(!tasks.some((task) => task.id === prefix));
      await assert.rejects(
        client.readTask(projectId, owner, prefix),
        apiError(404, "task_not_found"),
      );
      await assert.rejects(
        client.killTask(projectId, owner, prefix),
        apiError(404, "task_not_found"),
      );
      await assert.rejects(
        client.streamTask(projectId, owner, prefix).next(),
        apiError(404, "task_not_found"),
      );
      const base = `${sharedCtx.url}${API_PREFIX}/projects/${projectId}/tickets/${owner.ticketId}/workers/${owner.workerId}/tasks/1`;
      for (const [suffix, method] of [
        ["", "GET"],
        ["/kill", "POST"],
        ["/handoff", "POST"],
      ] as const) {
        assert.equal((await fetch(`${base}${suffix}`, { method })).status, 400);
      }

      const terminalEvents: TaskStreamEvent[] = [];
      for await (const evt of client.streamTask(projectId, owner, taskId)) {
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

test("HTTP returns 410 log_unavailable when a finished worker task disk log is deleted, and streamTask closes on server shutdown", async () => {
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
              async: true,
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
              async: true,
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

    let projectId: ProjectId;
    let quick: AgentRef;
    let quickId: BackgroundTaskId;
    let logPath = "";
    await withTestEngine(
      async ({ client, engine, url }) => {
        projectId = (await client.createProject({ workspaces: [ws], title: "LogGone" })).project.id;
        quick = await startTicket(engine, projectId, "TaskLog", "run-quick");
        await waitFor(async () => {
          const res = await client.listTasks(projectId, quick, { status: "finished" });
          return res.tasks.length === 1;
        }, "task to finish");
        const [finished] = (await client.listTasks(projectId, quick)).tasks;
        assert.ok(finished?.logPath);
        quickId = finished.id;
        logPath = finished.logPath;
        assert.match(
          (await client.readTask(projectId, quick, quickId)).output.text,
          /finished-log-line/,
        );
        assert.ok(logPath.length > 0);
        const log = await fetch(`${url}${API_PREFIX}${taskLogPath(projectId, quick, quickId)}`);
        assert.equal(
          log.headers.get("content-disposition"),
          `attachment; filename="${quickId}.log"`,
        );
        const whole = await log.text();
        assert.match(whole, /finished-log-line/);
        const part = await fetch(`${url}${API_PREFIX}${taskLogPath(projectId, quick, quickId)}`, {
          headers: { Range: "bytes=0-3" },
        });
        assert.equal(part.status, 206);
        assert.equal(await part.text(), whole.slice(0, 4));
      },
      { dir, dataDir: home, responseFactory: brain },
    );
    await rm(logPath, { force: true });
    await withTestEngine(
      async ({ client, foreground, engine }) => {
        const isLogUnavailable = (err: unknown): boolean =>
          err instanceof EeveeApiError &&
          err.status === 410 &&
          err.error.code === "log_unavailable";
        await assert.rejects(client.readTask(projectId, quick, quickId), isLogUnavailable);
        await assert.rejects(async () => {
          for await (const _evt of client.streamTask(projectId, quick, quickId)) {
          }
        }, isLogUnavailable);

        const steady = await startTicket(engine, projectId, "Keeper", "run-steady");
        await waitFor(async () => {
          const view = await client.listTasks(projectId, steady);
          return view.tasks.some((t) => t.status === "running");
        }, "steady task running before server close");
        const steadyId = (await client.listTasks(projectId, steady)).tasks[0]?.id;
        assert.ok(steadyId);
        assert.notEqual(steadyId, quickId);
        const events: TaskStreamEvent[] = [];
        const streamDone = (async () => {
          for await (const evt of client.streamTask(projectId, steady, steadyId)) {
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

const picture =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function uploadImage(client: TestEngineContext["client"], id: ProjectId) {
  const file = new Blob([Buffer.from(picture, "base64")]);
  return client.uploadAsset(
    id,
    { requestId: "view", name: "view.png", mimeType: "image/png", size: file.size },
    file,
  );
}

test("two Workers open one Router image directly and in Code Mode; reset revokes preview and copy", async () => {
  let path = "";
  const results: Message[] = [];
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      const image = await uploadImage(client, id);
      path = `eevee:${image.assetId}`;
      using lease = await engine.acquireProject(id);
      await client.sendRouterMessage(id, { attachments: [image] });
      await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      await startTicket(engine, id, "Inspect", "Open the original");
      await waitFor(() => results.length === 2, "Worker image reads");
      await startTicket(engine, id, "Second inspector", "Open the original");
      await waitFor(() => results.length === 4, "Second Worker image read and copy");
      for (const result of results.slice(0, 3)) {
        assert.ok(result.role === "toolResult");
        assert.equal(result.isError, false, messageText(result));
        assert.ok(result.content.some((part) => part.type === "image" && part.data === picture));
        assert.doesNotMatch(messageText(result), /[\\/]assets[\\/]|Working copy:/);
      }
      const copied = results[3];
      assert.ok(copied?.role === "toolResult");
      const copy = messageText(copied).match(/Working copy: (.+)/)?.[1];
      assert.ok(copy, messageText(copied));
      assert.equal(await readFile(copy, "base64"), picture);
      await lease.handle.root.reset(undefined, BACKGROUND_CONTEXT);
      await startTicket(engine, id, "Retry", "Open the original");
      await waitFor(() => results.length === 5, "Worker read after reset");
      await startTicket(engine, id, "Retry copy", "Open a copy");
      await waitFor(() => results.length === 6, "Worker copy after reset");
      for (const stale of results.slice(4)) {
        assert.ok(stale?.role === "toolResult" && stale.isError);
        assert.match(messageText(stale), /Input asset unavailable/);
      }
    },
    {
      responseFactory: (ctx) => {
        const last = lastMessage(ctx);
        if (last?.role === "user" && messageText(last).includes("Open a copy"))
          return fauxAssistantMessage([fauxToolCall("open", { ref: path, as: "path" })], {
            stopReason: "toolUse",
          });
        if (last?.role === "user" && messageText(last).includes("Open the original"))
          return fauxAssistantMessage([fauxToolCall("open", { ref: path })], {
            stopReason: "toolUse",
          });
        if (last?.role === "toolResult") {
          results.push(last);
          if (results.length === 3)
            return fauxAssistantMessage([fauxToolCall("open", { ref: path, as: "path" })], {
              stopReason: "toolUse",
            });
          if (results.length === 1)
            return fauxAssistantMessage(
              [
                fauxToolCall("codemode", {
                  code: `
                    const ref = "${path}";
                    const reason = await tools.open({ ref, offset: 1 }).then(() => "", e => String(e));
                    if (!reason.includes("Images have no lines")) throw Error("ignored image offset");
                    image(await tools.open({ ref }));`,
                }),
              ],
              { stopReason: "toolUse" },
            );
        }
        return fauxAssistantMessage("Done.");
      },
    },
  );
});

test("A text-only model receives a file reference, replaying with vision does not submit it twice", async () => {
  const faux = fauxProvider({ models: [{ id: "plain", input: ["text"] }, { id: "vision" }] });
  const plain = { provider: faux.provider.id, modelId: "plain" };
  const vision = { provider: faux.provider.id, modelId: "vision" };
  await withTestEngine(
    async ({ client, engine, dir }) => {
      const { project } = await client.createProject({ workspaces: [dir] });
      const image = await uploadImage(client, project.id);
      const request = { attachments: [image], requestId: "photo" };
      const sent = await client.sendRouterMessage(project.id, request);
      assert.equal(sent.deduplicated, undefined);
      using lease = await engine.acquireProject(project.id);
      await lease.handle.root.waitForIdle(BACKGROUND_CONTEXT);
      const { entries } = await client.listAgentEntries(project.id, { kind: "router" });
      const submitted = entries.find((entry) => entry.kind === INPUT_ENTRY_KIND);
      assert.deepEqual(routerInputData(submitted)?.attachments, [image]);
      assert.ok(JSON.stringify(submitted?.model).includes(`eevee:${image.assetId}`));
      assert.doesNotMatch(JSON.stringify(submitted?.model), /blobUrl/);
      await client.patchSettings({ models: { router: vision } });
      assert.deepEqual(await client.sendRouterMessage(project.id, request), {
        ...sent,
        deduplicated: true,
      });
      assert.equal(faux.state.callCount, 1);
    },
    {
      faux,
      defaultModelSlots: { router: plain },
      responseFactory: () => fauxAssistantMessage("OK"),
    },
  );
});

test("Router messages share attachments, workspace mentions, templates and skills before dispatching a Worker", async () => {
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
    await writeFile(join(ws, "draft.txt"), "Unrequested content");
    const routerSeen: Message[] = [];
    const workerSeen: Message[] = [];
    let ticketId: TicketId;
    let replyLink = "";
    const responseFactory: FauxResponseFactory = async (ctx) => {
      const m = lastMessage(ctx);
      if (m?.role === "toolResult" && m.toolName === "ticket") {
        return fauxAssistantMessage("Report curated.");
      }
      if (m?.role === "user") {
        if (messageText(m) === "Curate report") {
          assert.ok(replyLink);
          return fauxAssistantMessage(
            [
              fauxToolCall("ticket", {
                action: "edit",
                ticketId,
                revision: 1,
                edits: [
                  {
                    oldText: "## Findings",
                    newText: `## Findings\n\n- [Layout findings](${replyLink}): Inspected.`,
                  },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        const content = m.content;
        if (Array.isArray(content) && content.some((part) => part.type === "image")) {
          routerSeen.push(m);
          return fauxAssistantMessage(
            [
              fauxToolCall("worker", {
                action: "start",
                profile: "Balanced",
                ticketId,
                title: "Inspect layout",
                prompt: "Inspect layout",
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (messageText(m).includes("Check small screens.")) workerSeen.push(m);
      }
      return fauxAssistantMessage("Inspected.");
    };
    await withTestEngine(
      async ({ client, engine, url }) => {
        const {
          project: { id, workspaces },
        } = await client.createProject({ workspaces: [ws] });
        const [root] = workspaces;
        assert.ok(root);
        using work = await createRouterWork(engine, id);
        const ticket = await work.create({
          content: "# Layout\n\nCheck small screens.\n\n## Findings\n",
        });
        ticketId = ticket.id;
        await client.sendRouterMessage(id, {
          text: "/inspect layout",
          annotations: [{ excerpt: "literal /skill:inspect and @draft.txt" }],
          attachments: [
            await uploadImage(client, id),
            { kind: "workspace", workspace: root.key, path: "notes.md" },
          ],
          requestId: "message-1",
        });
        await waitFor(
          async () => (await client.getTicket(id, ticketId)).ticket.workers[0]?.reply !== undefined,
          "dispatched Worker reply",
        );
        assert.equal(routerSeen.length, 1);
        const routed = routerSeen[0];
        assert.ok(routed?.role === "user" && Array.isArray(routed.content));
        const routedText = messageText(routed);
        assert.ok(
          routedText.startsWith(
            '<annotations>\n{"excerpt":"literal /skill:inspect and @draft.txt"}\n</annotations>',
          ),
        );
        assert.match(routedText, /Use the project conventions/);
        assert.match(routedText, /Inspect layout/);
        assert.match(routedText, /Workspace note/);
        assert.doesNotMatch(routedText, /Unrequested content/);
        assert.equal(routedText.match(/Workspace note\./g)?.length, 1);
        assert.ok(routed.content.some((part) => part.type === "image" && part.data === picture));
        assert.equal(workerSeen.length, 1);
        const openingSeen = workerSeen[0];
        assert.ok(openingSeen?.role === "user");
        assert.match(messageText(openingSeen), /Check small screens/);
        assert.match(messageText(openingSeen), /Inspect layout/);
        if (Array.isArray(openingSeen.content))
          assert.ok(!openingSeen.content.some((part) => part.type === "image"));
        const page = await client.listAgentEntries(id, { kind: "router" });
        const opening = page.entries.find((entry) => entry.kind === INPUT_ENTRY_KIND);
        assert.equal(routerInputData(opening)?.text, "/inspect layout");
        assert.match(JSON.stringify(opening), /blobUrl/);
        assert.ok(!JSON.stringify(opening).includes(picture));
        const firstWorker = async () => (await client.getTicket(id, ticketId)).ticket.workers[0];
        const pending = await firstWorker();
        assert.ok(pending);
        const workerId = pending.id;
        assert.equal(pending.closedAt, undefined);
        assert.equal(pending.activity, "idle");
        assert.equal(pending.reply?.summary, "Inspected.");
        assert.ok(pending.reply?.entryId);
        replyLink = formatEeveeRef({
          kind: "message",
          workerId,
          entryId: pending.reply.entryId,
        });
        await client.sendRouterMessage(id, { text: "Curate report" });
        await waitFor(
          async () => (await client.getTicket(id, ticketId)).ticket.content.includes(replyLink),
          "Router curated Reports Markdown with Worker reply link",
        );
        assert.equal((await firstWorker())?.closedAt, undefined);
        assert.equal(workerSeen.length, 1);
        const compact = await fetch(
          `${url}${API_PREFIX}/projects/${id}/tickets/${ticketId}/workers/${workerId}/compact`,
          { method: "POST" },
        );
        assert.equal(compact.status, 404);
        assert.equal((await client.getWorkerResult(id, ticketId, workerId)).text, "Inspected.");
        const other = await work.create({ content: `# Second\n` });
        await assert.rejects(
          client.sendRouterMessage(id, {
            text: "look",
            attachments: [{ kind: "workspace", workspace: "ws-999", path: "notes.md" }],
          }),
          apiError(404, "workspace_not_found"),
        );
        assert.equal((await client.getTicket(id, other.id)).ticket.workers.length, 0);
      },
      { dir, userHomeDir: null, responseFactory },
    );
  });
});

test("Router steer to a held Worker is queued once and yields a single final report", async () => {
  const gate = Promise.withResolvers<void>();
  let started = false;
  let ticketUri = "";
  const reports: string[] = [];
  const responseFactory: FauxResponseFactory = async (ctx) => {
    const m = lastMessage(ctx);
    const text = m ? messageText(m) : "";
    if (text.startsWith("[Worker ")) {
      reports.push(text);
      return fauxAssistantMessage("Ack.");
    }
    if (text.endsWith("Hold me")) {
      started = true;
      await gate.promise;
      return fauxAssistantMessage([fauxToolCall("open", { ref: ticketUri })], {
        stopReason: "toolUse",
      });
    }
    if (m?.role === "toolResult") {
      return fauxAssistantMessage("First answer.");
    }
    return fauxAssistantMessage(text.endsWith("After that") ? "Final answer." : "Unexpected.");
  };
  await withTestEngine(
    async ({ client, dir, engine }) => {
      const {
        project: { id },
      } = await client.createProject({ workspaces: [dir] });
      const { ticketId: tid, workerId } = await startTicket(engine, id, "Guide", "Hold me");
      ticketUri = `eevee:${tid}`;
      using work = await createRouterWork(engine, id);
      try {
        await waitFor(() => started, "held Worker");
        await work.send(tid, { kind: "send", workerId }, "After that");
        using lease = await engine.acquireProject(id);
        const { handle } = lease;
        const watch = await handle.agents.watch({ kind: "worker", ticketId: tid, workerId });
        try {
          const piQueued = selectQueuedInputs(
            inboxStateOf(JSON.parse(JSON.stringify(watch.value))),
          ).filter((item) => item.mode === "steer");
          assert.equal(piQueued.length, 1);
          assert.match(piQueued.map((item) => item.text).join("\n"), /After that/);
        } finally {
          await watch.stop();
        }
      } finally {
        gate.resolve();
      }
      await waitFor(() => reports.length > 0, "final handoff");
      const { ticket } = await client.getTicket(id, tid);
      assert.equal(ticket.workers.length, 1);
      const { text } = await client.getWorkerResult(id, tid, workerId);
      assert.ok(text === "First answer." || text === "Final answer.", text);
      assert.equal(reports.length, 1);
      assert.ok(reports[0]?.includes(text));
    },
    { responseFactory },
  );
});
