import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { applyEvent, type UpdateTicketRequest } from "@eevee/protocol";
import { appendEvents, openProject, TicketResultsDoc } from "../src/index.ts";
import { routerOpening } from "../src/router-opening.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  reviewReport,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("only an approved report can support acceptance, without changing the original or checking off tasks", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      return reply(
        last && messageText(last).endsWith("Verify both.") ? "Edge and Safari." : "Edge only.",
      );
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await p.tickets.create({
    title: "Input",
    todos: [{ text: "Check both browsers" }],
  });
  const first = await p.tickets.send(id, { kind: "start", title: "Edge" }, "Verify Edge.");
  await waitFor(() => isProjectQuiet(p), "Edge report");
  const accept = async (runs?: number[]) =>
    p.tickets.update(id, {
      status: "done",
      expectedRevision: (await p.tickets.get(id)).revision,
      ...(runs && { acceptance: { runs } }),
    });
  await assert.rejects(accept([1]), /approved/i);
  await assert.rejects(accept(), /verified reports/i);
  await reviewReport(p, id, 1, false, "Missing Safari.");
  await assert.rejects(accept([1]), /approved/i);
  const second = await p.tickets.send(id, { kind: "start", title: "Both" }, "Verify both.");
  assert.notEqual(second.conversationId, first.conversationId);
  await waitFor(() => isProjectQuiet(p), "second report");
  await reviewReport(p, id, 2);
  const ticket = await p.tickets.get(id);
  assert.equal(ticket.status, "review");
  assert.equal(ticket.todos[0]?.done, false);
  assert.equal((await p.tickets.result(id, 1)).text, "Edge only.");
  assert.equal((await p.tickets.result(id, 2)).text, "Edge and Safari.");
  await assert.rejects(accept([1, 2]), /approved/i);
  await p.tickets.update(id, { check: ["t1"] });
  assert.deepEqual((await accept([2])).acceptance?.runs, [2]);
});

test("the Router accepts the work, not the last report, and can revisit an earlier acceptance after reopening", async (t) => {
  const storage = new MemoryStorage();
  storage.close = async () => {};
  let ticketId = "";
  let revision = 0;
  const tools: string[] = [];
  const f = await openTestProject({
    storage,
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult") {
        tools.push(text);
        return reply("Noted.");
      }
      if (text === "Accept." || text === "Inspect." || text === "List.") {
        const action = text === "Accept." ? "accept" : text === "Inspect." ? "read" : "list";
        return reply(
          [
            call("ticket", {
              action,
              ...(action !== "list" && { ticketId }),
              ...(action === "accept" && {
                expectedRevision: revision,
                reports: ["R-00001"],
                conclusion: "Checked the final copy.",
              }),
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return reply(
        text.endsWith("Copy.")
          ? "Edited copy."
          : text.endsWith("Layout.")
            ? "Layout notes."
            : "Noted.",
      );
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Publish", prompt: "Copy." });
  ticketId = a.id;
  await p.tickets.send(ticketId, { kind: "start", title: "Compare layout" }, "Layout.");
  await waitFor(() => isProjectQuiet(p), "both reports");
  const pending = await p.inbox.create({
    kind: "review",
    summary: "Approve?",
    ticketId,
    reportRun: 2,
  });
  await p.inbox.answer(pending.id, { response: "That is fine." });
  await waitFor(() => isProjectQuiet(p), "the user reply");
  await reviewReport(p, ticketId, 1);
  const before = await p.snapshot();
  assert.equal(before.tickets[0]?.status, "review");
  assert.equal(before.tickets[0]?.acceptance, undefined);
  revision = (await p.tickets.get(ticketId)).revision;
  async function ask(text: string) {
    await p.router.send(text);
    await waitFor(() => isProjectQuiet(p), `Router ${text}`);
    return tools.at(-1) ?? "";
  }
  await ask("Accept.");
  const first = await p.tickets.get(ticketId);
  assert.equal(first.status, "done", tools.at(-1));
  assert.deepEqual(first.acceptance, {
    revision: first.revision,
    by: "router",
    at: first.updatedAt,
    specVersion: 1,
    runs: [1],
    conclusion: "Checked the final copy.",
  });
  assert.equal((await p.tickets.result(ticketId, 2)).text, "Layout notes.");
  await assert.rejects(p.tickets.update(ticketId, { body: "Different work." }), /[Rr]eopen/);
  const inspection = await ask("Inspect.");
  assert.match(inspection, /Accepted by router.*spec v1.*R-00001.*Checked the final copy/i);
  assert.doesNotMatch(inspection, /Layout notes\./);
  assert.match(await ask("List."), /accepted.*R-00001/i);
  const events = (await p.tickets.events(ticketId)).events.filter((e) => e.seq > before.seq);
  assert.deepEqual(events.reduce(applyEvent, before).tickets, (await p.snapshot()).tickets);
  await assert.rejects(
    p.tickets.send(ticketId, { kind: "start", title: "Too soon" }, "Verify."),
    /[Rr]eopen/,
  );
  await assert.rejects(
    p.tickets.update(ticketId, { status: "draft", expectedRevision: revision }),
    { code: "revision_conflict" },
  );
  const draft = await p.tickets.update(ticketId, {
    status: "draft",
    expectedRevision: first.revision,
  });
  assert.equal(draft.status, "draft");
  assert.equal(draft.acceptance, undefined);
  assert.equal(draft.workers.length, 2);
  assert.equal(draft.closedThrough, 2);
  await p.tickets.update(ticketId, { body: "Check the revised layout." });
  const { ticket: reopened } = await p.tickets.send(
    ticketId,
    { kind: "start", title: "Recheck" },
    "Verify again.",
  );
  assert.equal(reopened.acceptance, undefined);
  await waitFor(() => isProjectQuiet(p), "third report");
  await reviewReport(p, ticketId, 3);
  const current = await p.tickets.update(ticketId, { body: "Add another check." });
  assert.equal(current.specVersion, 3);
  const opening = await routerOpening(p.harness, BACKGROUND_CONTEXT);
  assert.match(opening, /spec v2.*current v3/);
  assert.doesNotMatch(opening, /R-0000[12]/);
  assert.match(opening, /R-00003/);
  const reopenedView = await ask("Inspect.");
  assert.match(reopenedView, /Previous acceptance.*R-00001.*Checked the final copy/i);
  assert.match(reopenedView, /R-00001.*\[history\]/);
  assert.doesNotMatch(reopenedView, /R-00003.*\[history\]/);
  const accept = (runs: number[], rechecked?: boolean) =>
    p.tickets.update(ticketId, {
      status: "done",
      expectedRevision: current.revision,
      acceptance: { runs, rechecked },
    });
  await assert.rejects(accept([1], true), /since|reopen/i);
  await assert.rejects(accept([3]), /recheck/i);
  await assert.rejects(accept([3], false), /recheck/i);
  const second = await accept([1, 3], true);
  assert.equal(second.acceptance?.by, "user");
  assert.equal(second.acceptance?.specVersion, current.specVersion);
  assert.deepEqual(second.acceptance?.runs, [1, 3]);
  await p.harness.commit(async (tx) => {
    await appendEvents(
      tx,
      Array.from({ length: 1002 }, () => ({ type: "ticket.seen" as const, ticketId, data: {} })),
    );
  }, BACKGROUND_CONTEXT);
  assert.ok(!(await p.tickets.events(ticketId)).events.some((e) => e.type === "ticket.status"));
  await p.close();
  const restored = await openProject(storage, {
    projectId: "test-project",
    config: f.config,
    models: () => f.models,
  });
  try {
    const tickets = restored.tickets;
    assert.deepEqual((await tickets.get(ticketId)).acceptance, second.acceptance);
    assert.deepEqual(await tickets.acceptances(ticketId), {
      acceptances: [second.acceptance, first.acceptance],
      more: false,
    });
    assert.equal((await tickets.result(ticketId, 1)).text, "Edited copy.");
    await tickets.delete(ticketId);
    await assert.rejects(tickets.acceptances(ticketId), { code: "ticket_not_found" });
  } finally {
    await restored.close();
  }
});

test("completion checks the exact revision and readable evidence before touching Inbox or history", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Delivered.")) });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await startTicket(p, { title: "Scope", prompt: "Work." });
  await waitFor(() => isProjectQuiet(p), "first");
  const pending = await p.inbox.create({ kind: "review", ticketId: id, summary: "Review." });
  await reviewReport(p, id, 1);
  const before = await p.tickets.get(id);
  const done = { status: "done", expectedRevision: before.revision } as const;
  const close = { ...done, acceptance: { runs: [1] } };
  const invalid = [
    { status: "done", acceptance: { runs: [1] } },
    done,
    { acceptance: { runs: [1] } },
    { ...close, body: "Change and accept." },
    { ...done, acceptance: { runs: [] } },
    { ...done, acceptance: { runs: [1, 1] } },
    { ...done, acceptance: { runs: [99] } },
    { ...done, acceptance: { runs: [1], conclusion: "x".repeat(501) } },
  ];
  for (const input of invalid)
    await assert.rejects(p.tickets.update(id, input as UpdateTicketRequest), {
      code: "invalid_message",
    });
  assert.deepEqual(await p.tickets.get(id), before);
  await p.tickets.send(id, { kind: "start", title: "Revision" }, "Another run.");
  await waitFor(() => isProjectQuiet(p), "second");
  await assert.rejects(p.tickets.update(id, close), { code: "revision_conflict" });
  await reviewReport(p, id, 2);
  const current = await p.tickets.get(id);
  await p.harness.commit(async (tx) => {
    const ref = (await tx.doc(TicketResultsDoc, id, null)).results[0]?.entryRef;
    assert.ok(ref);
    ref.entryId = Number.MAX_SAFE_INTEGER;
  }, BACKGROUND_CONTEXT);
  const finish = (runs: number[]) =>
    p.tickets.update(id, { ...done, expectedRevision: current.revision, acceptance: { runs } });
  await assert.rejects(finish([1, 2]), /unavailable/);
  assert.equal((await p.inbox.list()).find((i) => i.id === pending.id)?.status, "pending");
  assert.deepEqual((await p.tickets.acceptances(id)).acceptances, []);
  const [accepted] = await Promise.all([finish([2]), finish([2])]);
  assert.deepEqual(accepted.acceptance?.runs, [2]);
  assert.equal((await p.tickets.acceptances(id)).acceptances.length, 1);
  assert.equal((await p.inbox.list()).find((i) => i.id === pending.id)?.status, "dismissed");
  await assert.rejects(p.tickets.update(id, { ...close, expectedRevision: current.revision }), {
    code: "revision_conflict",
  });
});

test("an old delivery cannot hide a failure after reopening or get accepted again alone", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      return ctx.messages.some((m) => messageText(m).endsWith("Retry."))
        ? reply("Incomplete.", { stopReason: "length" })
        : reply("Ready.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await startTicket(p, { title: "Check both platforms", prompt: "First check." });
  await waitFor(() => isProjectQuiet(p), "initial delivery");
  await reviewReport(p, id, 1);
  const first = await p.tickets.update(id, {
    status: "done",
    expectedRevision: (await p.tickets.get(id)).revision,
    acceptance: { runs: [1] },
  });
  await p.tickets.update(id, { status: "draft", expectedRevision: first.revision });
  await p.tickets.send(id, { kind: "start", title: "Second platform" }, "Retry.");
  await waitFor(() => isProjectQuiet(p), "failed new work");
  const failed = await p.tickets.get(id);
  assert.equal((await p.tickets.result(id, 2)).outcome, "failed");
  assert.equal(failed.status, "failed");
  assert.equal((await p.snapshot()).tickets[0]?.status, "failed");
  await assert.rejects(
    p.tickets.update(id, {
      status: "done",
      expectedRevision: failed.revision,
      acceptance: { runs: [1] },
    }),
    /since reopening/,
  );
  const closed = await p.tickets.update(id, { status: "done", expectedRevision: failed.revision });
  assert.equal(closed.acceptance, undefined);
  assert.deepEqual((await p.tickets.acceptances(id)).acceptances, [first.acceptance]);
});

test("manual completion records no acceptance; blocked, failed and stopped runs are not deliveries", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Block."))
        return reply([call("ticket", { action: "outcome", value: "blocked" })], {
          stopReason: "toolUse",
        });
      if (ctx.messages.some((m) => messageText(m).endsWith("Fail.")))
        return reply("Partial.", { stopReason: "length" });
      return reply("Cannot finish.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const draft = await p.tickets.create({ title: "No deliverable" });
  const close = async () =>
    p.tickets.update(draft.id, {
      status: "done",
      expectedRevision: (await p.tickets.get(draft.id)).revision,
    });
  const manual = await close();
  assert.equal(manual.acceptance, undefined);
  await p.tickets.update(draft.id, { status: "draft", expectedRevision: manual.revision });
  await p.tickets.send(draft.id, { kind: "start", title: "Investigate" }, "Block.");
  await p.tickets.send(draft.id, { kind: "start", title: "Compare" }, "Fail.");
  await waitFor(() => isProjectQuiet(p), "blocked and failed");
  f.config.update((config) => ({ ...config, limits: { ...config.limits, maxActiveWorkers: 0 } }));
  await p.configApplied();
  const third = await p.tickets.send(draft.id, { kind: "start", title: "Queued" }, "Wait.");
  const ticket = await p.tickets.update(draft.id, {
    status: "stopped",
    conversationId: third.conversationId,
    run: third.run,
  });
  assert.deepEqual(
    (await p.tickets.results(ticket.id)).results.map((r) => r.outcome),
    ["stopped", "failed", "blocked"],
  );
  for (const run of [1, 2, 3])
    await assert.rejects(
      p.tickets.update(ticket.id, {
        status: "done",
        expectedRevision: ticket.revision,
        acceptance: { runs: [run] },
      }),
      /not a delivery|review report/i,
    );
  const closed = await close();
  assert.equal(closed.status, "done");
  assert.equal(closed.acceptance, undefined);
  assert.deepEqual((await p.tickets.acceptances(ticket.id)).acceptances, []);
});
