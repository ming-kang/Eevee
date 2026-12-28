import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall, type Message, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { WorkerRunDoc } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseWorker,
  routerOpenTicket,
  routerSendTicket,
  startTicket,
  userCloseTicket,
  userOpenTicket,
  waitFor,
  waitForTicketWorkerCleanup,
  workerOf,
} from "./project-fixture.ts";

function lastTaskUserText(messages: readonly Message[]): string {
  const users = messages.filter(
    (m) => m.role === "user" && !messageText(m).startsWith("The previous reply was empty"),
  );
  const last = users.at(-1);
  return last ? messageText(last) : "";
}

test("Worker replies, failures and individual closes never close their Ticket; close is idempotent and reopen keeps Workers closed", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (lastTaskUserText(ctx.messages).endsWith("Fail.")) return reply("");
      if (last?.role === "toolResult" || text.startsWith("[Worker "))
        return reply("Noted by Router.");
      return reply(`Reply to: ${text.split("\n").at(-1)}`);
    }, 60),
  });
  t.after(() => f.close());
  const p = f.project;

  const { id, workerId } = await startTicket(p, { title: "Lifecycle", prompt: "Go." });
  await waitFor(() => isProjectQuiet(p), "first Worker reply");
  let ticket = await p.tickets.get(id);
  assert.equal(ticket.closedAt, undefined);
  assert.equal((await workerOf(p, id, workerId)).closedAt, undefined);
  assert.equal((await workerOf(p, id, workerId)).activity, "idle");

  const failed = await routerSendTicket(
    p,
    id,
    { kind: "start", profile: "Balanced", title: "Fails" },
    "Fail.",
  );
  await waitFor(() => isProjectQuiet(p), "second Worker fails");
  ticket = await p.tickets.get(id);
  assert.equal(ticket.closedAt, undefined);
  const failedWorker = await workerOf(p, id, failed.workerId);
  assert.equal(failedWorker.closedAt, undefined);
  assert.equal(failedWorker.failure?.reason, "empty_reply");
  const rootAfterFailure = (
    await p.root.entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT)
  ).items;
  assert.ok(
    rootAfterFailure.some(
      (entry) =>
        entry.kind === "eevee.notice" &&
        JSON.stringify(entry.model).includes(`[Worker failed: ${failed.workerId} on ${id}]`) &&
        JSON.stringify(entry.model).includes("empty_reply"),
    ),
    "failure notice reaches Router root",
  );

  await p.tickets.closeWorker(id, workerId);
  ticket = await p.tickets.get(id);
  assert.equal(ticket.closedAt, undefined, "closing one Worker does not close Ticket");
  assert.equal((await workerOf(p, id, workerId)).activity, "closed");

  await p.tickets.closeWorker(id, failed.workerId);
  await waitForTicketWorkerCleanup(p, await p.tickets.get(id));
  ticket = await userCloseTicket(p, id);
  assert.ok(ticket.closedAt !== undefined);
  const closedAt = ticket.closedAt;

  await assert.rejects(
    routerSendTicket(
      p,
      id,
      { kind: "start", profile: "Balanced", title: "Late start" },
      "New work",
    ),
    { code: "ticket_busy", message: `Ticket ${id} is closed.` },
  );
  await assert.rejects(routerSendTicket(p, id, { kind: "send", workerId }, "Late message"), {
    code: "ticket_busy",
    message: `Worker ${workerId} is closed and cannot receive messages.`,
  });

  await userCloseTicket(p, id);
  assert.equal((await p.tickets.get(id)).closedAt, closedAt);

  const reopened = await userOpenTicket(p, id);
  assert.equal(reopened.closedAt, undefined);
  assert.deepEqual(
    reopened.workers.map((worker) => worker.closedAt !== undefined),
    [true, true],
  );
  assert.equal((await workerOf(p, id, workerId)).activity, "closed");
  assert.equal(reopened.closedAt, undefined);
  assert.ok(reopened.updatedAt >= closedAt);
});

test("worker.close is irreversible, preserves reply and history, and rejects later send", async (t) => {
  let targetWorker = "";
  let replyEntryForUri = 0;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult") return reply("Checked.");
      if (last?.role === "user" && text === "Inspect worker") {
        return reply(
          [
            fauxToolCall("read", { path: `eevee:${targetWorker}` }),
            fauxToolCall("read", {
              path: `eevee:${targetWorker}/m-${replyEntryForUri}`,
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return reply("Original durable findings.");
    }, 50),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Keep reply", prompt: "First prompt." });
  targetWorker = workerId;
  await waitFor(() => isProjectQuiet(p), "reply settled");
  const before = await workerOf(p, id, workerId);
  const replyEntryId = before.reply?.entryId;
  assert.ok(replyEntryId);
  const convId = workerConversationId(workerId);

  const closeViaRouter = await p.tickets.closeWorker(id, workerId);
  const closedWorker = closeViaRouter.ticket.workers.find((w) => w.id === workerId);
  assert.ok(closedWorker?.closedAt !== undefined);
  assert.equal(closedWorker.reply?.entryId, replyEntryId, "close keeps worker.reply pointer");

  await routerOpenTicket(p, id);
  const closedAgain = await p.tickets.closeWorker(id, workerId);
  assert.equal(
    closedAgain.ticket.workers.find((w) => w.id === workerId)?.closedAt,
    closedWorker.closedAt,
  );

  await assert.rejects(routerSendTicket(p, id, { kind: "send", workerId }, "Resume?"), /closed/);
  const result = await p.tickets.result(id, workerId);
  assert.equal(result.text, "Original durable findings.");

  replyEntryForUri = replyEntryId;
  await p.router.send("Inspect worker");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  await p.settled();
  const rootResults = (
    await p.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
  ).items
    .flatMap((entry) => entry.model ?? [])
    .filter((m) => m.role === "toolResult");
  const readTexts = rootResults
    .filter((m) => m.role === "toolResult" && m.toolName === "read")
    .map((m) => messageText(m));
  assert.equal(readTexts.length, 2);
  assert.ok(readTexts.every((text) => text.includes("Original durable findings.")));
  assert.ok(
    readTexts.some(
      (text) =>
        text.includes("Original durable findings.") &&
        text.includes(`eevee:${workerId}/m-${replyEntryId}`) &&
        text.includes("[closed]"),
    ),
    readTexts.join("\n"),
  );

  const entries = await p.agents.entries(
    { kind: "worker", ticketId: id, workerId },
    { order: "ascending" },
    100,
  );
  const entry = entries.items.find((item) => item.id === replyEntryId);
  assert.ok(entry, "reply entry remains in Worker conversation History");
  assert.match(JSON.stringify(entry.model), /Original durable findings/);
  assert.equal(entry.conversationId, convId);
});

test("worker.send to a replied open Worker appends to the same conversation and clears failure", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (lastTaskUserText(ctx.messages).endsWith("Fail once.")) return reply("");
      return reply(text.endsWith("Second ask.") ? "Second answer." : "First answer.");
    }, 30),
  });
  t.after(() => f.close());
  const p = f.project;
  const started = await startTicket(p, { title: "Same conversation", prompt: "First ask." });
  await waitFor(() => isProjectQuiet(p), "first reply");
  const firstReply = await workerOf(p, started.id, started.workerId);
  const convId = workerConversationId(started.workerId);

  await routerSendTicket(p, started.id, { kind: "send", workerId: started.workerId }, "Fail once.");
  await waitFor(
    async () => (await workerOf(p, started.id, started.workerId)).failure !== undefined,
    "failure recorded",
  );
  await p.settled();
  const failed = await workerOf(p, started.id, started.workerId);
  assert.equal(failed.closedAt, undefined);
  assert.equal(failed.activity, "idle");
  assert.ok(failed.failure);

  await routerSendTicket(
    p,
    started.id,
    { kind: "send", workerId: started.workerId },
    "Second ask.",
  );
  await waitFor(() => isProjectQuiet(p), "second reply");
  const secondReply = await workerOf(p, started.id, started.workerId);
  assert.equal(secondReply.id, started.workerId);
  assert.equal(secondReply.closedAt, undefined);
  assert.equal(secondReply.activity, "idle");
  assert.equal(secondReply.failure, undefined, "successful reply clears failure");
  assert.notEqual(secondReply.reply?.entryId, firstReply.reply?.entryId);
  assert.equal((await p.tickets.get(started.id)).workers.length, 1);

  const entries = await p.agents.entries(
    { kind: "worker", ticketId: started.id, workerId: started.workerId },
    { order: "ascending" },
    100,
  );
  assert.ok(entries.items.every((entry) => entry.conversationId === convId));
  assert.equal((await p.tickets.result(started.id, started.workerId)).text, "Second answer.");
});

test("closing a RUNNING Worker returns before hung run aborts, aborts asynchronously and stays closed", async (t) => {
  const gate = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const text = lastTaskUserText(ctx.messages);
      if (text.endsWith("Hold.")) {
        held.resolve();
        await gate.promise;
        return reply("Should never settle a closed Worker.");
      }
      return reply("Done.");
    }, 30),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Running close", prompt: "Hold." });
  await held.promise;
  const convId = workerConversationId(workerId);
  assert.equal((await workerOf(p, id, workerId)).activity, "running");

  const closedTicket = await routerCloseWorker(p, workerId);
  const closedWorker = closedTicket.workers.find((w) => w.id === workerId);
  assert.ok(closedWorker && closedWorker.closedAt !== undefined);
  assert.equal(closedWorker.activity, "closed");

  gate.resolve();
  await waitFor(async () => {
    const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    const run = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    return live?.run === undefined && run?.stopping === undefined;
  }, "run teardown finished after closing running Worker");

  await p.settled();
  await routerCloseWorker(p, workerId);
  const after = await workerOf(p, id, workerId);
  assert.equal(after.closedAt, closedWorker.closedAt);
  assert.equal(after.activity, "closed");
  assert.equal(after.reply, undefined, "aborted close does not fabricate a settled reply");
  await assert.rejects(routerSendTicket(p, id, { kind: "send", workerId }, "Again"), /closed/);
});
