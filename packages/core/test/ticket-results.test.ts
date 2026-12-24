import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { WorkerId } from "@eevee/protocol";
import { appendEvents } from "../src/events.ts";
import { enqueueSettlementInTx } from "../src/router-outbox.ts";
import { requireTicketInTx } from "../src/ticket-store.ts";
import {
  compactTicketWorker,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  routerUpdateTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

test("Ticket results survive another run, compaction, event trimming and reopening", async (t) => {
  const notices: string[] = [];
  const fixture = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const prompt = last ? messageText(last) : "";
      if (last?.role === "user" && prompt.includes("Finished ")) notices.push(prompt);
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
  await waitFor(() => isProjectQuiet(project), "report A");
  const first = await project.tickets.result(id, workerId);
  assert.equal(first.text, "Finished A.");
  const b = await routerSendTicket(project, id, { kind: "start", title: "Phase B" }, "write b.ts");
  assert.equal((await project.tickets.result(id, workerId)).text, first.text);
  await waitFor(() => isProjectQuiet(project), "report B");
  const second = await project.tickets.result(id, b.workerId);
  assert.equal(second.text, "Finished B.");
  assert.deepEqual(second.editedPaths, ["b.ts"]);
  const worker = await workerOf(project, id, workerId);
  assert.ok(worker.reply);
  const { entryId } = worker.reply;
  assert.equal(await compactTicketWorker(project, workerId), true);
  await routerUpdateTicket(project, id, { todos: [{ text: "B-only follow-up" }] });
  await project.harness.commit(async (tx) => {
    await enqueueSettlementInTx(tx, { id }, worker, Date.now());
    await appendEvents(tx, id, [
      { type: "run.ended", worker, data: { outcome: "replied", entryId } },
    ]);
    await appendEvents(
      tx,
      id,
      Array.from({ length: 1002 }, () => ({
        type: "ticket.status" as const,
        data: { from: "open" as const, to: "open" as const },
      })),
    );
  }, BACKGROUND_CONTEXT);
  assert.equal(
    (await project.tickets.events(id, {})).events.some((e) => e.type === "run.ended"),
    false,
  );
  await waitFor(() => isProjectQuiet(project), "queued report after event trim");
  assert.match(notices.at(-1) ?? "", /Finished A\./);
  assert.doesNotMatch(notices.at(-1) ?? "", /Finished B\.|B-only follow-up|b\.ts/);
  assert.match(notices.at(-1) ?? "", new RegExp(`reply=${workerId}:${entryId}`));
  assert.match(notices.at(-1) ?? "", /a\.ts/);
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

test("an unavailable or mismatched original never substitutes another report", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) =>
      reply(lastNonSystem(ctx)?.role === "user" ? "Delivered." : "Acknowledged."),
    ),
  });
  t.after(() => f.close());
  const { project } = f;
  const first = await startTicket(project, { title: "One", prompt: "First." });
  const other = await startTicket(project, { title: "Two", prompt: "Other." });
  await waitFor(() => isProjectQuiet(project), "both reports");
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

test("a failed run keeps its actual edits without publishing a report", async (t) => {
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
  assert.equal(worker.status, "failed");
  assert.equal(worker.failure?.reason, "truncated_reply");
  assert.equal(worker.reply, undefined);
  assert.deepEqual(await f.project.tickets.result(id, workerId), { editedPaths: ["partial.ts"] });
});

test("a stopped run keeps only its own completed file operations, even without a final reply", async (t) => {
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
  const { id, workerId } = await startTicket(project, {
    title: "Interrupt",
    prompt: "First Write.",
  });
  await waitFor(() => isProjectQuiet(project), "first write");
  assert.deepEqual((await project.tickets.result(id, workerId)).editedPaths, ["first.ts"]);
  const next = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Second write" },
    "Write.",
  );
  await waitFor(() => afterWrite, "second write");
  await project.tickets.stop(id, {
    status: "stopped",
    workerId: next.workerId,
  });
  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "interruption");
  assert.equal((await workerOf(project, id, next.workerId)).status, "stopped");
  assert.deepEqual(await project.tickets.result(id, next.workerId), {
    editedPaths: ["second.ts"],
  });
});

test("accepting active work is refused and explicit stops record interruptions only once", async (t) => {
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
  await waitFor(() => active, "first Worker");
  const other = await startTicket(project, { title: "Queued", prompt: "Queued." });
  await project.tickets.stop(other.id, {
    status: "stopped",
    workerId: other.workerId,
  });
  await assert.rejects(
    routerUpdateTicket(project, first.id, {
      status: "done",
      acceptance: { reportWorkers: [first.workerId] },
    }),
    {
      code: "ticket_busy",
    },
  );
  await project.tickets.stop(first.id, { status: "stopped", allWorkers: true });
  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "both runs stopped");
  assert.equal((await project.tickets.get(first.id)).status, "stopped");
  for (const { id, workerId } of [first, other]) {
    const { events } = await project.tickets.events(id);
    assert.deepEqual(
      events.flatMap((event) => (event.type === "run.ended" ? [event.workerId] : [])),
      [workerId],
    );
    assert.equal((await workerOf(project, id, workerId)).status, "stopped");
    assert.equal((await project.tickets.result(id, workerId)).text, undefined);
  }
});
