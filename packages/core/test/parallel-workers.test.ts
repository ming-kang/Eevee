import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { applyProjectChange, type ProjectChange, parseNoticeData } from "@eevee/protocol";
import { SPEC_CHANGED_NOTE } from "../src/ticket-ops.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  waitFor,
} from "./project-fixture.ts";

async function parallelFixture(t: TestContext, maxActiveWorkers: number, writeFiles = false) {
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const started: string[] = [];
  const fixture = await openTestProject({
    config: { limits: { maxActiveWorkers } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last?.role === "user" ? messageText(last) : "";
      if (text.startsWith("Ticket tk-")) return reply("Noted.");
      const input =
        last?.role === "toolResult"
          ? ctx.messages.find((m) => m.role === "user" && messageText(m).includes("<ticket "))
          : last;
      const label = input ? (messageText(input).split("\n").at(-1) ?? "") : "";
      const gate = gates.get(label);
      if (writeFiles && gate && last?.role === "user")
        return reply([call("write", { path: `${label}.ts`, content: "export {};\n" })], {
          stopReason: "toolUse",
        });
      if (gate) {
        started.push(label);
        await gate.promise;
      }
      return reply(`Report: ${label}`);
    }),
  });
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    await fixture.close();
  });
  const { project } = fixture;
  const { tickets } = project;
  const { id } = await routerCreateTicket(project, { title: "One job" });
  await project.settled();
  const changes: ProjectChange[] = [];
  t.after(project.subscribeEvents({ change: (change) => changes.push(change) }));
  const initial = await project.snapshot();
  const dispatch = (label: string, ticketId = id) => {
    gates.set(label, Promise.withResolvers<void>());
    return routerSendTicket(project, ticketId, { kind: "start", title: label }, label);
  };
  const release = (label: string) => gates.get(label)?.resolve();
  async function checkProjection() {
    await project.settled();
    const state = await project.snapshot();
    await waitFor(() => (changes.at(-1)?.seq ?? initial.seq) >= state.seq, "project change feed");
    const applied = changes.filter((change) => change.seq > initial.seq && change.seq <= state.seq);
    let expectedSeq = initial.seq;
    for (const change of applied) {
      assert.equal(change.previousSeq, expectedSeq);
      expectedSeq = change.seq;
    }
    assert.equal(expectedSeq, state.seq);
    const projected = applied.reduce(applyProjectChange, initial);
    assert.deepEqual(
      projected.tickets.find((item) => item.id === id),
      state.tickets.find((item) => item.id === id),
    );
  }
  return { project, tickets, id, dispatch, release, started, checkProjection };
}

test("two Workers overlap, finish out of order and retain their own inputs and paginated results", async (t) => {
  const { project, tickets, id, dispatch, release, started, checkProjection } =
    await parallelFixture(t, 2, true);
  const a = await dispatch("A");
  const b = await dispatch("B");
  await waitFor(() => started.length === 2, "both Workers active together");
  assert.deepEqual(
    (await tickets.get(id)).workers.map((w) => [w.n, w.status]),
    [
      [1, "running"],
      [2, "running"],
    ],
  );
  await checkProjection();
  release("B");
  await waitFor(async () => (await tickets.results(id)).results.length === 1, "B first");
  assert.equal((await tickets.get(id)).status, "running");
  assert.equal((await tickets.result(id, b.run)).text, "Report: B");
  await checkProjection();
  const sent = await routerSendTicket(
    project,
    id,
    { kind: "send", conversationId: a.conversationId },
    "Only A",
  );
  assert.equal(sent.run, 1);
  release("A");
  await waitFor(() => isProjectQuiet(project), "A after B");
  assert.equal((await tickets.get(id)).status, "review");
  const first = await tickets.result(id, a.run);
  const second = await tickets.result(id, b.run);
  assert.equal(first.text, "Report: Only A");
  assert.equal((await tickets.get(id)).workers.at(-1)?.conversationId, b.conversationId);
  assert.deepEqual(first.editedPaths, ["A.ts"]);
  assert.deepEqual(second.editedPaths, ["B.ts"]);
  const entries = await project.router.entries({ order: "ascending" }, 100);
  const reports = entries.items.flatMap((entry) => {
    const notice = parseNoticeData(entry.data);
    return notice?.type === "ticket_reports" ? notice.reports : [];
  });
  assert.deepEqual(
    reports.map((r) => [r.run, r.conversationId, r.answerEntryId, r.editedPaths]),
    [
      [2, b.conversationId, second.entryRef?.entryId, ["B.ts"]],
      [1, a.conversationId, first.entryRef?.entryId, ["A.ts"]],
    ],
  );
  const newest = await tickets.results(id, { limit: 1 });
  assert.equal(newest.more, true);
  assert.equal(newest.results[0]?.conversationId, b.conversationId);
  const oldest = await tickets.results(id, { before: b.run, limit: 1 });
  assert.equal(oldest.results[0]?.conversationId, a.conversationId);
  assert.equal(oldest.more, false);
  const { events } = await tickets.events(id);
  assert.deepEqual(
    events.filter((e) => e.type === "run.ended").map((e) => [e.run, e.conversationId]),
    [
      [2, b.conversationId],
      [1, a.conversationId],
    ],
  );
  await checkProjection();
});

test("a restart preserves same-Ticket queue order, appends and cancellation", async (t) => {
  const inputs: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && !messageText(last).startsWith("Ticket tk-"))
        inputs.push(ctx.messages.map(messageText).join("\n"));
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const project = f.project;
  const { id } = await routerCreateTicket(project, { title: "Pending workers" });
  const start = (label: string) =>
    routerSendTicket(project, id, { kind: "start", title: label }, label);
  const a = await start("First.");
  const b = await start("Forget.");
  const c = await start("Third.");
  await routerSendTicket(
    project,
    id,
    { kind: "send", conversationId: a.conversationId },
    "Still first.",
  );
  await project.tickets.stop(id, {
    status: "stopped",
    conversationId: b.conversationId,
    run: b.run,
  });
  await routerUpdateTicket(project, id, { body: "Latest spec." });
  const reopened = await f.restart(() => {
    f.config.update((config) => ({ ...config, limits: { ...config.limits, maxActiveWorkers: 1 } }));
  });
  await waitFor(() => isProjectQuiet(reopened), "reopened queue");
  assert.equal(inputs.length, 2);
  assert.match(inputs[0] ?? "", /Latest spec\.[\s\S]*First\.[\s\S]*Still first\./);
  assert.match(inputs[1] ?? "", /Latest spec\.[\s\S]*Third\./);
  assert.doesNotMatch(inputs.join("\n"), /Forget\./);
  const { events } = await reopened.tickets.events(id);
  assert.deepEqual(
    events.filter((e) => e.type === "run.started").map((e) => e.conversationId),
    [a.conversationId, c.conversationId],
  );
  assert.equal((await reopened.tickets.result(id, b.run)).outcome, "stopped");
});

test("active peers get changed requirements without sharing progress or treating an earlier failure as the latest run", async (t) => {
  const gate = Promise.withResolvers<void>();
  const active = new Set<string>();
  const notified: string[] = [];
  const fixture = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("Ticket tk-")) return reply("Noted.");
      const name = ctx.messages.some((m) => messageText(m).endsWith("Work A.")) ? "A" : "B";
      if (last?.role === "user" && text.endsWith(`Work ${name}.`))
        return reply([call("ticket", { action: "progress", text: `${name} only` })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult") {
        active.add(name);
        await gate.promise;
        return reply("Initial.");
      }
      if (text.includes(SPEC_CHANGED_NOTE)) notified.push(name);
      return name === "A" ? reply("Truncated.", { stopReason: "length" }) : reply("Passed.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await fixture.close();
  });
  const project = fixture.project;
  const { tickets } = project;
  const { id } = await routerCreateTicket(project, { title: "Shared spec" });
  const a = await routerSendTicket(project, id, { kind: "start", title: "First" }, "Work A.");
  const b = await routerSendTicket(project, id, { kind: "start", title: "Second" }, "Work B.");
  await waitFor(() => active.size === 2, "both working");
  const updated = await routerUpdateTicket(project, id, { body: "Changed." });
  assert.deepEqual(
    updated.workers.map((w) => w.progress),
    ["A only", "B only"],
  );
  const activeSummary = (await fixture.project.snapshot()).tickets.find(
    (ticket) => ticket.id === id,
  );
  assert.deepEqual(
    [...(activeSummary?.workerProgress ?? [])]
      .sort((left, right) => left.run - right.run)
      .map(({ title, run, progress }) => [title, run, progress]),
    [
      ["First", 1, "A only"],
      ["Second", 2, "B only"],
    ],
  );
  gate.resolve();
  await waitFor(() => isProjectQuiet(fixture.project), "both finished");
  assert.deepEqual(notified.sort(), ["A", "B"]);
  assert.equal((await tickets.result(id, a.run)).failure?.reason, "truncated_reply");
  assert.equal((await tickets.result(id, b.run)).text, "Passed.");
  const after = await fixture.project.snapshot();
  assert.equal(after.tickets[0]?.status, "review");
  assert.equal(after.tickets[0]?.workerProgress, undefined);
});

test("FIFO and the project limit count Workers, including several on one Ticket", async (t) => {
  const { project, tickets, id, dispatch, release, started, checkProjection } =
    await parallelFixture(t, 1);
  const a = await dispatch("A");
  await waitFor(() => started.includes("A"), "A holds the project slot");
  const b = await dispatch("B");
  const other = await routerCreateTicket(project, { title: "Other job" });
  await dispatch("C", other.id);
  await dispatch("D");
  await waitFor(
    async () =>
      (await tickets.events(id)).events.filter((e) => e.type === "run.queued").length === 2,
    "B and D queued",
  );
  assert.deepEqual(started, ["A"]);
  await assert.rejects(
    routerUpdateTicket(project, id, {
      status: "done",
      expectedRevision: (await tickets.get(id)).revision,
      acceptance: { runs: [a.run] },
    }),
    {
      code: "ticket_busy",
    },
  );
  await assert.rejects(routerUpdateTicket(project, id, { status: "stopped" } as never), {
    code: "invalid_message",
  });
  await assert.rejects(
    project.tickets.stop(id, { status: "stopped", conversationId: a.conversationId, run: b.run }),
    { code: "ticket_busy" },
  );
  const stop = { status: "stopped", conversationId: b.conversationId, run: b.run } as const;
  assert.equal((await project.tickets.stop(id, stop)).status, "running");
  await project.tickets.stop(id, stop);
  assert.equal((await tickets.result(id, b.run)).outcome, "stopped");
  release("A");
  await waitFor(() => started.includes("C"), "older C starts before D");
  assert.deepEqual(started, ["A", "C"]);
  release("C");
  await waitFor(() => started.includes("D"), "D takes next slot");
  release("D");
  await waitFor(() => isProjectQuiet(project), "queue empty");
  assert.deepEqual(started, ["A", "C", "D"]);
  assert.equal((await tickets.results(id)).results.length, 3);
  await checkProjection();
});

test("the Router can create a Ticket and start, message and stop its Workers without the Board", async (t) => {
  let ticketId = "";
  let layoutId = 0;
  let listing = "";
  const startedIds = new Set<number>();
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user") {
        if (text === "Create the work.")
          return reply([call("ticket", { action: "create", title: "Workspace checks" })], {
            stopReason: "toolUse",
          });
        if (text === "Split the work.")
          return reply(
            ["Check copy", "Check layout"].map((title) =>
              call("worker", { action: "start", ticketId, title, prompt: title }),
            ),
            { stopReason: "toolUse" },
          );
        if (text === "Steer the layout check.")
          return reply(
            [call("worker", { action: "send", id: layoutId, message: "Check keyboard too." })],
            { stopReason: "toolUse" },
          );
        if (text === "Stop the copy check.")
          return reply([call("ticket", { action: "read", ticketId })], { stopReason: "toolUse" });
        if (text === "Why did layout stop?")
          return reply([call("worker", { action: "read", id: layoutId })], {
            stopReason: "toolUse",
          });
        if (text === "Stop everything.")
          return reply([call("ticket", { action: "stop", ticketId })], { stopReason: "toolUse" });
      }
      for (const message of ctx.messages) {
        if (message.role !== "toolResult" || message.toolName !== "worker") continue;
        const match = /^Started Worker (\d+)/.exec(messageText(message));
        if (match) startedIds.add(Number(match[1]));
      }
      if (last?.role === "toolResult" && text.startsWith(ticketId)) {
        listing = text;
        const match = /Worker (\d+) \[running\] Check copy/.exec(text);
        if (match)
          return reply([call("worker", { action: "stop", id: Number(match[1]) })], {
            stopReason: "toolUse",
          });
      }
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  await project.router.send("Create the work.");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  ticketId = (await project.tickets.list())[0]?.id ?? "";
  assert.notEqual(ticketId, "");
  const request = async (message: string) => {
    await project.router.send(message);
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    return project.tickets.get(ticketId);
  };
  const split = await request("Split the work.");
  assert.equal(split.workers.length, 2);
  assert.deepEqual(startedIds, new Set(split.workers.map((worker) => worker.conversationId)));
  layoutId = split.workers.find((worker) => worker.title === "Check layout")?.conversationId ?? 0;
  const steered = await request("Steer the layout check.");
  assert.equal(steered.workers.at(-1)?.n, 2);
  assert.equal(steered.workers.length, 2);
  const partial = await request("Stop the copy check.");
  assert.match(listing, /\[running\] Check layout/);
  assert.equal(partial.status, "running");
  assert.equal(partial.workers.find((w) => w.title === "Check copy")?.status, "stopped");
  assert.equal(partial.workers.find((w) => w.title === "Check layout")?.status, "running");
  const stopped = await request("Stop everything.");
  assert.equal(stopped.status, "stopped");
  await request("Why did layout stop?");
  assert.match(listing, /\[stopped\] Check layout[\s\S]*Stop requested by router/);
  assert.doesNotMatch(listing, /R-\d+/);
  const { events } = await project.tickets.events(ticketId);
  assert.ok(
    events.some(
      (event) =>
        event.type === "run.steered" &&
        event.conversationId === layoutId &&
        event.data.by === "router",
    ),
  );
  assert.deepEqual(
    events.filter((e) => e.type === "run.ended").map((e) => e.data.by),
    ["router", "router"],
  );
});

test("local steering and stops preserve Ticket-wide decisions until an explicit whole stop", async (t) => {
  const { project, id, dispatch } = await parallelFixture(t, 0);
  const a = await dispatch("A");
  const question = await project.questions.create({
    ticketId: id,
    items: [{ question: "Scope approval?" }],
  });
  const check = async () =>
    (await project.questions.list()).find((item) => item.id === question.id)?.status;
  const b = await dispatch("B");
  assert.equal(await check(), "pending");
  await routerSendTicket(
    project,
    id,
    { kind: "send", conversationId: a.conversationId },
    "Another input.",
  );
  await project.tickets.stop(id, {
    status: "stopped",
    conversationId: b.conversationId,
    run: b.run,
  });
  assert.equal(await check(), "pending");
  await project.tickets.stop(id, {
    status: "stopped",
    conversationId: a.conversationId,
    run: a.run,
  });
  assert.equal(await check(), "pending");
  const stop = { status: "stopped", allWorkers: true } as const;
  const closed = await project.tickets.stop(id, stop);
  assert.equal(await check(), "withdrawn");
  assert.deepEqual(await project.tickets.stop(id, stop), closed);
});

for (const scope of ["Ticket", "last Worker"]) {
  test(`a dispatch prepared before stopping the ${scope} cannot start after reopening`, async (t) => {
    const ready = Promise.withResolvers<void>();
    let block = false;
    let preparations = 0;
    const f = await openTestProject({
      config: { limits: { maxActiveWorkers: 0 } },
      project: {
        assertReady: async (role) => {
          if (role !== "worker") return;
          preparations++;
          if (block) {
            block = false;
            await ready.promise;
          }
        },
      },
      responses: fauxResponses(() => reply("Noted.")),
    });
    t.after(async () => {
      ready.resolve();
      await f.close();
    });
    const project = f.project;
    const { tickets } = project;
    const { id } = await routerCreateTicket(project, { title: "Changing direction" });
    const start = (title: string) => routerSendTicket(project, id, { kind: "start", title }, title);
    const first = scope === "last Worker" ? await start("Existing.") : undefined;
    block = true;
    const pending = start("Original.");
    await waitFor(() => !block, "old dispatch preparing");
    const stop = { status: "stopped", allWorkers: true } as const;
    const stopped = await project.tickets.stop(
      id,
      first ? { status: "stopped", conversationId: first.conversationId, run: first.run } : stop,
    );
    assert.equal(stopped.status, "stopped");
    const attempts = preparations;
    await assert.rejects(start("While closed."), { code: "ticket_busy" });
    await routerUpdateTicket(project, id, { status: "draft", expectedRevision: stopped.revision });
    const next = await start("Fresh.");
    ready.resolve();
    await assert.rejects(pending, { code: "ticket_busy" });
    assert.equal(preparations, attempts + 1);
    const current = await tickets.get(id);
    assert.deepEqual(current.workers, next.ticket.workers);
    await project.tickets.stop(id, stop);
  });
}

test("stopping the whole Ticket cancels active and queued Workers without losing or duplicating results", async (t) => {
  const { project, tickets, id, dispatch, release, started, checkProjection } =
    await parallelFixture(t, 2);
  await dispatch("A");
  await dispatch("B");
  await waitFor(() => started.length === 2, "A and B running");
  const c = await dispatch("C");
  const stop = { status: "stopped", allWorkers: true } as const;
  await assert.rejects(
    project.tickets.stop(id, { ...stop, conversationId: c.conversationId, run: c.run } as never),
    { code: "invalid_message" },
  );
  const stopping = await project.tickets.stop(id, stop);
  assert.equal(stopping.status, "stopping");
  assert.equal(stopping.workers[2]?.status, "stopped");
  await assert.rejects(dispatch("D"), { code: "ticket_busy" });
  await project.tickets.stop(id, stop);
  release("A");
  release("B");
  await waitFor(() => isProjectQuiet(project), "all stopped");
  assert.equal((await project.tickets.stop(id, stop)).status, "stopped");
  assert.equal(started.length, 2);
  const { results } = await tickets.results(id);
  assert.deepEqual(
    results.map((r) => [r.run, r.outcome]),
    [
      [3, "stopped"],
      [2, "stopped"],
      [1, "stopped"],
    ],
  );
  assert.equal((await tickets.events(id)).events.filter((e) => e.type === "run.ended").length, 3);
  await checkProjection();
});
