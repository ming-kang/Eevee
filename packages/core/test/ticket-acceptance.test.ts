import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { applyProjectChange, type ProjectChange, type UpdateTicketRequest } from "@eevee/protocol";
import { appendEvents, TicketResultsDoc } from "../src/index.ts";
import { routerOpening } from "../src/router-opening.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  reviewReport,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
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
  const { id } = await routerCreateTicket(p, {
    title: "Input",
    todos: [{ text: "Check both browsers" }],
  });
  const first = await routerSendTicket(p, id, { kind: "start", title: "Edge" }, "Verify Edge.");
  await waitFor(() => isProjectQuiet(p), "Edge report");
  const accept = async (runs: number[]) =>
    routerUpdateTicket(p, id, {
      status: "done",
      expectedRevision: (await p.tickets.get(id)).revision,
      acceptance: { runs },
    });
  await assert.rejects(accept([1]), /approved/i);
  await reviewReport(p, id, 1, false, "Missing Safari.");
  await assert.rejects(accept([1]), /approved/i);
  const second = await routerSendTicket(p, id, { kind: "start", title: "Both" }, "Verify both.");
  assert.notEqual(second.conversationId, first.conversationId);
  await waitFor(() => isProjectQuiet(p), "second report");
  await reviewReport(p, id, 2);
  const ticket = await p.tickets.get(id);
  assert.equal(ticket.status, "review");
  assert.equal(ticket.todos[0]?.done, false);
  assert.equal((await p.tickets.result(id, 1)).text, "Edge only.");
  assert.equal((await p.tickets.result(id, 2)).text, "Edge and Safari.");
  await assert.rejects(accept([1, 2]), /approved/i);
  await routerUpdateTicket(p, id, { check: ["t1"] });
  assert.deepEqual((await accept([2])).acceptance?.runs, [2]);
});

test("the Router accepts the work, not the last report, and can revisit an earlier acceptance after reopening", async (t) => {
  let ticketId = "";
  let revision = 0;
  const tools: string[] = [];
  const figure = {
    title: "Figure 6",
    path: "paper.md",
    line: 23,
    detail: "Differs from source",
    reportId: "R-00001",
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
                reports: ["R-00001"],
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
  await routerSendTicket(p, ticketId, { kind: "start", title: "Compare layout" }, "Layout.");
  await waitFor(() => isProjectQuiet(p), "both reports");
  const pending = await p.questions.create({
    items: [{ question: "Approve?" }],
    ticketId,
  });
  await p.questions.answer(pending.id, { answers: ["That is fine."] });
  await waitFor(() => isProjectQuiet(p), "the user reply");
  await reviewReport(p, ticketId, 1);
  await p.settled();
  const changes: ProjectChange[] = [];
  const unsubscribe = p.subscribeEvents({ change: (change) => changes.push(change) });
  t.after(unsubscribe);
  const before = await p.snapshot();
  const beforeEventCount = (await p.tickets.events(ticketId)).events.length;
  assert.equal(before.tickets[0]?.status, "review");
  assert.equal(before.tickets[0]?.acceptance, undefined);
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
  assert.match(artifact.id, /^[0-9a-f]{16}$/);
  const link = `eevee:${ticketId}/${first.revision}/${artifact.id}`;
  assert.ok(message.includes(link));
  assert.deepEqual(first.acceptance, {
    artifacts: [{ ...figure, id: artifact.id, workspace: f.dir }],
    revision: first.revision,
    by: "router",
    at: first.updatedAt,
    specVersion: 1,
    runs: [1],
    conclusion: "Checked the final copy.",
  });
  assert.equal((await p.tickets.result(ticketId, 2)).text, "Layout notes.");
  await assert.rejects(routerUpdateTicket(p, ticketId, { body: "Different work." }), /[Rr]eopen/);
  const inspection = await ask("Inspect.");
  assert.match(inspection, /Accepted by router.*spec v1.*R-00001.*Checked the final copy/i);
  assert.doesNotMatch(inspection, /Layout notes\./);
  assert.match(await ask("List."), /accepted.*R-00001/i);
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
  assert.equal(draft.status, "draft");
  assert.equal(draft.acceptance, undefined);
  assert.equal(draft.workers.length, 2);
  assert.equal(draft.closedThrough, 2);
  await routerUpdateTicket(p, ticketId, { body: "Check the revised layout." });
  const { ticket: reopened } = await routerSendTicket(
    p,
    ticketId,
    { kind: "start", title: "Recheck" },
    "Verify again.",
  );
  assert.equal(reopened.acceptance, undefined);
  await waitFor(() => isProjectQuiet(p), "third report");
  await reviewReport(p, ticketId, 3);
  const current = await routerUpdateTicket(p, ticketId, { body: "Add another check." });
  assert.equal(current.specVersion, 3);
  const opening = await routerOpening(p.harness, BACKGROUND_CONTEXT);
  assert.match(opening, /spec v2.*current v3/);
  assert.doesNotMatch(opening, /R-0000[12]/);
  assert.match(opening, /R-00003/);
  const reopenedView = await ask("Inspect.");
  assert.ok(reopenedView.includes(link));
  assert.match(reopenedView, /Previous acceptance.*R-00001.*Checked the final copy/i);
  assert.match(reopenedView, /R-00001.*\[history\]/);
  assert.doesNotMatch(reopenedView, /R-00003.*\[history\]/);
  const accept = (runs: number[], rechecked?: boolean) =>
    routerUpdateTicket(p, ticketId, {
      status: "done",
      expectedRevision: current.revision,
      acceptance: { runs, rechecked },
    });
  await assert.rejects(accept([1], true), /since|reopen/i);
  await assert.rejects(accept([3]), /recheck/i);
  await assert.rejects(accept([3], false), /recheck/i);
  const second = await accept([1, 3], true);
  assert.equal(second.acceptance?.by, "router");
  assert.equal(second.acceptance?.specVersion, current.specVersion);
  assert.deepEqual(second.acceptance?.runs, [1, 3]);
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
  assert.equal((await tickets.result(ticketId, 1)).text, "Edited copy.");
  await tickets.delete(ticketId);
  await assert.rejects(tickets.acceptances(ticketId), { code: "ticket_not_found" });
});

test("completion checks the exact revision and readable evidence before touching questions or history", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Delivered.")) });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await startTicket(p, { title: "Scope", prompt: "Work." });
  await waitFor(() => isProjectQuiet(p), "first");
  const pending = await p.questions.create({ ticketId: id, items: [{ question: "Review?" }] });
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
    ...[
      [{ title: "Link", href: "javascript:void(0)" }],
      [{ title: "Bad URL", href: "https://:" }],
      [{ title: "Other report", reportId: "R-00002" }],
      [{ title: "Line only", line: 42 }],
      [{ title: "Same" }, { title: "Same" }],
    ].map((artifacts) => ({ ...done, acceptance: { runs: [1], artifacts } })),
    { ...done, acceptance: { runs: [99] } },
    { ...done, acceptance: { runs: [1], conclusion: "x".repeat(501) } },
  ];
  for (const input of invalid)
    await assert.rejects(routerUpdateTicket(p, id, input as UpdateTicketRequest), {
      code: "invalid_message",
    });
  assert.deepEqual(await p.tickets.get(id), before);
  await routerSendTicket(p, id, { kind: "start", title: "Revision" }, "Another run.");
  await waitFor(() => isProjectQuiet(p), "second");
  await assert.rejects(routerUpdateTicket(p, id, close), { code: "revision_conflict" });
  await reviewReport(p, id, 2);
  const current = await p.tickets.get(id);
  await p.harness.commit(async (tx) => {
    const ref = (await tx.doc(TicketResultsDoc, id, null)).results[0]?.entryRef;
    assert.ok(ref);
    ref.entryId = Number.MAX_SAFE_INTEGER;
  }, BACKGROUND_CONTEXT);
  const finish = (runs: number[]) =>
    routerUpdateTicket(p, id, {
      ...done,
      expectedRevision: current.revision,
      acceptance: { runs },
    });
  await assert.rejects(finish([1, 2]), /unavailable/);
  assert.equal((await p.questions.list()).find((i) => i.id === pending.id)?.status, "pending");
  assert.deepEqual((await p.tickets.acceptances(id)).acceptances, []);
  const [accepted] = await Promise.all([finish([2]), finish([2])]);
  assert.deepEqual(accepted.acceptance?.runs, [2]);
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
  const { id } = await startTicket(p, { title: "Check both platforms", prompt: "First check." });
  await waitFor(() => isProjectQuiet(p), "initial delivery");
  await reviewReport(p, id, 1);
  const first = await routerUpdateTicket(p, id, {
    status: "done",
    expectedRevision: (await p.tickets.get(id)).revision,
    acceptance: { runs: [1] },
  });
  await routerUpdateTicket(p, id, { status: "draft", expectedRevision: first.revision });
  await routerSendTicket(p, id, { kind: "start", title: "Second platform" }, "Retry.");
  await waitFor(() => isProjectQuiet(p), "failed new work");
  const failed = await p.tickets.get(id);
  assert.equal((await p.tickets.result(id, 2)).outcome, "failed");
  assert.equal(failed.status, "failed");
  await assert.rejects(
    routerUpdateTicket(p, id, {
      status: "done",
      expectedRevision: failed.revision,
      acceptance: { runs: [1] },
    }),
    /since reopening/,
  );
  await assert.rejects(
    routerUpdateTicket(p, id, {
      status: "done",
      expectedRevision: failed.revision,
    } as UpdateTicketRequest),
    { code: "invalid_message" },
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
  await assert.rejects(close(), { code: "invalid_message" });
  assert.equal((await p.tickets.get(draft.id)).status, "draft");
  await routerSendTicket(p, draft.id, { kind: "start", title: "Investigate" }, "Block.");
  await routerSendTicket(p, draft.id, { kind: "start", title: "Compare" }, "Fail.");
  await waitFor(() => isProjectQuiet(p), "blocked and failed");
  f.config.update((config) => ({ ...config, limits: { ...config.limits, maxActiveWorkers: 0 } }));
  await p.configApplied();
  const third = await routerSendTicket(p, draft.id, { kind: "start", title: "Queued" }, "Wait.");
  const ticket = await p.tickets.stop(draft.id, {
    status: "stopped",
    conversationId: third.conversationId,
    run: third.run,
  });
  assert.equal(ticket.status, "blocked");
  assert.deepEqual(
    (await p.tickets.results(ticket.id)).results.map((r) => r.outcome),
    ["stopped", "failed", "blocked"],
  );
  for (const run of [1, 2, 3])
    await assert.rejects(
      routerUpdateTicket(p, ticket.id, {
        status: "done",
        expectedRevision: ticket.revision,
        acceptance: { runs: [run] },
      }),
      /not a delivery|review report/i,
    );
  await assert.rejects(close(), { code: "invalid_message" });
  assert.equal((await p.tickets.get(ticket.id)).status, "blocked");
  assert.deepEqual((await p.tickets.acceptances(ticket.id)).acceptances, []);
});

test("the Router reads an earlier acceptance and one delivered item by revision", async (t) => {
  let ticketId = "";
  const reads: string[] = [];
  const figure = {
    title: "Figure 6",
    path: "paper.md",
    line: 23,
    detail: "Differs from source",
    reportId: "R-00001",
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
  ticketId = (await startTicket(p, { title: "Publish", prompt: "Copy." })).id;
  await waitFor(() => isProjectQuiet(p), "first report");
  await reviewReport(p, ticketId, 1, true, "Found the stale figure.");
  const revisions: number[] = [];
  for (const [run, conclusion, artifacts] of [
    [1, "Checked the final copy.", [figure, table]],
    [2, "Second pass.", []],
    [3, "Third pass.", []],
  ] as const) {
    if (run > 1) {
      await routerSendTicket(p, ticketId, { kind: "start", title: `Pass ${run}` }, "Again.");
      await waitFor(() => isProjectQuiet(p), `report ${run}`);
      await reviewReport(p, ticketId, run);
    }
    const done = await routerUpdateTicket(p, ticketId, {
      status: "done",
      expectedRevision: (await p.tickets.get(ticketId)).revision,
      acceptance: {
        runs: [run],
        conclusion,
        ...(artifacts.length && { artifacts: [...artifacts] }),
      },
    });
    revisions.push(done.revision);
    if (run < 3)
      await routerUpdateTicket(p, ticketId, { status: "draft", expectedRevision: done.revision });
  }
  const [first] = revisions;
  async function read(args: object) {
    await p.router.send(`Read ${JSON.stringify(args)}`);
    await waitFor(() => isProjectQuiet(p), "ticket read");
    return reads.at(-1) ?? "";
  }

  const overview = await read({});
  assert.match(overview, new RegExp(`Earlier acceptances: eevee:${ticketId}/${first}\\b`));

  const delivery = await read({ revision: first });
  assert.match(delivery, new RegExp(`eevee:${ticketId}/${first}\\b.*superseded`, "i"));
  assert.match(delivery, /Conclusion: Checked the final copy\./);
  assert.ok(delivery.includes(`paper.md:23 in ${f.dir}`), delivery);
  assert.match(delivery, /Differs from source/);
  assert.match(delivery, /https:\/\/example\.com\/table-2/);
  assert.match(delivery, /R-00001 \[approved\] · Found the stale figure\./);
  assert.doesNotMatch(delivery, /Figure 6 uses the old source\./);

  const stored = (await p.tickets.acceptances(ticketId, { limit: 10 })).acceptances.find(
    (item) => item.revision === first,
  );
  const figureId = stored?.artifacts?.find((item) => item.title === "Figure 6")?.id;
  assert.ok(figureId);
  const item = await read({ revision: first, artifactId: figureId });
  assert.match(item, /Figure 6/);
  assert.doesNotMatch(item, /Table 2/);
  assert.match(item, /Figure 6 uses the old source\./);

  assert.match(await read({ revision: 999 }), /no acceptance at revision 999/i);
  assert.match(await read({ revision: first, artifactId: "0000000000000000" }), /no item/i);
  assert.match(await read({ artifactId: figureId }), /revision/i);
});
