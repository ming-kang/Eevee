import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import { applyEvent, parseNoticeData } from "@eevee/protocol";
import { routerOpening } from "../src/router-opening.ts";
import { SPEC_CHANGED_NOTE } from "../src/worker-input.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  waitFor,
} from "./project-fixture.ts";

test("Worker progress and Router to-do checks never impersonate a change of requirements", async (t) => {
  let ticketId = "";
  const gate = Promise.withResolvers<void>();
  const changes: string[] = [];
  let workerCheck: { text: string; error: boolean } | undefined;
  let workerCheckedAttempt = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Update the Board."))
        return reply(
          [
            call("ticket", {
              action: "edit",
              ticketId,
              check: ["t1", "t2"],
            }),
          ],
          { stopReason: "toolUse" },
        );
      if (text.endsWith("Audit this."))
        return reply([call("ticket", { action: "progress", text: "Checked files." })], {
          stopReason: "toolUse",
        });
      if (
        last?.role === "toolResult" &&
        last.toolName === "ticket" &&
        ctx.messages.some((m) => messageText(m).endsWith("Audit this."))
      ) {
        if (!workerCheckedAttempt) {
          workerCheckedAttempt = true;
          return reply([call("ticket", { action: "edit", check: ["t1"] })], {
            stopReason: "toolUse",
          });
        }
        workerCheck = { text, error: last.isError === true };
        await gate.promise;
      }
      if (text.includes(SPEC_CHANGED_NOTE)) changes.push(text);
      return reply("Noted.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const { project: p } = f;
  const ticket = await p.tickets.create({
    title: "Audit",
    todos: [{ text: "Read files" }, { text: "Check status" }],
  });
  ticketId = ticket.id;
  const before = await p.snapshot();
  await p.tickets.send(ticketId, { kind: "start", title: "File audit" }, "Audit this.");
  await waitFor(
    async () =>
      (await p.tickets.get(ticketId)).workers[0]?.progress === "Checked files." &&
      workerCheck !== undefined,
    "Worker progress and rejected to-do edit",
  );
  const partial = await p.tickets.get(ticketId);
  assert.equal(partial.todos[0]?.done, false);
  assert.equal(partial.workers[0]?.progress, "Checked files.");
  assert.equal(workerCheck?.error, true);
  await p.router.send("Update the Board.");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  const updated = await p.tickets.get(ticketId);
  assert.equal(updated.specVersion, 1);
  assert.deepEqual(
    updated.todos.map((todo) => todo.done),
    [true, true],
  );
  assert.equal(updated.workers[0]?.progress, "Checked files.");
  await assert.rejects(
    p.tickets.update(ticketId, { todos: partial.todos, expectedRevision: partial.revision }),
    { code: "revision_conflict" },
  );
  await assert.rejects(p.tickets.update(ticketId, { todos: partial.todos }), {
    code: "invalid_message",
  });
  await assert.rejects(p.tickets.update(ticketId, { check: ["t2"], uncheck: ["t2"] }), {
    code: "invalid_message",
  });
  await assert.rejects(p.tickets.update(ticketId, { uncheck: ["t1", "t9"] }), {
    code: "invalid_message",
  });
  const unticked = await p.tickets.update(ticketId, { uncheck: ["t2"] });
  assert.deepEqual(
    unticked.todos.map((todo) => todo.done),
    [true, false],
  );
  const checked = await p.tickets.update(ticketId, {
    todos: updated.todos,
    expectedRevision: unticked.revision,
  });
  assert.equal(checked.specVersion, 1);
  const second = await p.tickets.send(ticketId, { kind: "start", title: "Other audit" }, "Other.");
  assert.equal(second.ticket.workers[0]?.progress, "Checked files.");
  assert.equal(second.ticket.workers[1]?.progress, undefined);
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "both reports");
  assert.deepEqual(changes, []);
  const snapshot = await p.snapshot();
  const { events } = await p.tickets.events(ticketId);
  assert.deepEqual(
    events.filter((e) => e.seq > before.seq).reduce(applyEvent, before).tickets,
    snapshot.tickets,
  );
  const changed = await p.tickets.update(ticketId, { body: "Include secondary sources." });
  assert.equal(changed.specVersion, 2);
  assert.equal(changed.workers[0]?.progress, "Checked files.");
});

test("a Worker that did not re-read the changed brief reports against its old spec, alongside a verified peer", async (t) => {
  const gate = Promise.withResolvers<void>();
  let ticketId = "";
  const active = new Set<string>();
  let partialRead = "";
  const reads: string[] = [];
  const notices: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("Ticket tk-")) {
        notices.push(text);
        return reply("Received.");
      }
      if (text === "Check evidence." || text === "Read the old report.")
        return reply(
          [
            call("report", {
              action: "read",
              ticketId,
              reportId: text === "Read the old report." ? "R-00001" : "R-00002",
            }),
          ],
          { stopReason: "toolUse" },
        );
      if (last?.role === "toolResult" && text.includes(ticketId)) {
        reads.push(text);
        return reply("Checked.");
      }
      const name = ctx.messages.some((m) => messageText(m).endsWith("Work A.")) ? "A" : "B";
      if (last?.role === "user" && text.endsWith(`Work ${name}.`)) {
        active.add(name);
        await gate.promise;
        return reply("Initial.");
      }
      if (last?.role === "user" && text.includes(SPEC_CHANGED_NOTE))
        return reply(
          [
            call(
              "ticket",
              name === "A" ? { action: "read", section: "todos" } : { action: "read" },
            ),
          ],
          { stopReason: "toolUse" },
        );
      if (name === "A" && last?.role === "toolResult" && !partialRead) {
        partialRead = text;
        return reply([call("ticket", { action: "outcome", value: "blocked" })], {
          stopReason: "toolUse",
        });
      }
      return reply(name === "A" ? "Missing sample." : "Verified with sample.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const { project: p } = f;
  ticketId = (
    await p.tickets.create({ title: "Verify the sample", todos: [{ text: "Check sample." }] })
  ).id;
  const a = await p.tickets.send(ticketId, { kind: "start", title: "First" }, "Work A.");
  await p.tickets.send(ticketId, { kind: "start", title: "Second" }, "Work B.");
  await waitFor(() => active.size === 2, "both working on v1");
  await p.tickets.update(ticketId, { body: "Use sample V2." });
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "reports");
  const current = await p.tickets.get(ticketId);
  assert.equal(current.todos[0]?.done, false);
  assert.match(partialRead, /t1 Check sample/);
  assert.doesNotMatch(partialRead, /Use sample V2/);
  assert.equal(current.status, "review");
  assert.equal(current.specVersion, 2);
  assert.equal(current.workers.at(-1)?.reportSpecVersion, 2);
  assert.equal((await p.tickets.result(ticketId, 1)).specVersion, 1);
  assert.equal((await p.tickets.result(ticketId, 2)).specVersion, 2);
  assert.deepEqual(await p.inbox.list(), []);
  const old = notices.find((n) => n.includes("Missing sample.")) ?? "";
  assert.match(old, /R-00001/);
  assert.match(old, /spec v1.*current v2.*recheck/i);
  assert.doesNotMatch(
    old.split("\n\n---\n").find((part) => part.includes("Missing sample.")) ?? "",
    /Open to-dos/,
  );
  const opening = await routerOpening(p.harness, BACKGROUND_CONTEXT);
  assert.match(opening, new RegExp(`Worker ${a.conversationId} .*blocked.*spec v1.*current v2`));
  const beforeLateMessage = await p.tickets.get(ticketId);
  const late = await p.tickets.send(
    ticketId,
    { kind: "send", conversationId: a.conversationId },
    "Please retry.",
  );
  assert.equal(late.conversationId, a.conversationId);
  assert.equal(late.run, 1);
  assert.equal(late.reportId, "R-00001");
  assert.deepEqual(late.ticket, beforeLateMessage);
  await p.router.send("Check evidence.");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  await p.router.send("Read the old report.");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.match(reads[0] ?? "", /spec v2/);
  assert.match(reads[0] ?? "", /Verified with sample\./);
  assert.match(reads[1] ?? "", /spec v1.*current v2.*recheck/i);
  assert.match(reads[1] ?? "", /Missing sample\./);
});

test("queued notices keep the original report and warn the Router when the spec changes before delivery", async (t) => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last) === "Busy.") {
        held = true;
        await gate.promise;
      }
      return reply("Original evidence.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  await p.router.send("Busy.");
  await waitFor(() => held, "busy Router");
  const { id } = await p.tickets.create({ title: "Original" });
  await p.tickets.send(id, { kind: "start", title: "Inspect" }, "Check.");
  const queued = async () =>
    (await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT))?.items[0];
  await waitFor(async () => !!(await queued()), "report admitted");
  const original = await queued();
  await p.tickets.update(id, { body: "Different scope." });
  await p.tickets.update(id, { body: "Final scope." });
  const pending = await queued();
  assert.equal(pending?.id, original?.id);
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "delivery");
  const entries = (await p.router.entries({ order: "ascending" }, 100)).items.filter(
    (e) => e.kind === "eevee.notice",
  );
  assert.equal(entries.length, 1);
  const notice = parseNoticeData(entries[0]?.data);
  assert.ok(notice?.type === "ticket_reports" && notice.reports.length === 1);
  const report = notice.reports[0];
  assert.ok(report);
  assert.equal(report.body, "Original evidence.");
  assert.equal(report.specVersion, 1);
  assert.equal(report.currentSpecVersion, 3);
  const content = entries[0]?.model?.map(messageText).join("\n") ?? "";
  assert.ok(content.startsWith(`Ticket ${report.ticketId} [review]`));
  assert.match(content, /spec v1.*current v3.*recheck/i);
  assert.doesNotMatch(content, /current v2/);
  assert.match(content, /Original evidence\./);
  assert.equal((await p.tickets.result(id, 1)).specVersion, 1);
});
