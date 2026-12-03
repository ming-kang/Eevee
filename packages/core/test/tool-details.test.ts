import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type Conversation,
  type ConversationId,
  type EntryRecord,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { TaskManager } from "@eevee/agent";
import { parseAskUserToolDetails, parseTicketToolDetails, type TicketId } from "@eevee/protocol";
import {
  DailyUsageDoc,
  openProject,
  type ProjectHandle,
  persistDailyUsageDeltas,
  readDailyUsage,
  scanDailyUsageDeltas,
} from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

function lastMessage(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
  return "";
}

async function allEntries(conversation: Conversation): Promise<EntryRecord[]> {
  const page = await conversation.entries(
    { order: "ascending" },
    500,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return [...page.items];
}

function findToolResults(entries: readonly EntryRecord[], toolName: string): ToolResultMessage[] {
  const results: ToolResultMessage[] = [];
  for (const entry of entries) {
    if (!ToolResultEntry.is(entry)) continue;
    const message = entry.model?.[0];
    if (message?.role === "toolResult" && message.toolName === toolName) {
      results.push(message);
    }
  }
  return results;
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function toolUse(calls: ReturnType<typeof fauxToolCall>[]) {
  return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

test("Router ticket actions, Worker ticket actions, and ask_user emit protocol-valid typed details", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-tool-details-"));
  await writeFile(
    join(dir, "emit.mjs"),
    "console.log('boot line'); console.log('MATCH target line'); console.log('footer line');",
  );
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);

  const taskManager = new TaskManager({
    logPath: (convId, taskId) => join(dir, `task-${convId}-${taskId}.log`),
  });

  let project: ProjectHandle | undefined;
  let ticketAId: TicketId | undefined;
  let ticketBId: TicketId | undefined;
  let ticketCId: TicketId | undefined;
  let ticketDId: TicketId | undefined;
  let taskIdForLogs: string | undefined;
  let releasePausedWorker: (() => void) | undefined;
  let pausedWorkerBusy = false;
  let retryWorkerAttempts = 0;

  try {
    const handle = await openProject(new MemoryStorage(), {
      projectId: "test-project",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
        limits: { backgroundAfterMs: 0 },
      }),
      models: () => models,
      settings: { retry: { enabled: false } },
      taskManager,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });
    project = handle;

    const brain: FauxResponseFactory = async (context, options) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);

        if (text === "step:list-empty") {
          return toolUse([fauxToolCall("ticket", { action: "list" })]);
        }
        if (text === "step:create-and-delete") {
          return toolUse([
            fauxToolCall("ticket", {
              action: "create",
              title: "Draft A",
              body: "worker-step-a",
              todos: [{ content: "Initial step" }],
            }),
            fauxToolCall("ticket", {
              action: "create",
              title: "Draft B",
              body: "throwaway",
            }),
          ]);
        }
        if (text === "step:read-edit-list-delete") {
          assert.ok(ticketAId && ticketBId);
          return toolUse([
            fauxToolCall("ticket", { action: "read", ticketId: ticketAId }),
            fauxToolCall("ticket", {
              action: "edit",
              ticketId: ticketAId,
              expectedRevision: 1,
              title: "Draft A Revised",
              body: "worker-step-a-v2",
            }),
            fauxToolCall("ticket", { action: "list" }),
            fauxToolCall("ticket", { action: "delete", ticketId: ticketBId }),
          ]);
        }
        if (text === "step:start-a") {
          assert.ok(ticketAId);
          return toolUse([fauxToolCall("ticket", { action: "start", ticketId: ticketAId })]);
        }
        if (text === "step:send-a") {
          assert.ok(ticketAId);
          return toolUse([
            fauxToolCall("ticket", {
              action: "send",
              ticketId: ticketAId,
              message: "follow-up for A",
            }),
          ]);
        }
        if (text === "step:logs-and-accept-a") {
          assert.ok(ticketAId && taskIdForLogs);
          return toolUse([
            fauxToolCall("ticket", { action: "logs", ticketId: ticketAId }),
            fauxToolCall("ticket", {
              action: "logs",
              ticketId: ticketAId,
              taskId: taskIdForLogs,
              filter: "MATCH",
            }),
            fauxToolCall("ticket", {
              action: "accept",
              ticketId: ticketAId,
              note: "verified",
            }),
          ]);
        }
        if (text === "step:pause-c") {
          assert.ok(ticketCId);
          return toolUse([fauxToolCall("ticket", { action: "pause", ticketId: ticketCId })]);
        }
        if (text === "step:cancel-c") {
          assert.ok(ticketCId);
          return toolUse([
            fauxToolCall("ticket", {
              action: "cancel",
              ticketId: ticketCId,
              note: "not needed",
            }),
          ]);
        }
        if (text === "step:retry-d") {
          assert.ok(ticketDId);
          return toolUse([fauxToolCall("ticket", { action: "retry", ticketId: ticketDId })]);
        }
        if (text === "step:ask-user") {
          assert.ok(ticketDId);
          return toolUse([
            fauxToolCall("ask_user", {
              kind: "question",
              ticketId: ticketDId,
              questions: [{ question: "Proceed?", options: ["Yes", "No"], recommended: "Yes" }],
            }),
            fauxToolCall("ask_user", {
              kind: "review",
              summary: "Ready for review",
            }),
            fauxToolCall("ask_user", {
              kind: "failure",
              message: "Build broke",
              detail: "exit 1",
            }),
          ]);
        }

        if (text.includes("worker-step-a-v2")) {
          return toolUse([
            fauxToolCall("ticket", { action: "read" }),
            fauxToolCall("ticket", {
              action: "todos",
              ops: [{ op: "add", content: "Worker added TODO", status: "completed" }],
            }),
            fauxToolCall("bash", { command: "node emit.mjs", background: true }),
          ]);
        }
        if (text === "follow-up for A") {
          return fauxAssistantMessage("worker-a-followup-done");
        }
        if (text.includes("worker-hold-for-pause")) {
          pausedWorkerBusy = true;
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) {
              resolve();
              return;
            }
            const onAbort = () => resolve();
            options?.signal?.addEventListener("abort", onAbort, { once: true });
            releasePausedWorker = () => {
              options?.signal?.removeEventListener("abort", onAbort);
              resolve();
            };
          });
          return fauxAssistantMessage("worker-c-released");
        }
        if (text.includes("worker-fail-once")) {
          retryWorkerAttempts += 1;
          if (retryWorkerAttempts === 1) {
            return fauxAssistantMessage("boom", { stopReason: "error", errorMessage: "boom" });
          }
          return fauxAssistantMessage("worker-d-recovered");
        }
      }

      if (last?.role === "toolResult") {
        if (last.toolName === "bash") {
          return fauxAssistantMessage("worker-a-initial-done");
        }
        return fauxAssistantMessage("step-complete");
      }

      return fauxAssistantMessage("idle");
    };

    faux.setResponses(Array.from({ length: 60 }, () => brain));

    const runRouterStep = async (prompt: string) => {
      const before = await allEntries(handle.root);
      const lastId = before.at(-1)?.id ?? 0;
      await handle.router.send(prompt);
      await waitFor(async () => {
        const state = await handle.state();
        if (state.router.activity !== "idle") return false;
        const current = await allEntries(handle.root);
        return current.some(
          (entry) =>
            entry.id > lastId &&
            entry.model?.[0]?.role === "assistant" &&
            messageText(entry.model[0]) === "step-complete",
        );
      }, `router idle after ${prompt}`);
    };

    await runRouterStep("step:list-empty");

    await runRouterStep("step:create-and-delete");
    const afterCreate = await handle.tickets.list();
    const idA = afterCreate.find((v) => v.ticket.title === "Draft A")?.ticket.id;
    const idB = afterCreate.find((v) => v.ticket.title === "Draft B")?.ticket.id;
    assert.ok(idA && idB);
    ticketAId = idA;
    ticketBId = idB;

    await runRouterStep("step:read-edit-list-delete");
    await runRouterStep("step:start-a");

    await waitFor(async () => {
      const view = await handle.tickets.get(idA);
      return view.activity === "idle" && view.tasks.length > 0 && view.activeTaskCount === 0;
    }, "worker A initial turn and background task finished");
    const viewAfterA = await handle.tickets.get(idA);
    taskIdForLogs = viewAfterA.tasks[0]?.id;
    assert.ok(taskIdForLogs);

    await runRouterStep("step:send-a");
    await waitFor(async () => {
      const view = await handle.tickets.get(idA);
      return view.activity === "idle" && (view.ticket.execution?.epoch ?? 0) >= 2;
    }, "worker A follow-up finished");

    await runRouterStep("step:logs-and-accept-a");

    const draftC = await handle.tickets.create({
      title: "Pause Target",
      body: "worker-hold-for-pause",
    });
    const idC = draftC.ticket.id;
    ticketCId = idC;
    await handle.tickets.start(idC);
    await waitFor(() => pausedWorkerBusy, "worker C busy");
    await runRouterStep("step:pause-c");
    await runRouterStep("step:cancel-c");
    releasePausedWorker?.();

    const draftD = await handle.tickets.create({
      title: "Retry Target",
      body: "worker-fail-once",
    });
    const idD = draftD.ticket.id;
    ticketDId = idD;
    await handle.tickets.start(idD);
    await waitFor(
      async () => (await handle.tickets.get(idD)).activity === "failed",
      "worker D failed",
    );
    await runRouterStep("step:retry-d");
    await waitFor(
      async () => (await handle.tickets.get(idD)).activity === "idle" && retryWorkerAttempts === 2,
      "worker D recovered",
    );

    await runRouterStep("step:ask-user");

    const routerEntries = await allEntries(handle.root);
    const routerTicketResults = findToolResults(routerEntries, "ticket");
    assert.ok(routerTicketResults.length >= 14);

    const parsedRouterTicket = routerTicketResults.map((msg) => {
      assert.equal(msg.isError, false, `unexpected error in ticket tool: ${messageText(msg)}`);
      const parsed = parseTicketToolDetails(msg.details);
      assert.ok(parsed !== undefined, `invalid TicketToolDetails: ${JSON.stringify(msg.details)}`);
      return parsed;
    });

    const seenActions = new Set(parsedRouterTicket.map((d) => d.action));
    for (const expected of [
      "create",
      "edit",
      "read",
      "list",
      "start",
      "send",
      "pause",
      "retry",
      "accept",
      "cancel",
      "delete",
      "logs",
    ] as const) {
      assert.ok(
        seenActions.has(expected),
        `missing Router ticket details for action '${expected}'`,
      );
    }

    for (const d of parsedRouterTicket) {
      if (
        d.action === "create" ||
        d.action === "edit" ||
        d.action === "read" ||
        d.action === "start" ||
        d.action === "send" ||
        d.action === "pause" ||
        d.action === "retry" ||
        d.action === "accept" ||
        d.action === "cancel"
      ) {
        assert.ok(d.view !== undefined, `${d.action} details should include view`);
        assert.ok(d.ticket !== undefined, `${d.action} details should include ticket`);
        assert.equal(d.ticket.id, d.view.ticket.id);
      } else if (d.action === "list") {
        assert.ok(Array.isArray(d.tickets));
      } else if (d.action === "delete") {
        assert.equal(d.deletedTicketId, ticketBId);
      }
    }

    const transcriptLog = parsedRouterTicket.find(
      (d) => d.action === "logs" && d.scope === "transcript",
    );
    assert.ok(transcriptLog !== undefined);
    assert.equal(transcriptLog.ticketId, ticketAId);
    assert.ok(Array.isArray(transcriptLog.entries) && transcriptLog.entries.length > 0);
    assert.ok(Array.isArray(transcriptLog.tasks) && transcriptLog.tasks.length === 1);

    const taskOutputLog = parsedRouterTicket.find(
      (d) => d.action === "logs" && d.scope === "task_output",
    );
    assert.ok(taskOutputLog !== undefined);
    assert.equal(taskOutputLog.ticketId, ticketAId);
    assert.equal(taskOutputLog.taskId, taskIdForLogs);
    assert.equal(taskOutputLog.matchedLines, 1);
    assert.equal(taskOutputLog.totalMatchedLines, 1);
    assert.ok(taskOutputLog.output?.includes("MATCH target line"));

    const askUserResults = findToolResults(routerEntries, "ask_user");
    assert.equal(askUserResults.length, 3);
    const askUserKinds = new Set<string>();
    for (const msg of askUserResults) {
      assert.equal(msg.isError, false);
      const parsed = parseAskUserToolDetails(msg.details);
      assert.ok(parsed !== undefined, `invalid AskUserToolDetails: ${JSON.stringify(msg.details)}`);
      assert.equal(parsed.kind, "ask_user");
      askUserKinds.add(parsed.item.kind);
    }
    assert.deepEqual(askUserKinds, new Set(["question", "review", "failure"]));

    const ticketAConvId = viewAfterA.ticket.execution?.conversationId as ConversationId | undefined;
    assert.ok(ticketAConvId !== undefined);
    const workerConv = await project.harness.conversation(ticketAConvId, BACKGROUND_CONTEXT);
    assert.ok(workerConv !== undefined);
    const workerTicketResults = findToolResults(await allEntries(workerConv), "ticket");
    assert.equal(workerTicketResults.length, 2);
    const parsedWorkerTicket = workerTicketResults.map((msg) => {
      assert.equal(msg.isError, false);
      const parsed = parseTicketToolDetails(msg.details);
      assert.ok(
        parsed !== undefined,
        `invalid worker TicketToolDetails: ${JSON.stringify(msg.details)}`,
      );
      return parsed;
    });
    const workerRead = parsedWorkerTicket.find((d) => d.action === "read");
    const workerTodos = parsedWorkerTicket.find((d) => d.action === "todos");
    assert.ok(workerRead?.ticket !== undefined);
    assert.equal(workerRead.ticket.id, ticketAId);
    assert.ok(workerTodos?.ticket !== undefined);
    assert.equal(workerTodos.ticket.id, ticketAId);
    assert.ok(workerTodos.ticket.todos.some((todo) => todo.content === "Worker added TODO"));
  } finally {
    releasePausedWorker?.();
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("readDailyUsage and scanDailyUsageDeltas are pure reads while persistDailyUsageDeltas advances cursors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-usage-pure-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([() => fauxAssistantMessage("idle")]);

  let project: ProjectHandle | undefined;
  try {
    const handle = await openProject(new MemoryStorage(), {
      projectId: "test-project",
      config: createProjectConfigCell({
        workspaces: [dir],
        modelSlots: {
          router: { provider: faux.provider.id, modelId: MODEL_ID },
          worker: { provider: faux.provider.id, modelId: MODEL_ID },
        },
        limits: { maxActiveWorkers: 0 },
      }),
      models: () => models,
      codemode: false,
      contextDirs: { globalDir: join(dir, "no-global") },
    });
    project = handle;

    const day = Date.UTC(2026, 4, 1, 10, 0, 0);
    await handle.harness.commit(async (tx) => {
      await tx.appendEntry(AssistantEntry, handle.root.id, {
        model: [
          {
            ...fauxAssistantMessage("turn-1", { timestamp: day }),
            usage: {
              input: 50,
              output: 25,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 75,
              cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
            },
          },
        ],
      });
    }, BACKGROUND_CONTEXT);

    const pureBuckets = await readDailyUsage(project.harness, project.root.id, BACKGROUND_CONTEXT);
    assert.equal(pureBuckets.length, 1);
    assert.equal(pureBuckets[0]?.date, "2026-05-01");
    assert.equal(pureBuckets[0]?.totalTokens, 75);

    const docBeforePersist = await project.harness.snapshot(DailyUsageDoc, BACKGROUND_CONTEXT);
    assert.deepEqual(docBeforePersist?.cursors ?? {}, {});

    const scan = await scanDailyUsageDeltas(project.harness, project.root.id, BACKGROUND_CONTEXT);
    assert.equal(scan.deltas.length, 1);

    const persisted = await persistDailyUsageDeltas(
      project.harness,
      scan.deltas,
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(persisted, pureBuckets);

    const docAfterPersist = await project.harness.snapshot(DailyUsageDoc, BACKGROUND_CONTEXT);
    assert.ok((docAfterPersist?.cursors[String(project.root.id)] ?? 0) > 0);
  } finally {
    await project?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
