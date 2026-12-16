import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { appendEvents, openProject, TicketResultsDoc } from "../src/index.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("Ticket results survive another run, compaction, event trimming and reopening", async (t) => {
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  let inspected = "";
  const notices: string[] = [];
  const fixture = await openTestProject({
    storage,
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const prompt = last ? messageText(last) : "";
      if (prompt.startsWith("Inspect "))
        return reply(
          [
            fauxToolCall("report", {
              action: "read",
              ticketId: prompt.slice(8),
              reportId: "R-00001",
            }),
          ],
          { stopReason: "toolUse" },
        );
      if (last?.role === "toolResult" && last.toolName === "report") {
        inspected = prompt;
        return reply("Inspected.");
      }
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
  const { id, conversationId } = await startTicket(project, {
    title: "Phases",
    prompt: "write a.ts",
  });
  await waitFor(() => isProjectQuiet(project), "report A");
  const ticket = await project.tickets.get(id);
  assert.ok(!("report" in ticket) && !("run" in ticket));
  const first = await project.tickets.result(id, 1);
  assert.equal(first.text, "Finished A.");
  await project.tickets.send(id, { kind: "start", title: "Phase B" }, "write b.ts");
  assert.equal((await project.tickets.result(id, 1)).text, first.text);
  await waitFor(() => isProjectQuiet(project), "report B");
  const second = await project.tickets.result(id, 2);
  assert.equal(second.text, "Finished B.");
  assert.deepEqual(second.editedPaths, ["b.ts"]);
  assert.equal(second.specVersion, 1);
  assert.ok(first.entryRef);
  assert.deepEqual((await project.tickets.result(id, 1)).entryRef, first.entryRef);
  assert.equal((await project.tickets.compact(id, conversationId)).compacted, true);
  await project.tickets.update(id, { todos: [{ text: "B-only follow-up" }] });
  const reportRef = first.entryRef;
  await project.harness.commit(async (tx) => {
    await appendEvents(tx, [
      {
        type: "run.ended",
        ticketId: id,
        conversationId: reportRef.conversationId,
        run: 1,
        data: { outcome: "review", durationMs: 1, reportRef },
      },
    ]);
    await appendEvents(
      tx,
      Array.from({ length: 1002 }, () => ({
        type: "ticket.status" as const,
        ticketId: id,
        run: 2,
        data: { from: "running" as const, to: "review" as const },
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
  assert.match(notices.at(-1) ?? "", /R-00001/);
  assert.match(notices.at(-1) ?? "", /a\.ts/);
  await project.router.send(`Inspect ${id}`);
  await waitFor(() => isProjectQuiet(project), "Router read run 1");
  assert.match(inspected, /Finished A\./);
  assert.doesNotMatch(inspected, /Finished B\./);
  assert.match(inspected, /a\.ts/);
  assert.doesNotMatch(inspected, /b\.ts/);
  await project.close();
  const reopened = await openProject(storage, {
    projectId: "results",
    config: fixture.config,
    models: () => fixture.models,
  });
  try {
    const page = await reopened.tickets.results(id, { limit: 1 });
    assert.equal(page.more, true);
    assert.equal(page.results[0]?.run, 2);
    assert.ok(!("text" in (page.results[0] ?? {})));
    const previous = await reopened.tickets.results(id, { before: 2 });
    assert.equal(previous.more, false);
    assert.deepEqual(
      previous.results.map((row) => row.run),
      [1],
    );
    const result = await reopened.tickets.result(id, 1);
    assert.deepEqual(result.editedPaths, ["a.ts"]);
    assert.equal(result.text, first.text);
    assert.deepEqual(result.entryRef, first.entryRef);
    await assert.rejects(reopened.tickets.result(id, 3), { code: "ticket_not_found" });
    await reopened.tickets.delete(id);
    await assert.rejects(reopened.tickets.result(id, 1), { code: "ticket_not_found" });
  } finally {
    await reopened.close();
  }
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
  const original = await project.tickets.result(first.id, 1);
  const another = await project.tickets.result(other.id, 1);
  assert.ok(original.entryRef && another.entryRef);
  assert.notEqual(original.conversationId, another.conversationId);
  for (const entryId of [another.entryRef.entryId, Number.MAX_SAFE_INTEGER]) {
    await project.harness.commit(async (tx) => {
      const row = (await tx.doc(TicketResultsDoc, first.id, null)).results[0];
      assert.ok(row?.entryRef);
      row.entryRef.entryId = entryId;
    }, BACKGROUND_CONTEXT);
    const result = await project.tickets.result(first.id, 1);
    assert.equal(result.text, undefined);
    assert.equal(result.outcome, "review");
    assert.equal("report" in (await project.tickets.get(first.id)), false);
  }
});

test("a failed run keeps its actual edits without publishing a report", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const input = last ? messageText(last) : "";
      if (input.startsWith("Ticket tk-")) return reply("Noted.");
      if (input.endsWith("Change it."))
        return reply([fauxToolCall("write", { path: "partial.ts", content: "export {};\n" })], {
          stopReason: "toolUse",
        });
      return reply("Unfinished", { stopReason: "length" });
    }),
  });
  t.after(() => f.close());
  const { id } = await startTicket(f.project, { title: "Failure", prompt: "Change it." });
  await waitFor(() => isProjectQuiet(f.project), "failed run");
  const result = await f.project.tickets.result(id, 1);
  assert.equal(result.outcome, "failed");
  assert.equal(result.failure?.reason, "truncated_reply");
  assert.equal(result.text, undefined);
  assert.equal(result.entryRef, undefined);
  assert.deepEqual(result.editedPaths, ["partial.ts"]);
  assert.equal(result.editedCount, 1);
  await assert.rejects(
    f.project.tickets.send(id, { kind: "send", conversationId: result.conversationId }, "Retry."),
    { code: "ticket_busy" },
  );
  assert.equal((await f.project.tickets.results(id)).results.length, 1);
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
  const { id } = await startTicket(project, {
    title: "Interrupt",
    prompt: "First Write.",
  });
  await waitFor(() => isProjectQuiet(project), "first write");
  assert.deepEqual((await project.tickets.result(id, 1)).editedPaths, ["first.ts"]);
  const next = await project.tickets.send(id, { kind: "start", title: "Second write" }, "Write.");
  await waitFor(() => afterWrite, "second write");
  await project.tickets.update(id, {
    status: "stopped",
    conversationId: next.conversationId,
    run: next.run,
  });
  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "interruption");
  const result = await project.tickets.result(id, 2);
  assert.equal(result.outcome, "stopped");
  assert.equal(result.text, undefined);
  assert.deepEqual(result.editedPaths, ["second.ts"]);
  await assert.rejects(
    project.tickets.send(id, { kind: "send", conversationId: next.conversationId }, "Retry."),
    { code: "ticket_busy" },
  );
  assert.equal((await project.tickets.results(id)).results.length, 2);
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
  await project.tickets.update(other.id, {
    status: "stopped",
    conversationId: other.conversationId,
    run: other.worker.n,
  });
  await assert.rejects(project.tickets.update(first.id, { status: "done" }), {
    code: "ticket_busy",
  });
  await project.tickets.update(first.id, { status: "stopped", allWorkers: true });
  gate.resolve();
  await waitFor(() => isProjectQuiet(project), "both runs stopped");
  assert.equal((await project.tickets.get(first.id)).status, "stopped");
  for (const { id } of [first, other]) {
    const results = await project.tickets.results(id);
    const { events } = await project.tickets.events(id);
    assert.deepEqual(
      events.flatMap((event) => (event.type === "run.ended" ? [event.run] : [])),
      [1],
    );
    assert.deepEqual(
      results.results.map((row) => row.outcome),
      ["stopped"],
    );
    assert.equal((await project.tickets.result(id, 1)).text, undefined);
  }
});
