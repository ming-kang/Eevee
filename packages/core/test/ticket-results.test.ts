import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { WorkerId } from "@eevee/protocol";
import { appendEvents, TicketEventsDoc } from "../src/events.ts";
import { requireTicketInTx } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  compactTicketWorker,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseWorker,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

test("Ticket results survive another run, compaction, event trimming and reopening", async (t) => {
  const fixture = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const prompt = last ? messageText(last) : "";
      const path = ["a.ts", "b.ts"].find((file) => prompt.endsWith(`write ${file}`));
      if (last?.role === "user" && path) {
        return reply([fauxToolCall("write", { path, content: "export {};\n" })], {
          stopReason: "toolUse",
        });
      }
      if (last?.role === "toolResult")
        return reply(
          `Finished ${ctx.messages.some((message) => message.role === "user" && messageText(message).endsWith("write b.ts")) ? "B" : "A"}.`,
        );
      return reply("Acknowledged.");
    }),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const { id, workerId } = await startTicket(project, {
    title: "Phases",
    prompt: "write a.ts",
  });
  await waitFor(() => isProjectQuiet(project), "reply A");
  const first = await project.tickets.result(id, workerId);
  assert.equal(first.text, "Finished A.");
  const b = await routerSendTicket(project, id, { kind: "start", title: "Phase B" }, "write b.ts");
  assert.equal((await project.tickets.result(id, workerId)).text, first.text);
  await waitFor(() => isProjectQuiet(project), "reply B");
  const second = await project.tickets.result(id, b.workerId);
  assert.equal(second.text, "Finished B.");
  assert.deepEqual(second.editedPaths, ["b.ts"]);
  const worker = await workerOf(project, id, workerId);
  assert.ok(worker.reply);
  assert.equal(await compactTicketWorker(project, workerId), true);
  await project.harness.commit(async (tx) => {
    await appendEvents(
      tx,
      id,
      Array.from({ length: 1002 }, () => ({
        type: "ticket.edited" as const,
        data: {},
      })),
    );
  }, BACKGROUND_CONTEXT);
  assert.equal(
    (await project.harness.snapshot(TicketEventsDoc, id, BACKGROUND_CONTEXT))?.events.length,
    1000,
  );

  const reopened = await fixture.restart();
  assert.deepEqual(
    (await reopened.tickets.get(id)).workers.map((item) => [item.id, item.reply?.summary]),
    [
      [workerId, "Finished A."],
      [b.workerId, "Finished B."],
    ],
  );
  const result = await reopened.tickets.result(id, workerId);
  assert.deepEqual(result, { text: first.text, editedPaths: ["a.ts"] });
  await assert.rejects(reopened.tickets.result(id, WorkerId.from(999)), {
    code: "ticket_not_found",
  });
  await reopened.tickets.delete(id);
  await assert.rejects(reopened.tickets.result(id, workerId), { code: "ticket_not_found" });
});

test("an unavailable or mismatched original reply never substitutes another Worker result", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) =>
      reply(lastNonSystem(ctx)?.role === "user" ? "Delivered." : "Acknowledged."),
    ),
  });
  t.after(() => f.close());
  const { project } = f;
  const first = await startTicket(project, { title: "One", prompt: "First." });
  const other = await startTicket(project, { title: "Two", prompt: "Other." });
  await waitFor(() => isProjectQuiet(project), "both replies");
  assert.equal((await project.tickets.result(first.id, first.workerId)).text, "Delivered.");
  const another = (await workerOf(project, other.id, other.workerId)).reply;
  assert.ok(another);
  for (const entryId of [another.entryId, Number.MAX_SAFE_INTEGER]) {
    await project.harness.commit(async (tx) => {
      const saved = (await requireTicketInTx(tx, first.id)).workers[0]?.reply;
      assert.ok(saved);
      saved.entryId = entryId;
    }, BACKGROUND_CONTEXT);
    assert.equal((await project.tickets.result(first.id, first.workerId)).text, undefined);
  }
});

test("a failed run stays open, keeps its actual edits and leaves worker.reply unset", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const input = last ? messageText(last) : "";
      if (input.startsWith("[Worker ")) return reply("Noted.");
      if (input.endsWith("Change it."))
        return reply([fauxToolCall("write", { path: "partial.ts", content: "export {};\n" })], {
          stopReason: "toolUse",
        });
      return reply("Unfinished", { stopReason: "length" });
    }),
  });
  t.after(() => f.close());
  const { id, workerId } = await startTicket(f.project, { title: "Failure", prompt: "Change it." });
  await waitFor(() => isProjectQuiet(f.project), "failed run");
  const worker = await workerOf(f.project, id, workerId);
  assert.equal(worker.closedAt, undefined);
  assert.equal(worker.failure?.reason, "truncated_reply");
  assert.equal(worker.reply, undefined);
  assert.deepEqual(await f.project.tickets.result(id, workerId), { editedPaths: ["partial.ts"] });
});

test("closing a running Worker records closure once, never fabricates reply text and keeps earlier results", async (t) => {
  const gate = Promise.withResolvers<void>();
  let afterWrite = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const input = last ? messageText(last) : "";
      if (last?.role === "user" && input.endsWith("Write.")) {
        const path = input.endsWith("First Write.") ? "first.ts" : "second.ts";
        return reply([fauxToolCall("write", { path, content: "export {};\n" })], {
          stopReason: "toolUse",
        });
      }
      if (
        last?.role === "toolResult" &&
        ctx.messages.some(
          (message) =>
            message.role === "user" &&
            messageText(message).endsWith("Write.") &&
            !messageText(message).endsWith("First Write."),
        )
      ) {
        afterWrite = true;
        await gate.promise;
      }
      return reply("Done.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const { project } = f;
  const first = await startTicket(project, { title: "Interrupt", prompt: "First Write." });
  await waitFor(() => isProjectQuiet(project), "first reply");
  assert.deepEqual(await project.tickets.result(first.id, first.workerId), {
    text: "Done.",
    editedPaths: ["first.ts"],
  });

  const { workerId: secondWorker } = await routerSendTicket(
    project,
    first.id,
    { kind: "start", title: "Second write" },
    "Second Write.",
  );
  await waitFor(() => afterWrite, "second write");
  const closed = await routerCloseWorker(project, secondWorker);
  assert.equal(closed.workers.find((w) => w.id === secondWorker)?.closedAt !== undefined, true);
  gate.resolve();
  await waitFor(async () => {
    const live = await project.harness.snapshot(
      LiveDoc,
      workerConversationId(secondWorker),
      BACKGROUND_CONTEXT,
    );
    return live?.run === undefined;
  }, "closed run teardown");

  const second = await workerOf(project, first.id, secondWorker);
  assert.ok(second.closedAt !== undefined);
  assert.equal(second.activity, "closed");
  const result2 = await project.tickets.result(first.id, secondWorker);
  assert.equal(result2.text, undefined);
  assert.ok(Array.isArray(result2.editedPaths));
  assert.deepEqual(await project.tickets.result(first.id, first.workerId), {
    text: "Done.",
    editedPaths: ["first.ts"],
  });
  const events = (await project.tickets.events(first.id)).events;
  assert.equal(
    events.filter((e) => e.type === "worker.closed" && e.workerId === secondWorker).length,
    1,
  );
});

test("Ticket close precondition blocks open Workers and closing each Worker once allows close", async (t) => {
  const gate = Promise.withResolvers<void>();
  let active = false;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      if (last && messageText(last).endsWith("Hold.")) {
        active = true;
        await gate.promise;
      }
      return reply("Acknowledged.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const { project } = f;
  const first = await startTicket(project, { title: "Active", prompt: "Hold." });
  await waitFor(() => active, "first Worker running");
  const other = await routerSendTicket(
    project,
    first.id,
    { kind: "start", title: "Queued" },
    "Queued.",
  );
  assert.equal((await workerOf(project, first.id, other.workerId)).activity, "running");

  await project.tickets.closeWorker(first.id, other.workerId);
  await project.tickets.closeWorker(first.id, other.workerId);
  await assert.rejects(project.tickets.close(first.id), /Workers remain open/);
  await project.tickets.closeWorker(first.id, first.workerId);
  gate.resolve();
  await waitFor(async () => {
    const live = await project.harness.snapshot(
      LiveDoc,
      workerConversationId(first.workerId),
      BACKGROUND_CONTEXT,
    );
    return live?.run === undefined;
  }, "both runs torn down");
  const closedTicket = await project.tickets.close(first.id);
  assert.ok(closedTicket.closedAt !== undefined);
  for (const wid of [first.workerId, other.workerId]) {
    const { events } = await project.tickets.events(first.id);
    assert.equal(
      events.filter((event) => event.type === "worker.closed" && event.workerId === wid).length,
      1,
    );
    assert.equal((await workerOf(project, first.id, wid)).activity, "closed");
  }
});
