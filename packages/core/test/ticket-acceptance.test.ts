import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  applyProjectChange,
  type ProjectChange,
  type TicketId,
  TodoId,
  type UpdateTicketRequest,
  WorkerId,
} from "@eevee/protocol";
import { appendEvents } from "../src/events.ts";
import { routerOpening } from "../src/router-opening.ts";
import { saveReportInTx, TicketResultsDoc } from "../src/ticket-results.ts";
import { requireTicketInTx } from "../src/ticket-store.ts";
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
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("only a saved report can support acceptance, and unfinished Workers must be saved or stopped first", async (t) => {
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
  const { id } = await routerCreateTicket(p, {
    title: "Input",
    todos: [{ text: "Check both browsers" }],
  });
  const edge = await routerSendTicket(p, id, { kind: "start", title: "Edge" }, "Verify Edge.");
  await waitFor(() => isProjectQuiet(p), "Edge report");
  const accept = async (reportWorkers: WorkerId[], conclusion?: string) =>
    routerUpdateTicket(p, id, {
      status: "done",
      expectedRevision: (await p.tickets.get(id)).revision,
      acceptance: { reportWorkers, ...(conclusion !== undefined && { conclusion }) },
    });
  const edgePending = await p.tickets.result(id, edge.workerId);
  assert.equal(edgePending.outcome, "review");
  assert.equal(edgePending.text, "Edge only.");
  assert.equal(edgePending.description, undefined);
  await assert.rejects(accept([edge.workerId]), { code: "ticket_busy" });
  await assert.rejects(accept([], "Router summary while Edge still waits"), {
    code: "ticket_busy",
  });

  const afterStop = await p.tickets.stop(id, { status: "stopped", workerId: edge.workerId });
  assert.ok(afterStop.status !== "done" && afterStop.status !== "stopped");
  const stoppedEdge = await p.tickets.result(id, edge.workerId);
  assert.equal(stoppedEdge.outcome, "stopped");
  assert.equal(stoppedEdge.text, undefined);
  assert.equal(stoppedEdge.entryRef, undefined);
  assert.equal(stoppedEdge.description, undefined);
  await assert.rejects(accept([edge.workerId]), {
    code: "invalid_request",
    message: /not a delivery.*saved report/i,
  });

  const both = await routerSendTicket(p, id, { kind: "start", title: "Both" }, "Verify both.");
  await waitFor(() => isProjectQuiet(p), "second report");
  await assert.rejects(accept([both.workerId]), { code: "ticket_busy" });
  await saveReport(p, id, both.workerId, "Safari verified.");
  const ticket = await p.tickets.get(id);
  assert.equal(ticket.status, "review");
  assert.equal(ticket.todos[0]?.done, false);
  const bothSaved = await p.tickets.result(id, both.workerId);
  assert.equal(bothSaved.outcome, "review");
  assert.equal(bothSaved.text, "Edge and Safari.");
  assert.equal(bothSaved.description, "Safari verified.");
  assert.equal(bothSaved.workerId, both.workerId);
  const bothWorker = ticket.workers.find((worker) => worker.id === both.workerId);
  assert.equal(bothWorker?.status, "reported");
  assert.equal(bothWorker?.replySummary, "Safari verified.");
  assert.equal(bothWorker?.replySpecVersion, 1);
  assert.deepEqual(
    (await p.tickets.results(id, { reportsOnly: true })).results.map((r) => r.workerId),
    [both.workerId],
  );
  await routerUpdateTicket(p, id, { check: [TodoId.from(1)] });
  const done = await accept([both.workerId]);
  assert.equal(done.status, "done");
  assert.deepEqual(done.acceptance?.reportWorkers, [both.workerId]);
});

test("worker send continues one assignment until report save and stale reply references cannot be saved", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Add evidence.")) return reply("Second draft with evidence.");
      if (text.endsWith("Check.")) return reply("First draft.");
      return reply("Acknowledged.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Draft", prompt: "Check." });
  await waitFor(() => isProjectQuiet(p), "first draft");
  const first = await p.tickets.result(id, workerId);
  assert.equal(first.text, "First draft.");
  assert.ok(first.entryRef);
  assert.equal(first.description, undefined);

  const sent = await routerSendTicket(p, id, { kind: "send", workerId }, "Add evidence.");
  assert.equal(sent.workerId, workerId);
  assert.equal(sent.ticket.workers.length, 1);
  assert.equal(sent.reported, undefined);
  await waitFor(
    async () =>
      (await p.tickets.results(id)).results.some(
        (row) => row.workerId === workerId && row.preview === "Second draft with evidence.",
      ),
    "second draft",
  );
  await waitFor(
    async () => (await p.tickets.get(id)).workers[0]?.status === "review",
    "second review",
  );
  const second = await p.tickets.result(id, workerId);
  assert.equal(second.outcome, "review");
  assert.equal(second.description, undefined);
  assert.ok(second.entryRef && second.entryRef.entryId !== first.entryRef.entryId);
  const midWorker = (await p.tickets.get(id)).workers[0];
  assert.equal(midWorker?.status, "review");
  assert.equal(midWorker?.replySummary, "Second draft with evidence.");
  assert.equal(midWorker?.replySpecVersion, 1);

  await assert.rejects(
    p.harness.commit(async (tx) => {
      const ticket = await requireTicketInTx(tx, id);
      const worker = ticket.workers[0];
      assert.ok(worker);
      await saveReportInTx(tx, ticket, worker, first.entryRef?.entryId ?? 0, "Stale ref");
    }, BACKGROUND_CONTEXT),
    /Reply unavailable or superseded/,
  );
  await saveReport(p, id, workerId, "**Second** summary");
  const reported = (await p.tickets.get(id)).workers[0];
  assert.equal(reported?.status, "reported");
  assert.equal(reported?.replySummary, "Second summary");
  assert.equal(reported?.replySpecVersion, 1);
  const savedResult = await p.tickets.result(id, workerId);
  assert.deepEqual(savedResult, { ...second, description: "**Second** summary" });

  const late = await routerSendTicket(p, id, { kind: "send", workerId }, "Too late.");
  assert.equal(late.reported, true);
  assert.equal(late.workerId, workerId);
  await p.settled();
  assert.equal((await p.tickets.get(id)).workers.length, 1);
  assert.equal((await p.tickets.result(id, workerId)).text, "Second draft with evidence.");
  await assert.rejects(p.tickets.stop(id, { status: "stopped", workerId }), {
    code: "worker_not_running",
  });
});

test("Router accepts its own delivery via a non-empty conclusion and reportWorkers omitted on the tool", async (t) => {
  let revision = 0;
  const toolResults: { text: string; error: boolean }[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult") {
        if (last.toolName === "ticket") toolResults.push({ text, error: last.isError === true });
        return reply("Noted.");
      }
      if (text === "Blank self delivery.")
        return reply(
          [
            call("ticket", {
              action: "accept",
              ticketId: "t-1",
              expectedRevision: revision,
              conclusion: "   ",
            }),
          ],
          { stopReason: "toolUse" },
        );
      if (text === "Self delivery.")
        return reply(
          [
            call("ticket", {
              action: "accept",
              ticketId: "t-1",
              expectedRevision: revision,
              conclusion: "Verified Safari manually and ran the suite.",
            }),
          ],
          { stopReason: "toolUse" },
        );
      return reply(text.endsWith("Partial.") ? "Partial findings." : "Acknowledged.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Self delivery", prompt: "Partial." });
  await waitFor(() => isProjectQuiet(p), "partial reply");
  const stopped = await p.tickets.stop(id, { status: "stopped", workerId });
  assert.ok(stopped.status !== "done" && stopped.status !== "stopped");
  assert.deepEqual((await p.tickets.results(id, { reportsOnly: true })).results, []);

  revision = (await p.tickets.get(id)).revision;
  await p.router.send("Blank self delivery.");
  await waitFor(() => toolResults.length === 1 && isProjectQuiet(p), "blank rejection");
  assert.equal(toolResults[0]?.error, true);
  assert.match(toolResults[0]?.text ?? "", /Describe what you completed|saved report/i);
  assert.notEqual((await p.tickets.get(id)).status, "done");

  revision = (await p.tickets.get(id)).revision;
  await p.router.send("Self delivery.");
  await waitFor(() => toolResults.length === 2 && isProjectQuiet(p), "self delivery");
  assert.equal(toolResults[1]?.error, false, toolResults[1]?.text);
  assert.match(toolResults[1]?.text ?? "", new RegExp(`Delivery: eevee:${id}/delivery/\\d+`));
  const done = await p.tickets.get(id);
  assert.equal(done.status, "done");
  assert.deepEqual(done.acceptance?.reportWorkers, []);
  assert.equal(done.acceptance?.conclusion, "Verified Safari manually and ran the suite.");
  assert.deepEqual(
    await routerUpdateTicket(p, id, {
      status: "done",
      expectedRevision: revision,
      acceptance: { reportWorkers: [], conclusion: "Verified Safari manually and ran the suite." },
    }),
    done,
  );
});

test("the Router accepts the work, not the last report, and can revisit an earlier acceptance after reopening", async (t) => {
  let ticketId: TicketId;
  let revision = 0;
  let firstWorker = WorkerId.from(1);
  const tools: string[] = [];
  const figure = {
    title: "Figure 6",
    path: "paper.md",
    line: 23,
    detail: "Differs from source",
    workerId: firstWorker,
  };
  const f = await openTestProject({
    setup: (dir) => writeFile(join(dir, "paper.md"), "Figure 6\n"),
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
                reportWorkers: [firstWorker],
                conclusion: "Checked the final copy.",
                artifacts: [figure],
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
  firstWorker = a.workerId;
  figure.workerId = a.workerId;
  const layout = await routerSendTicket(
    p,
    ticketId,
    { kind: "start", title: "Compare layout" },
    "Layout.",
  );
  await waitFor(() => isProjectQuiet(p), "both reports");
  const pending = await p.questions.create({
    items: [{ question: "Approve?" }],
    ticketId,
  });
  await p.questions.answer(pending.id, { answers: ["That is fine."] });
  await waitFor(() => isProjectQuiet(p), "the user reply");
  await saveReport(p, ticketId, a.workerId);
  await assert.rejects(
    routerUpdateTicket(p, ticketId, {
      status: "done",
      expectedRevision: (await p.tickets.get(ticketId)).revision,
      acceptance: { reportWorkers: [a.workerId] },
    }),
    { code: "ticket_busy" },
  );
  await saveReport(p, ticketId, layout.workerId, "Layout summary");
  await p.settled();
  const changes: ProjectChange[] = [];
  const unsubscribe = p.subscribeEvents({ change: (change) => changes.push(change) });
  t.after(unsubscribe);
  const before = await p.snapshot();
  const beforeEventCount = (await p.tickets.events(ticketId)).events.length;
  assert.equal(before.tickets[0]?.status, "review");
  revision = (await p.tickets.get(ticketId)).revision;
  async function ask(text: string) {
    await p.router.send(text);
    await waitFor(() => isProjectQuiet(p), `Router ${text}`);
    return tools.at(-1) ?? "";
  }
  const message = await ask("Accept.");
  const first = await p.tickets.get(ticketId);
  assert.equal(first.status, "done", tools.at(-1));
  const artifact = first.acceptance?.artifacts?.[0];
  assert.ok(artifact);
  const link = `eevee:${ticketId}/delivery/${first.revision}/item/1`;
  assert.ok(message.includes(link));
  assert.deepEqual(first.acceptance, {
    artifacts: [{ ...figure, workspace: f.dir }],
    revision: first.revision,
    by: "router",
    at: first.updatedAt,
    specVersion: 1,
    reportWorkers: [a.workerId],
    conclusion: "Checked the final copy.",
  });
  assert.equal((await p.tickets.result(ticketId, layout.workerId)).text, "Layout notes.");
  await assert.rejects(routerUpdateTicket(p, ticketId, { body: "Different work." }), /[Rr]eopen/);
  const inspection = await ask("Inspect.");
  assert.ok(inspection.includes("Accepted by router"));
  assert.ok(inspection.includes(a.workerId));
  assert.ok(inspection.includes("Checked the final copy."));
  assert.doesNotMatch(inspection, /Layout notes\./);
  assert.match(await ask("List."), new RegExp(`accepted.*${a.workerId}`, "i"));
  await p.settled();
  const after = await p.snapshot();
  await waitFor(() => (changes.at(-1)?.seq ?? before.seq) >= after.seq, "acceptance changes");
  unsubscribe();
  const applied = changes.filter((change) => change.seq > before.seq && change.seq <= after.seq);
  let expectedSeq = before.seq;
  for (const change of applied) {
    assert.equal(change.previousSeq, expectedSeq);
    expectedSeq = change.seq;
  }
  assert.equal(expectedSeq, after.seq);
  assert.deepEqual(applied.reduce(applyProjectChange, before).tickets, after.tickets);
  const acceptanceEvents = (await p.tickets.events(ticketId)).events.slice(beforeEventCount);
  assert.ok(
    acceptanceEvents.some(
      (event) =>
        event.type === "ticket.status" &&
        event.data.to === "done" &&
        event.data.acceptance?.revision === first.revision,
    ),
  );
  await assert.rejects(
    routerSendTicket(p, ticketId, { kind: "start", title: "Too soon" }, "Verify."),
    /[Rr]eopen/,
  );
  await assert.rejects(
    routerUpdateTicket(p, ticketId, { status: "draft", expectedRevision: revision }),
    { code: "revision_conflict" },
  );
  const draft = await routerUpdateTicket(p, ticketId, {
    status: "draft",
    expectedRevision: first.revision,
  });
  assert.equal(draft.acceptance, undefined);
  assert.equal(draft.workers.length, 2);
  assert.equal(draft.closedThrough, 2);
  await routerUpdateTicket(p, ticketId, { body: "Check the revised layout." });
  const third = await routerSendTicket(
    p,
    ticketId,
    { kind: "start", title: "Recheck" },
    "Verify again.",
  );
  await waitFor(() => isProjectQuiet(p), "third report");
  await saveReport(p, ticketId, third.workerId);
  const current = await routerUpdateTicket(p, ticketId, { body: "Add another check." });
  assert.equal(current.specVersion, 3);
  const opening = await routerOpening(p.harness, BACKGROUND_CONTEXT);
  assert.match(opening, /spec v2.*current v3/);
  assert.ok(!opening.includes(a.workerId));
  assert.ok(!opening.includes(layout.workerId));
  assert.ok(opening.includes(third.workerId));
  const reopenedView = await ask("Inspect.");
  assert.ok(reopenedView.includes(link));
  assert.ok(reopenedView.includes("Previous acceptance"));
  assert.ok(reopenedView.includes(a.workerId));
  assert.match(reopenedView, new RegExp(`${a.workerId}/report.*\\[history\\]`));
  assert.doesNotMatch(reopenedView, new RegExp(`${third.workerId}/report.*\\[history\\]`));
  const accept = (reportWorkers: WorkerId[], rechecked?: boolean) =>
    routerUpdateTicket(p, ticketId, {
      status: "done",
      expectedRevision: current.revision,
      acceptance: { reportWorkers, rechecked },
    });
  await assert.rejects(accept([a.workerId], true), /since|reopen/i);
  await assert.rejects(accept([third.workerId]), /recheck/i);
  await assert.rejects(accept([third.workerId], false), /recheck/i);
  const second = await accept([a.workerId, third.workerId], true);
  assert.equal(second.acceptance?.by, "router");
  assert.equal(second.acceptance?.specVersion, current.specVersion);
  assert.deepEqual(second.acceptance?.reportWorkers, [a.workerId, third.workerId]);
  await p.harness.commit(async (tx) => {
    await appendEvents(
      tx,
      Array.from({ length: 1002 }, () => ({ type: "ticket.seen" as const, ticketId, data: {} })),
    );
  }, BACKGROUND_CONTEXT);
  assert.ok(!(await p.tickets.events(ticketId)).events.some((e) => e.type === "ticket.status"));
  const restored = await f.restart();
  const tickets = restored.tickets;
  assert.deepEqual((await tickets.get(ticketId)).acceptance, second.acceptance);
  assert.deepEqual(
    (await tickets.acceptances(ticketId, { before: first.revision + 1, limit: 1 })).acceptances[0]
      ?.artifacts,
    [artifact],
  );
  assert.deepEqual(await tickets.acceptances(ticketId), {
    acceptances: [second.acceptance, first.acceptance],
    more: false,
  });
  assert.equal((await tickets.result(ticketId, a.workerId)).text, "Edited copy.");
  await tickets.delete(ticketId);
  await assert.rejects(tickets.acceptances(ticketId), { code: "ticket_not_found" });
});

test("completion checks the exact revision and readable evidence before touching questions or history", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Delivered.")) });
  t.after(() => f.close());
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Scope", prompt: "Work." });
  await waitFor(() => isProjectQuiet(p), "first");
  const pending = await p.questions.create({ ticketId: id, items: [{ question: "Review?" }] });
  await saveReport(p, id, workerId);
  const before = await p.tickets.get(id);
  const done = { status: "done", expectedRevision: before.revision } as const;
  const close = { ...done, acceptance: { reportWorkers: [workerId] } };
  const invalid = [
    { status: "done", acceptance: { reportWorkers: [workerId] } },
    done,
    { acceptance: { reportWorkers: [workerId] } },
    { ...close, body: "Change and accept." },
    { ...done, acceptance: { reportWorkers: [] } },
    { ...done, acceptance: { reportWorkers: [workerId, workerId] } },
    ...[
      [{ title: "Link", href: "javascript:void(0)" }],
      [{ title: "Bad URL", href: "https://:" }],
      [{ title: "Other report", workerId: "w-999" }],
      [{ title: "Line only", line: 42 }],
      [{ title: "Same" }, { title: "Same" }],
    ].map((artifacts) => ({ ...done, acceptance: { reportWorkers: [workerId], artifacts } })),
    { ...done, acceptance: { reportWorkers: ["w-999"] } },
    { ...done, acceptance: { reportWorkers: [workerId], conclusion: "x".repeat(501) } },
  ];
  for (const input of invalid)
    await assert.rejects(routerUpdateTicket(p, id, input as UpdateTicketRequest), {
      code: "invalid_request",
    });
  assert.deepEqual(await p.tickets.get(id), before);
  const second = await routerSendTicket(
    p,
    id,
    { kind: "start", title: "Revision" },
    "Another run.",
  );
  await waitFor(() => isProjectQuiet(p), "second");
  await assert.rejects(routerUpdateTicket(p, id, close), { code: "revision_conflict" });
  await saveReport(p, id, second.workerId);
  const current = await p.tickets.get(id);
  await p.harness.commit(async (tx) => {
    const ref = (await tx.doc(TicketResultsDoc, id, null)).results[0]?.entryRef;
    assert.ok(ref);
    ref.entryId = Number.MAX_SAFE_INTEGER;
  }, BACKGROUND_CONTEXT);
  const finish = (reportWorkers: WorkerId[]) =>
    routerUpdateTicket(p, id, {
      ...done,
      expectedRevision: current.revision,
      acceptance: { reportWorkers },
    });
  await assert.rejects(finish([workerId, second.workerId]), /unavailable/);
  assert.equal((await p.questions.list()).find((i) => i.id === pending.id)?.status, "pending");
  assert.deepEqual((await p.tickets.acceptances(id)).acceptances, []);
  const [accepted] = await Promise.all([finish([second.workerId]), finish([second.workerId])]);
  assert.deepEqual(accepted.acceptance?.reportWorkers, [second.workerId]);
  assert.equal((await p.tickets.acceptances(id)).acceptances.length, 1);
  const withdrawn = (await p.questions.list()).find((i) => i.id === pending.id);
  assert.equal(withdrawn?.status, "withdrawn");
  assert.equal(withdrawn?.answers, undefined);
  await assert.rejects(
    routerUpdateTicket(p, id, { ...close, expectedRevision: current.revision }),
    {
      code: "revision_conflict",
    },
  );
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
  const { id, workerId } = await startTicket(p, {
    title: "Check both platforms",
    prompt: "First check.",
  });
  await waitFor(() => isProjectQuiet(p), "initial delivery");
  await saveReport(p, id, workerId);
  const first = await routerUpdateTicket(p, id, {
    status: "done",
    expectedRevision: (await p.tickets.get(id)).revision,
    acceptance: { reportWorkers: [workerId] },
  });
  await routerUpdateTicket(p, id, { status: "draft", expectedRevision: first.revision });
  const retry = await routerSendTicket(
    p,
    id,
    { kind: "start", title: "Second platform" },
    "Retry.",
  );
  await waitFor(() => isProjectQuiet(p), "failed new work");
  const failed = await p.tickets.get(id);
  assert.equal((await p.tickets.result(id, retry.workerId)).outcome, "failed");
  assert.equal(failed.status, "failed");
  await assert.rejects(
    routerUpdateTicket(p, id, {
      status: "done",
      expectedRevision: failed.revision,
      acceptance: { reportWorkers: [workerId] },
    }),
    /since reopening/,
  );
  await assert.rejects(
    routerUpdateTicket(p, id, {
      status: "done",
      expectedRevision: failed.revision,
    } as UpdateTicketRequest),
    { code: "invalid_request" },
  );
  assert.equal((await p.tickets.get(id)).status, "failed");
  assert.deepEqual((await p.tickets.acceptances(id)).acceptances, [first.acceptance]);
});

test("completion without verified reports is rejected; blocked, failed and stopped runs are not deliveries", async (t) => {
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
  const draft = await routerCreateTicket(p, { title: "No deliverable" });
  const close = async () =>
    routerUpdateTicket(p, draft.id, {
      status: "done",
      expectedRevision: (await p.tickets.get(draft.id)).revision,
    } as UpdateTicketRequest);
  await assert.rejects(close(), { code: "invalid_request" });
  assert.equal((await p.tickets.get(draft.id)).status, "draft");
  const first = await routerSendTicket(
    p,
    draft.id,
    { kind: "start", title: "Investigate" },
    "Block.",
  );
  const second = await routerSendTicket(p, draft.id, { kind: "start", title: "Compare" }, "Fail.");
  await waitFor(() => isProjectQuiet(p), "blocked and failed");
  f.config.update((config) => ({ ...config, limits: { ...config.limits, maxActiveWorkers: 0 } }));
  await p.configApplied();
  const third = await routerSendTicket(p, draft.id, { kind: "start", title: "Queued" }, "Wait.");
  const ticket = await p.tickets.stop(draft.id, {
    status: "stopped",
    workerId: third.workerId,
  });
  assert.equal(ticket.status, "blocked");
  assert.deepEqual(
    (await p.tickets.results(ticket.id)).results.map((r) => r.outcome),
    ["stopped", "failed", "blocked"],
  );
  const afterFirstStop = await p.tickets.stop(ticket.id, {
    status: "stopped",
    workerId: first.workerId,
  });
  assert.ok(afterFirstStop.status !== "done" && afterFirstStop.status !== "stopped");
  const settledTicket = await p.tickets.get(ticket.id);
  for (const workerId of [first.workerId, second.workerId, third.workerId])
    await assert.rejects(
      routerUpdateTicket(p, ticket.id, {
        status: "done",
        expectedRevision: settledTicket.revision,
        acceptance: { reportWorkers: [workerId] },
      }),
      /not a delivery.*saved report/i,
    );
  await assert.rejects(close(), { code: "invalid_request" });
  await assert.rejects(
    routerUpdateTicket(p, ticket.id, {
      status: "done",
      expectedRevision: settledTicket.revision,
      acceptance: { reportWorkers: [], conclusion: " \n " },
    }),
    { code: "invalid_request" },
  );
  assert.equal((await p.tickets.get(ticket.id)).status, settledTicket.status);
  assert.deepEqual((await p.tickets.acceptances(ticket.id)).acceptances, []);
});

test("the Router reads an earlier acceptance and one delivered item by revision", async (t) => {
  let ticketId: TicketId;
  const reads: string[] = [];
  const figure = {
    title: "Figure 6",
    path: "paper.md",
    line: 23,
    detail: "Differs from source",
    workerId: WorkerId.from(1),
  };
  const table = { title: "Table 2", href: "https://example.com/table-2" };
  const f = await openTestProject({
    setup: (dir) => writeFile(join(dir, "paper.md"), "Figure 6\n"),
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult") {
        reads.push(text);
        return reply("Noted.");
      }
      if (text.startsWith("Read ")) {
        const args = JSON.parse(text.slice("Read ".length));
        return reply([call("ticket", { action: "read", ticketId, ...args })], {
          stopReason: "toolUse",
        });
      }
      return reply(text.endsWith("Copy.") ? "Figure 6 uses the old source." : "Rechecked.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const initial = await startTicket(p, { title: "Publish", prompt: "Copy." });
  ticketId = initial.id;
  figure.workerId = initial.workerId;
  await waitFor(() => isProjectQuiet(p), "first report");
  await saveReport(p, ticketId, initial.workerId, "Found the stale figure.");
  const revisions: number[] = [];
  const passes = [
    {
      workerId: initial.workerId,
      conclusion: "Checked the final copy.",
      artifacts: [figure, table],
    },
    { conclusion: "Second pass.", artifacts: [] },
    { conclusion: "Third pass.", artifacts: [] },
  ];
  for (const [index, pass] of passes.entries()) {
    let workerId: WorkerId;
    if (index === 0) {
      workerId = initial.workerId;
    } else {
      const sent = await routerSendTicket(
        p,
        ticketId,
        { kind: "start", title: `Pass ${index + 1}` },
        "Again.",
      );
      workerId = sent.workerId;
      await waitFor(() => isProjectQuiet(p), `report ${index + 1}`);
      await saveReport(p, ticketId, workerId);
    }
    const done = await routerUpdateTicket(p, ticketId, {
      status: "done",
      expectedRevision: (await p.tickets.get(ticketId)).revision,
      acceptance: {
        reportWorkers: [workerId],
        conclusion: pass.conclusion,
        ...(pass.artifacts.length && { artifacts: [...pass.artifacts] }),
      },
    });
    revisions.push(done.revision);
    if (index < 2)
      await routerUpdateTicket(p, ticketId, { status: "draft", expectedRevision: done.revision });
  }
  const [first] = revisions;
  assert.ok(first !== undefined);
  async function read(args: object) {
    await p.router.send(`Read ${JSON.stringify(args)}`);
    await waitFor(() => isProjectQuiet(p), "ticket read");
    return reads.at(-1) ?? "";
  }

  const overview = await read({});
  assert.match(overview, new RegExp(`Earlier acceptances: eevee:${ticketId}/delivery/${first}\\b`));

  const delivery = await read({ revision: first });
  assert.match(delivery, new RegExp(`eevee:${ticketId}/delivery/${first}\\b.*superseded`, "i"));
  assert.match(delivery, /Conclusion: Checked the final copy\./);
  assert.ok(delivery.includes(`paper.md:23 in ${f.dir}`), delivery);
  assert.match(delivery, /Differs from source/);
  assert.match(delivery, /https:\/\/example\.com\/table-2/);
  assert.ok(
    delivery.includes(
      `eevee:${initial.workerId}/report · Found the stale figure. · Worker ${initial.workerId} (review)`,
    ),
    delivery,
  );
  assert.doesNotMatch(delivery, /Figure 6 uses the old source\./);

  const stored = (await p.tickets.acceptances(ticketId, { limit: 10 })).acceptances.find(
    (entry) => entry.revision === first,
  );
  assert.equal(stored?.artifacts?.[0]?.title, "Figure 6");
  const item = await read({ revision: first, item: 1 });
  assert.match(item, new RegExp(`eevee:${ticketId}/delivery/${first}/item/1`));
  assert.match(item, /Figure 6/);
  assert.doesNotMatch(item, /Table 2/);
  assert.match(item, /Figure 6 uses the old source\./);

  assert.match(await read({ revision: 999 }), /no acceptance at revision 999/i);
  assert.match(await read({ revision: first, item: 99 }), /no item/i);
  assert.match(await read({ revision: first, item: 0 }), /expected >= 1|Invalid or mixed/i);
  assert.match(await read({ item: 1 }), /revision/i);
});
