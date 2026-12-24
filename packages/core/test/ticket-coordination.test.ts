import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import { parseNoticeData, SPEC_CHANGED_NOTE, type TicketId, TodoId } from "@eevee/protocol";
import { LISTED_MARKS, routerOpening } from "../src/router-opening.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  saveReport,
  waitFor,
} from "./project-fixture.ts";

test("Worker progress and Router to-do checks never impersonate a change of requirements", async (t) => {
  let ticketId: TicketId;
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
              todos: [
                { id: TodoId.from(1), done: true },
                { id: TodoId.from(2), done: true },
              ],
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
          return reply(
            [call("ticket", { action: "edit", todos: [{ id: TodoId.from(1), done: true }] })],
            {
              stopReason: "toolUse",
            },
          );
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
  const ticket = await routerCreateTicket(p, {
    title: "Audit",
    todos: [{ text: "Read files" }, { text: "Check status" }],
  });
  ticketId = ticket.id;
  await routerSendTicket(p, ticketId, { kind: "start", title: "File audit" }, "Audit this.");
  await waitFor(
    async () =>
      (await p.tickets.get(ticketId)).workers[0]?.progress === "Checked files." &&
      workerCheck !== undefined,
    "Worker progress and rejected to-do edit",
  );
  const partial = await p.tickets.get(ticketId);
  assert.equal(partial.todos[0]?.done, false);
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
  const unticked = await routerUpdateTicket(p, ticketId, {
    todos: [{ id: TodoId.from(2), done: false }],
  });
  assert.deepEqual(
    unticked.todos.map((todo) => todo.done),
    [true, false],
  );
  const checked = await routerUpdateTicket(p, ticketId, {
    todos: updated.todos,
  });
  assert.equal(checked.specVersion, 1);
  const second = await routerSendTicket(
    p,
    ticketId,
    { kind: "start", title: "Other audit" },
    "Other.",
  );
  assert.equal(second.ticket.workers[0]?.progress, "Checked files.");
  assert.equal(second.ticket.workers[1]?.progress, undefined);
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "both reports");
  assert.deepEqual(changes, []);
  const changed = await routerUpdateTicket(p, ticketId, { body: "Include secondary sources." });
  assert.equal(changed.specVersion, 2);
  assert.equal(changed.workers[0]?.progress, "Checked files.");
});

test("one edit adds, rewords, checks and removes to-dos, or changes nothing at all", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const [one, two, three, four] = [1, 2, 3, 4].map((n) => TodoId.from(n));
  const { id, specVersion } = await routerCreateTicket(p, {
    title: "Checklist",
    todos: [{ text: "Read" }, { text: "Compare" }, { text: "Publish", done: true }],
  });
  const edited = await routerUpdateTicket(p, id, {
    todos: [
      { id: one, done: true },
      { id: two, remove: true },
      { id: three, text: "Publish the draft" },
      { text: "Verify" },
    ],
  });
  assert.deepEqual(edited.todos, [
    { id: one, text: "Read", done: true },
    { id: three, text: "Publish the draft", done: true },
    { id: four, text: "Verify", done: false },
  ]);
  assert.equal(edited.specVersion, specVersion + 1);

  for (const [bad, message] of [
    [{ id: two, done: true }, /Unknown to-do todo-2\. Known to-dos: todo-1, todo-3, todo-4\./],
    [{ id: three, done: true }, /todo-3 is listed twice/],
    [{ id: one }, /Give todo-1 done, text or remove/],
    [{ done: true }, /Add a to-do with text, or give its id/],
  ] as const)
    await assert.rejects(
      routerUpdateTicket(p, id, { todos: [{ id: three, text: "Lost" }, bad] }),
      message,
    );
  assert.deepEqual(await p.tickets.get(id), edited);
});

test("a Worker that did not re-read the changed brief reports against its old spec, alongside a verified peer", async (t) => {
  const gate = Promise.withResolvers<void>();
  const active = new Set<string>();
  let partialRead = "";
  const notices: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) {
        notices.push(text);
        return reply("Received.");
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
  const ticketId = (
    await routerCreateTicket(p, { title: "Verify the sample", todos: [{ text: "Check sample." }] })
  ).id;
  const a = await routerSendTicket(p, ticketId, { kind: "start", title: "First" }, "Work A.");
  const b = await routerSendTicket(p, ticketId, { kind: "start", title: "Second" }, "Work B.");
  await waitFor(() => active.size === 2, "both working on v1");
  await routerUpdateTicket(p, ticketId, { body: "Use sample V2." });
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "reports");
  const current = await p.tickets.get(ticketId);
  assert.equal(current.todos[0]?.done, false);
  assert.match(partialRead, /todo-1 Check sample/);
  assert.doesNotMatch(partialRead, /Use sample V2/);
  assert.equal(current.status, "review");
  assert.equal(current.specVersion, 2);
  assert.equal(current.workers.at(-1)?.replySpecVersion, 2);
  assert.equal((await p.tickets.result(ticketId, a.workerId)).specVersion, 1);
  assert.equal((await p.tickets.result(ticketId, b.workerId)).specVersion, 2);
  assert.deepEqual(await p.questions.list(), []);
  assert.equal((await p.tickets.result(ticketId, a.workerId)).outcome, "blocked");
  assert.equal(current.workers[0]?.status, "blocked");
  assert.equal(current.workers[0]?.replySpecVersion, 1);
  assert.equal(current.workers[0]?.replySummary, "Missing sample.");
  assert.equal(current.workers.at(-1)?.replySummary, "Verified with sample.");
  assert.equal((await p.tickets.results(ticketId, { reportsOnly: true })).results.length, 0);
  const old = notices.find((n) => n.includes("Missing sample.")) ?? "";
  assert.match(old, new RegExp(`\\[Worker blocked: ${a.workerId} on ${ticketId}\\]`));
  assert.match(old, new RegExp(`reply=${a.workerId}:\\d+`));
  assert.match(old, /spec v1.*current v2.*recheck/i);
  assert.doesNotMatch(old, new RegExp(`${a.workerId}/report`));
  const oldPart = old.split("\n\n---\n").find((part) => part.includes("Missing sample.")) ?? "";
  assert.doesNotMatch(oldPart, /Open to-dos/);
  const newPart =
    old.split("\n\n---\n").find((part) => part.includes("Verified with sample.")) ?? "";
  assert.match(
    old,
    new RegExp(
      `\\[Worker reply: ${b.workerId} on ${ticketId}\\] ${current.workers.at(-1)?.title} · ${current.title} `,
    ),
  );
  assert.ok(newPart.includes(`reply=${b.workerId}:`), newPart);
  assert.doesNotMatch(newPart, /recheck/);
  const opening = await routerOpening(p.harness, BACKGROUND_CONTEXT);
  assert.match(opening, new RegExp(`Worker ${a.workerId} .*blocked.*spec v1.*current v2`));
  await assert.rejects(saveReport(p, ticketId, a.workerId), /Follow up with blocked Workers/);
  await saveReport(p, ticketId, b.workerId, "Sample V2 verified");
  const afterSave = await p.tickets.get(ticketId);
  assert.equal(afterSave.workers[0]?.status, "blocked");
  assert.equal(afterSave.workers.at(-1)?.status, "reported");
  assert.deepEqual(
    (await p.tickets.results(ticketId, { reportsOnly: true })).results.map((row) => [
      row.workerId,
      row.description,
    ]),
    [[b.workerId, "Sample V2 verified"]],
  );
});

test("the Router's opening lists recent marks with their notes and points to older ones", async (t) => {
  const f = await openTestProject({ responses: [] });
  t.after(() => f.close());
  const marked = Array.from({ length: LISTED_MARKS + 1 }, (_, id) => ({
    id,
    entryId: 90 - id,
    at: 0,
    source: "assistant" as const,
    text: `Banned words, list ${id}`,
    marks: [
      { author: "user" as const, text: id ? "" : "Check before\nany public copy", references: [] },
    ],
  }));
  const opening = await routerOpening(f.project.harness, BACKGROUND_CONTEXT, marked);
  assert.match(
    opening,
    /- eevee:m-90 assistant: Banned words, list 0 \[marked by user: Check before any public copy\]/,
  );
  assert.match(opening, /- eevee:m-89 assistant: Banned words, list 1 \[marked by user\]/);
  assert.match(
    opening,
    /list 9 \[marked by user\]\n- Older marks: use history search with marked=true/,
  );
  assert.doesNotMatch(await routerOpening(f.project.harness, BACKGROUND_CONTEXT), /Marked/);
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
  const { id } = await routerCreateTicket(p, { title: "Original" });
  await routerSendTicket(p, id, { kind: "start", title: "Inspect" }, "Check.");
  const queued = async () =>
    (await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT))?.items[0];
  await waitFor(async () => !!(await queued()), "report admitted");
  const original = await queued();
  await routerUpdateTicket(p, id, { body: "Different scope." });
  await routerUpdateTicket(p, id, { body: "Final scope." });
  const pending = await queued();
  assert.equal(pending?.id, original?.id);
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "delivery");
  const entries = (await p.router.entries({ order: "ascending" }, 100)).items.filter(
    (e) => e.kind === "eevee.notice",
  );
  assert.equal(entries.length, 1);
  const notice = parseNoticeData(entries[0]?.data);
  assert.ok(notice?.type === "worker_replies" && notice.replies.length === 1);
  const report = notice.replies[0];
  assert.ok(report);
  assert.equal(report.body, "Original evidence.");
  assert.equal(report.specVersion, 1);
  assert.equal(report.currentSpecVersion, 3);
  const content = entries[0]?.model?.map(messageText).join("\n") ?? "";
  assert.ok(content.startsWith(`[Worker reply: ${report.workerId} on ${report.ticketId}]`));
  assert.match(content, new RegExp(`reply=${report.workerId}:\\d+; spec v1`));
  assert.match(content, /spec v1.*current v3.*recheck/i);
  assert.doesNotMatch(content, /current v2/);
  assert.match(content, /Original evidence\./);
});
