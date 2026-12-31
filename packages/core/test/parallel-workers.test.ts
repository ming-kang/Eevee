import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { type ProjectState, parseNoticeData, TicketId, WorkerId } from "@eevee/protocol";
import { AgentScheduleDoc, WorkerRunDoc } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseTicket,
  routerCloseWorker,
  routerCreateTicket,
  routerEditTicket,
  routerOpenTicket,
  routerSendTicket,
  userCloseTicket,
  waitFor,
  waitForTicketWorkerCleanup,
  workerOf,
} from "./project-fixture.ts";

async function parallelFixture(t: TestContext, maxActiveWorkers: number, writeFiles = false) {
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const started: string[] = [];
  const fixture = await openTestProject({
    config: { limits: { maxActiveWorkers } },
    setup: (_, workDir) => writeFile(join(workDir, "note.txt"), "shared\n"),
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last?.role === "user" ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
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
  const { id } = await routerCreateTicket(project, { content: "# One job\n" });
  await project.settled();
  const snapshots: ProjectState[] = [];
  t.after(project.subscribe((state) => snapshots.push(state)));
  const initial = await project.snapshot();
  const dispatch = (label: string, ticketId = id) => {
    gates.set(label, Promise.withResolvers<void>());
    return routerSendTicket(
      project,
      ticketId,
      { kind: "start", profile: "Balanced", title: label },
      label,
    );
  };
  const release = (label: string) => gates.get(label)?.resolve();
  async function checkProjection() {
    await project.settled();
    const state = await project.snapshot();
    void initial;
    await waitFor(() => snapshots.at(-1)?.seq === state.seq, "project state feed catches up");
    assert.deepEqual(snapshots.at(-1), state);
  }
  return { project, tickets, id, dispatch, release, started, checkProjection };
}

test("two Workers overlap, finish out of order and retain their own inputs, edits and open state", async (t) => {
  const { project, tickets, id, dispatch, release, started, checkProjection } =
    await parallelFixture(t, 2, true);
  const a = await dispatch("A");
  const b = await dispatch("B");
  await waitFor(() => started.length === 2, "both Workers active together");
  assert.deepEqual(
    (await tickets.get(id)).workers.map((w) => [w.id, w.activity]),
    [
      [a.workerId, "running"],
      [b.workerId, "running"],
    ],
  );
  await checkProjection();
  release("B");
  await waitFor(
    async () => (await workerOf(project, id, b.workerId)).activity === "idle",
    "B first",
  );
  assert.equal((await tickets.get(id)).closedAt, undefined);
  assert.equal(
    (await project.snapshot()).tickets.find((row) => row.id === id)?.activity,
    "running",
  );
  assert.equal((await tickets.result(id, b.workerId)).text, "Report: B");
  await checkProjection();

  await routerSendTicket(project, id, { kind: "send", workerId: a.workerId }, "Only A");
  release("A");
  await waitFor(() => isProjectQuiet(project), "A after B");
  assert.equal((await project.snapshot()).tickets.find((row) => row.id === id)?.activity, "idle");
  const first = await tickets.result(id, a.workerId);
  const second = await tickets.result(id, b.workerId);
  assert.equal(first.text, "Report: Only A");
  assert.equal((await tickets.get(id)).workers.at(-1)?.id, b.workerId);
  assert.deepEqual(first.editedPaths, ["A.ts"]);
  assert.deepEqual(second.editedPaths, ["B.ts"]);
  assert.ok((await tickets.get(id)).workers.every((w) => w.closedAt === undefined));

  const entries = await project.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
  const reports = entries.items.flatMap((entry) => {
    const notice = parseNoticeData(entry.data);
    return notice?.type === "worker_replies" ? notice.replies : [];
  });
  const reportSummary = reports.map((r) => [r.workerId, r.body, r.editedPaths]);
  assert.ok(
    reportSummary.some(
      (r) =>
        r[0] === b.workerId &&
        String(r[1]).includes("Report: B") &&
        JSON.stringify(r[2]) === JSON.stringify(["B.ts"]),
    ),
  );
  assert.ok(
    reportSummary.some(
      (r) =>
        r[0] === a.workerId &&
        String(r[1]).includes("Report: Only A") &&
        JSON.stringify(r[2]) === "[]",
    ),
  );
  assert.equal(second.text, "Report: B");
  await checkProjection();
});

test("a restart preserves same-Ticket queue order, appends and queued Worker close", async (t) => {
  const inputs: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && !messageText(last).startsWith("[Worker "))
        inputs.push(ctx.messages.map(messageText).join("\n"));
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const project = f.project;
  const { id } = await routerCreateTicket(project, { content: "# Pending workers\n" });
  const start = (label: string) =>
    routerSendTicket(project, id, { kind: "start", profile: "Balanced", title: label }, label);
  const a = await start("First.");
  const b = await start("Forget.");
  const c = await start("Third.");
  await routerSendTicket(project, id, { kind: "send", workerId: a.workerId }, "Still first.");
  await routerCloseWorker(project, b.workerId);
  await routerEditTicket(project, id, {
    oldText: "# Pending workers",
    newText: "# Pending workers\n\nLatest spec.",
  });
  const reopened = await f.restart(() => {
    f.config.update((config) => ({ ...config, limits: { ...config.limits, maxActiveWorkers: 1 } }));
  });
  await waitFor(() => isProjectQuiet(reopened), "reopened queue");
  assert.ok(inputs.length >= 2, JSON.stringify(inputs));
  assert.ok(
    inputs.some((text) => text.includes("First.") && text.includes("Still first.")),
    JSON.stringify(inputs),
  );
  assert.ok(
    inputs.some((text) => text.includes("Third.")),
    JSON.stringify(inputs),
  );
  assert.doesNotMatch(inputs.join("\n"), /Forget\./);
  const workers = await reopened.tickets.get(id).then((t) => t.workers);
  assert.equal(workers.find((w) => w.id === a.workerId)?.reply?.summary, "Noted.");
  assert.equal(workers.find((w) => w.id === c.workerId)?.reply?.summary, "Noted.");
  const closedB = await workerOf(reopened, id, b.workerId);
  assert.ok(closedB.closedAt !== undefined);
  assert.equal(closedB.activity, "closed");
  assert.equal(closedB.reply, undefined);
});

test("an edit leaves active peers alone and a failure stays open without hiding a peer reply", async (t) => {
  const gate = Promise.withResolvers<void>();
  const active = new Set<string>();
  const notified: string[] = [];
  let aAttempts = 0;
  const fixture = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    setup: (_, workDir) => writeFile(join(workDir, "shared.txt"), "ok\n"),
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Noted.");
      const name = ctx.messages.some((m) => messageText(m).endsWith("Work A.")) ? "A" : "B";
      if (last?.role === "user" && text.endsWith(`Work ${name}.`))
        return reply([call("read", { path: "shared.txt" })], { stopReason: "toolUse" });
      if (last?.role === "toolResult" && active.size < 2) {
        active.add(name);
        await gate.promise;
      }
      if (
        last?.role === "user" &&
        text.includes("<ticket ") &&
        !text.endsWith("Work A.") &&
        !text.endsWith("Work B.")
      )
        notified.push(name);
      if (name === "A") {
        aAttempts++;
        return reply(aAttempts === 1 ? "Initial truncated." : "Still truncated.", {
          stopReason: "length",
        });
      }
      return reply("Passed.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await fixture.close();
  });
  const project = fixture.project;
  const { tickets } = project;
  const { id } = await routerCreateTicket(project, { content: "# Shared spec\n\nInitial spec.\n" });
  const a = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "First" },
    "Work A.",
  );
  const b = await routerSendTicket(
    project,
    id,
    { kind: "start", profile: "Balanced", title: "Second" },
    "Work B.",
  );
  await waitFor(() => active.size === 2, "both working");
  await routerEditTicket(project, id, { oldText: "Initial spec.", newText: "Changed spec." });
  const firstRow = (await project.snapshot()).tickets[0];
  assert.ok(firstRow);
  assert.equal("workerProgress" in firstRow, false);
  gate.resolve();
  await waitFor(() => isProjectQuiet(fixture.project), "both settled");
  assert.deepEqual(notified, []);
  const failedA = await workerOf(project, id, a.workerId);
  assert.equal(failedA.failure?.reason, "truncated_reply");
  assert.equal(failedA.closedAt, undefined, "failed Worker remains open");
  assert.equal((await tickets.result(id, b.workerId)).text, "Passed.");
  assert.equal((await workerOf(project, id, b.workerId)).closedAt, undefined);
  const after = await fixture.project.snapshot();
  assert.equal(after.tickets[0]?.activity, "idle");
  assert.ok(after.tickets[0]?.lastWorker !== undefined);
});

test("FIFO and the project limit count Workers, including several on one Ticket", async (t) => {
  const { project, tickets, id, dispatch, release, started, checkProjection } =
    await parallelFixture(t, 1);
  const a = await dispatch("A");
  await waitFor(() => started.includes("A"), "A holds the project slot");
  const b = await dispatch("B");
  const other = await routerCreateTicket(project, { content: "# Other job\n" });
  await dispatch("C", other.id);
  await dispatch("D");
  await waitFor(async () => {
    const current = await tickets.get(id);
    const states = await Promise.all(
      current.workers.map((w) =>
        project.harness.snapshot(WorkerRunDoc, workerConversationId(w.id), BACKGROUND_CONTEXT),
      ),
    );
    void states;
    const queueItems =
      (await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? [];
    const workerConvs = new Set(current.workers.map((w) => workerConversationId(w.id)));
    return queueItems.filter((item) => workerConvs.has(item.conversationId)).length >= 2;
  }, "B and D queued");
  assert.deepEqual(started, ["A"]);
  await assert.rejects(userCloseTicket(project, id), { code: "ticket_busy" });
  await assert.rejects(project.tickets.closeWorker(other.id, b.workerId), {
    code: "ticket_not_found",
  });
  await project.tickets.closeWorker(id, b.workerId);
  await project.tickets.closeWorker(id, b.workerId);
  assert.equal((await workerOf(project, id, b.workerId)).activity, "closed");
  assert.equal((await workerOf(project, id, a.workerId)).activity, "running");

  release("A");
  await waitFor(() => started.includes("C"), "older C starts before D");
  assert.deepEqual(started, ["A", "C"]);
  release("C");
  await waitFor(() => started.includes("D"), "D takes next slot");
  release("D");
  await waitFor(() => isProjectQuiet(project), "queue empty");
  assert.deepEqual(started, ["A", "C", "D"]);
  assert.equal((await tickets.get(id)).workers.length, 3);
  await checkProjection();
});

test("the Router can open a Ticket and start, steer, read and close its Workers via tools", async (t) => {
  let ticketId = TicketId.from(1);
  let revision = 1;
  let layoutId: WorkerId;
  let listing = "";
  const readTexts: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user") {
        if (text === "Create the work.")
          return reply([call("ticket", { action: "open", content: "# Workspace checks\n" })], {
            stopReason: "toolUse",
          });
        if (text === "Split the work.")
          return reply(
            ["Check copy", "Check layout"].map((title) =>
              call("worker", {
                action: "start",
                profile: "Balanced",
                ticketId,
                title,
                prompt: title,
              }),
            ),
            { stopReason: "toolUse" },
          );
        if (text === "Steer the layout check.")
          return reply(
            [
              call("worker", {
                action: "send",
                workerId: layoutId,
                message: "Check keyboard too.",
              }),
            ],
            { stopReason: "toolUse" },
          );
        if (text === "Close the copy check.")
          return reply([call("read", { path: `eevee:${ticketId}` })], { stopReason: "toolUse" });
        if (text === "Close layout too.")
          return reply([call("worker", { action: "close", workerId: layoutId })], {
            stopReason: "toolUse",
          });
        if (text === "Close the Ticket now.")
          return reply([call("ticket", { action: "close", ticketId, revision })], {
            stopReason: "toolUse",
          });
        if (text === "Inspect layout after close.")
          return reply([call("read", { path: `eevee:${layoutId}` })], {
            stopReason: "toolUse",
          });
      }
      if (
        last?.role === "toolResult" &&
        last.toolName === "read" &&
        text.includes(`${ticketId} [`)
      ) {
        listing = text;
        const foundRevision = /Revision: (\d+)/.exec(text)?.[1];
        if (foundRevision) revision = Number(foundRevision);
        const match = /Worker (w-\d+) \[(?:running|queued)\] Check copy/.exec(text);
        if (match?.[1])
          return reply([call("worker", { action: "close", workerId: match[1] })], {
            stopReason: "toolUse",
          });
      }
      if (
        last?.role === "toolResult" &&
        last.toolName === "read" &&
        text.includes("Latest reply:")
      ) {
        readTexts.push(text);
      }
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  await project.router.send("Create the work.");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  ticketId = TicketId.parse((await project.tickets.list())[0]?.id);
  const request = async (message: string) => {
    await project.router.send(message);
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    await project.settled();
    return project.tickets.get(ticketId);
  };
  const split = await request("Split the work.");
  assert.equal(split.workers.length, 2);
  layoutId = WorkerId.parse(split.workers.find((worker) => worker.title === "Check layout")?.id);
  const steered = await request("Steer the layout check.");
  assert.equal(steered.workers.length, 2);
  const layoutRun = await project.harness.snapshot(
    WorkerRunDoc,
    workerConversationId(layoutId),
    BACKGROUND_CONTEXT,
  );
  void layoutRun;
  const queueItems =
    (await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? [];
  assert.ok(queueItems.some((input) => input.content.includes("Check keyboard too.")));
  const partial = await request("Close the copy check.");
  assert.match(listing, /Worker w-\d+ \[(?:running|queued)\] Check copy/);
  assert.equal(partial.closedAt, undefined);
  assert.ok(partial.workers.find((w) => w.title === "Check copy")?.closedAt !== undefined);
  assert.equal(partial.workers.find((w) => w.title === "Check copy")?.activity, "closed");
  assert.equal(partial.workers.find((w) => w.title === "Check layout")?.closedAt, undefined);

  await request("Close layout too.");
  const closed = await request("Close the Ticket now.");
  assert.ok(closed.closedAt !== undefined);
  await request("Inspect layout after close.");
  assert.ok(readTexts.some((text) => text.includes(`Worker ${layoutId} [closed]`)));
  const finalTicket = await project.tickets.get(ticketId);
  assert.equal(finalTicket.workers.filter((w) => w.closedAt !== undefined).length, 2);
  assert.ok(finalTicket.workers.every((w) => w.reply === undefined));
});

test("steering and individual Worker closes preserve Ticket-wide questions until Ticket close", async (t) => {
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
  await routerSendTicket(project, id, { kind: "send", workerId: a.workerId }, "Another input.");
  await project.tickets.closeWorker(id, b.workerId);
  assert.equal(await check(), "pending");
  await project.tickets.closeWorker(id, a.workerId);
  assert.equal(await check(), "pending");
  await waitForTicketWorkerCleanup(project, await project.tickets.get(id));
  const closed = await userCloseTicket(project, id);
  assert.equal(await check(), "withdrawn");
  assert.deepEqual(await userCloseTicket(project, id), closed);
});

for (const scope of ["Ticket", "Ticket after closing its last Worker"]) {
  test(`a dispatch prepared before closing the ${scope} cannot start until reopened`, async (t) => {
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
    const { id } = await routerCreateTicket(project, { content: "# Changing direction\n" });
    const start = (title: string) =>
      routerSendTicket(project, id, { kind: "start", profile: "Balanced", title }, title);
    const first = scope !== "Ticket" ? await start("Existing.") : undefined;
    block = true;
    const pending = start("Original.");
    await waitFor(() => !block, "old dispatch preparing");
    if (first) await routerCloseWorker(project, first.workerId);
    if (first) await waitForTicketWorkerCleanup(project, await tickets.get(id));
    const stopped = await routerCloseTicket(project, id);
    assert.ok(stopped.closedAt !== undefined);
    await assert.rejects(start("While closed."), { code: "ticket_busy" });
    ready.resolve();
    await assert.rejects(pending, { code: "ticket_busy" });

    const afterClosedPreps = preparations;
    await routerOpenTicket(project, id);
    const next = await start("Fresh.");
    assert.equal(preparations, afterClosedPreps + 1);
    await project.settled();
    const current = await tickets.get(id);
    assert.equal(current.workers.length, first ? 2 : 1);
    assert.equal(current.workers.at(-1)?.id, next.workerId);
    assert.equal(current.workers.at(-1)?.closedAt, undefined);
    if (first) assert.ok(current.workers[0]?.closedAt !== undefined);
    await routerCloseWorker(project, next.workerId);
  });
}

test("closing all Workers cancels active and queued runs without settling them and closing Ticket blocks starts", async (t) => {
  const { project, tickets, id, dispatch, release, started, checkProjection } =
    await parallelFixture(t, 2);
  const a = await dispatch("A");
  const b = await dispatch("B");
  await waitFor(() => started.length === 2, "A and B running");
  const c = await dispatch("C");

  await project.tickets.closeWorker(id, c.workerId);
  await project.tickets.closeWorker(id, a.workerId);
  await project.tickets.closeWorker(id, b.workerId);
  assert.equal((await tickets.get(id)).closedAt, undefined, "closing Workers leaves Ticket open");
  assert.deepEqual(
    (await tickets.get(id)).workers.map(({ activity }) => activity),
    ["closed", "closed", "closed"],
  );
  release("A");
  release("B");
  await waitFor(async () => {
    const [la, lb] = await Promise.all([
      project.harness.snapshot(LiveDoc, workerConversationId(a.workerId), BACKGROUND_CONTEXT),
      project.harness.snapshot(LiveDoc, workerConversationId(b.workerId), BACKGROUND_CONTEXT),
    ]);
    return la?.run === undefined && lb?.run === undefined;
  }, "closed runs torn down");
  await waitForTicketWorkerCleanup(project, await tickets.get(id));
  await userCloseTicket(project, id);
  await assert.rejects(dispatch("D"), { code: "ticket_busy" });

  await waitFor(() => isProjectQuiet(project), "all closed and quiet");
  assert.equal(started.length, 2);
  assert.deepEqual(
    (await tickets.get(id)).workers.map(({ closedAt }) => closedAt !== undefined),
    [true, true, true],
  );
  assert.equal(
    (await tickets.get(id)).workers.every((w) => w.reply === undefined),
    true,
  );
  assert.ok(
    (await tickets.get(id)).workers.every((w) => w.closedAt !== undefined && w.reply === undefined),
  );
  await checkProjection();
});
