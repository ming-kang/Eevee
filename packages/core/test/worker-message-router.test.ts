import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { ConversationId, ToolExecutionApi, Tx } from "@earendil-works/pi-durable";
import { parseNoticeData } from "@eevee/protocol";
import { createWorkerExtension } from "../src/extensions/worker.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("message_router returns an immediate receipt, continues independent work, and later guidance arrives as a Router message", async (t) => {
  let receipt = "";
  let guidanceRole = "";
  let guidanceText = "";
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Ship the parser.")) {
        return reply([call("message_router", { message: "API choice pending; running checks." })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "message_router") {
        receipt = text;
        return reply([call("write", { path: "checks.txt", content: "independent checks" })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult" && last.toolName === "write") {
        return reply("Checks passed; Router decision still needed.");
      }
      if (last?.role === "user" && text.endsWith("Use option B.")) {
        guidanceRole = last.role;
        guidanceText = text;
        return reply("Applied option B.");
      }
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const started = await startTicket(project, {
    title: "Parser",
    prompt: "Ship the parser.",
  });
  await waitFor(
    async () =>
      receipt !== "" &&
      (await project.tickets.result(started.id, started.workerId)).text ===
        "Checks passed; Router decision still needed.",
    "non-blocking message and final reply",
  );
  await waitFor(() => isProjectQuiet(project), "Router handled both notices");

  assert.match(receipt, /\bRouter\b/);
  assert.doesNotMatch(receipt, /wait|continue|end your turn/i);
  assert.equal((await project.tickets.get(started.id)).workers[0]?.activity, "idle");
  assert.deepEqual((await project.tickets.result(started.id, started.workerId)).editedPaths, [
    "checks.txt",
  ]);

  const rootItems = (await project.agents.entries({ kind: "router" }, { order: "ascending" }, 100))
    .items;
  const messages = rootItems
    .map((entry) => parseNoticeData(entry.data))
    .filter((data) => data?.type === "ticket_message");
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.body, "API choice pending; running checks.");
  const workerReplies = rootItems
    .map((entry) => parseNoticeData(entry.data))
    .filter((data) => data?.type === "worker_replies")
    .flatMap((data) => data.replies);
  assert.ok(
    workerReplies.some((reply) =>
      reply.body.includes("Checks passed; Router decision still needed."),
    ),
  );

  await routerSendTicket(
    project,
    started.id,
    { kind: "send", workerId: started.workerId },
    "Use option B.",
  );
  await waitFor(
    async () =>
      (await project.tickets.result(started.id, started.workerId)).text === "Applied option B.",
    "follow-up applied",
  );
  assert.equal(guidanceRole, "user");
  assert.match(guidanceText, /^\[Router\]\nUse option B\./);
});

test("message_router deduplicates retries by task in the notice commit and rejects blank or closed sends", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(() => reply("Noted.")),
  });
  t.after(() => f.close());
  const { project } = f;
  const started = await startTicket(project, { title: "Dedup", prompt: "Queued only." });
  const extension = createWorkerExtension({ config: f.config.current });
  const tool = extension.tools?.find((item) => item.name === "message_router");
  assert.ok(tool);

  const fakeApi = {
    conversationId: workerConversationId(started.workerId),
    taskId: 876_543,
    conversation: (id: ConversationId) => project.harness.conversation(id, BACKGROUND_CONTEXT),
    commit: <T>(change: (tx: Tx) => T | Promise<T>) =>
      project.harness.commit(change, BACKGROUND_CONTEXT),
  } as unknown as ToolExecutionApi;
  const context = BACKGROUND_CONTEXT;
  const first = await tool.execute({ message: "  Retry-safe update  " }, fakeApi, context);
  const replay = await tool.execute({ message: "  Retry-safe update  " }, fakeApi, context);
  assert.deepEqual(first, replay);
  assert.deepEqual(first.structuredOutput, { delivered: true });

  const blank = await tool.execute({ message: "   " }, fakeApi, context);
  assert.equal(blank.isError, true);

  await project.tickets.closeWorker(started.id, started.workerId);
  const closedApi = { ...fakeApi, taskId: 876_544 } as unknown as ToolExecutionApi;
  const closed = await tool.execute({ message: "Too late" }, closedApi, context);
  assert.equal(closed.isError, true);

  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const notices = (
    await project.agents.entries({ kind: "router" }, { order: "ascending" }, 100)
  ).items
    .map((entry) => parseNoticeData(entry.data))
    .filter((data) => data?.type === "ticket_message");
  assert.deepEqual(
    notices.map((notice) => notice.body),
    ["Retry-safe update"],
  );
});

test("Worker Code Mode cannot send a message_router notice", async (t) => {
  const code = 'return await tools.message_router({ message: "Nested note" });';
  const f = await openTestProject({
    responses: [
      reply([call("codemode", { code })], { stopReason: "toolUse" }),
      ...fauxResponses(() => reply("Noted.")),
    ],
  });
  t.after(() => f.close());
  const { project } = f;
  const { id, workerId } = await startTicket(project, {
    title: "CM",
    prompt: "Try a nested message.",
  });
  await waitFor(() => isProjectQuiet(project), "Worker reply");
  const worker = await project.agents.entries(
    { kind: "worker", ticketId: id, workerId },
    { order: "ascending" },
    100,
  );
  const result = worker.items
    .flatMap((entry) => entry.model ?? [])
    .find((m) => m.role === "toolResult");
  assert.ok(result);
  assert.equal(result.isError, true, messageText(result));
  assert.match(messageText(result), /message_router/);
  const { items } = await project.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
  assert.equal(
    items.some((entry) => parseNoticeData(entry.data)?.type === "ticket_message"),
    false,
  );
});
