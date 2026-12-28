import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import { parseNoticeData, type TicketId, WorkerId } from "@eevee/protocol";
import { AgentScheduleDoc } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  newRouterTask,
  openTestProject,
  routerCloseWorker,
  routerCreateTicket,
  routerEditTicket,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("a Worker message notice and normal reply survive restart, inspection, and an idempotent follow-up", async (t) => {
  let messageNotices = 0;
  let followUps = 0;
  let receipt = "";
  const pending: string[] = [];
  let inspected = false;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Ask first."))
        return reply([call("message_router", { message: "Which browser?" })], {
          stopReason: "toolUse",
        });
      if (last?.role === "toolResult" && last.toolName === "message_router") {
        receipt = text;
        return reply("Browser choice pending.");
      }
      if (last?.role === "user" && text.endsWith("Edge.")) {
        followUps++;
        return reply("Tested Edge.");
      }
      if (text.startsWith("[Worker message:") && text.includes("Which browser?")) messageNotices++;
      if (last?.role === "user" && text === "Inspect pending.") {
        return reply(
          [call("read", { path: `eevee:${id}` }), call("read", { path: `eevee:${workerId}` })],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "read" && !inspected) {
        inspected = true;
        for (const message of ctx.messages)
          if (message.role === "toolResult" && message.toolName === "read")
            pending.push(messageText(message));
        return reply("Inspected pending.");
      }
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const { id, workerId } = await startTicket(f.project, {
    title: "Input",
    prompt: "Ask first.",
  });
  await waitFor(
    async () =>
      receipt !== "" &&
      (await f.project.tickets.result(id, workerId)).text === "Browser choice pending.",
    "message_router receipt and normal reply",
  );
  await waitFor(() => isProjectQuiet(f.project), "initial notices handled");
  assert.equal((await f.project.tickets.get(id)).workers[0]?.activity, "idle");

  const p = await f.restart();
  await p.router.send("Inspect pending.");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(pending.length, 2);
  assert.ok(pending.some((text) => text.includes("# Input")));
  assert.ok(
    pending.some(
      (text) => text.includes("Browser choice pending.") && text.includes(`eevee:${workerId}/m-`),
    ),
    pending.join("\n"),
  );

  const target = { kind: "send", workerId } as const;
  const task = newRouterTask();
  const answer = () => routerSendTicket(p, id, target, "Edge.", task);
  await answer();
  await waitFor(() => isProjectQuiet(p), "one report after follow-up");
  assert.equal((await answer()).workerId, workerId);
  await waitFor(() => isProjectQuiet(p), "idempotent follow-up replay");
  assert.equal((await p.tickets.result(id, workerId)).text, "Tested Edge.");
  assert.equal((await p.tickets.get(id)).workers[0]?.closedAt, undefined);
  assert.equal(messageNotices, 1);
  assert.equal(followUps, 1);
  assert.equal(receipt, "Sent to Router.");
  assert.equal((await p.tickets.get(id)).workers.length, 1);
});

test("a steer admitted before reply is delivered once and the open Worker keeps accepting follow-ups", async (t) => {
  const gate = Promise.withResolvers<void>();
  let drafting = false;
  let deliveries = 0;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("Check Edge.")) {
        drafting = true;
        await gate.promise;
        return reply("Edge only.");
      }
      if (text.endsWith("Also check Safari.")) {
        deliveries++;
        return reply("Edge and Safari.");
      }
      if (text.endsWith("Also check Firefox.")) return reply("Firefox too.");
      return reply("Noted.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const { id, workerId } = await startTicket(f.project, {
    title: "Browsers",
    prompt: "Check Edge.",
  });
  await waitFor(() => drafting, "Worker drafting its first answer");
  const { tickets } = f.project;
  const before = newRouterTask();
  const after = newRouterTask();
  const send = (task: number, message = "Also check Safari.") =>
    routerSendTicket(f.project, id, { kind: "send", workerId }, message, task);
  const [first, retry] = await Promise.all([send(before), send(before)]);
  assert.equal(first.workerId, retry.workerId);
  gate.resolve();
  await waitFor(() => isProjectQuiet(f.project), "one reply with both checks");
  const ticket = await tickets.get(id);
  assert.equal((await tickets.result(id, workerId)).text, "Edge and Safari.");
  assert.equal(deliveries, 1);

  const replay = await send(before);
  assert.equal(replay.workerId, workerId);
  assert.deepEqual(await tickets.get(id), ticket, "idempotent taskId replay does not touch Ticket");

  const firstEntry = async () =>
    (
      await f.project.agents.entries(
        { kind: "worker", ticketId: id, workerId },
        { order: "ascending" },
        1,
      )
    ).items[0];
  const convId = (await firstEntry())?.conversationId;
  const followUp = await send(after, "Also check Firefox.");
  assert.equal(followUp.workerId, workerId);
  await waitFor(
    async () => (await tickets.result(id, workerId)).text === "Firefox too.",
    "open Worker follow-up",
  );
  assert.equal((await tickets.get(id)).workers.length, 1);
  assert.equal((await tickets.get(id)).workers[0]?.closedAt, undefined);
  assert.equal((await firstEntry())?.conversationId, convId);
});

test("a failed Worker stays open and recovers via send, while a closed Worker rejects send", async (t) => {
  let failNow = true;
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.includes("Survey the cellar.") && failNow) {
        failNow = false;
        return reply("", { stopReason: "error", errorMessage: "quota exhausted" });
      }
      return reply(text.includes("Try again.") ? "Recovered reply." : "Noted.");
    }, 30),
  });
  t.after(() => f.close());
  const { tickets } = f.project;
  const openFailed = await startTicket(f.project, {
    title: "Survey",
    prompt: "Survey the cellar.",
  });
  await waitFor(
    async () => (await tickets.get(openFailed.id)).workers[0]?.failure !== undefined,
    "failure recorded",
  );
  assert.ok((await tickets.get(openFailed.id)).workers[0]?.failure);
  assert.equal((await tickets.get(openFailed.id)).workers[0]?.closedAt, undefined);
  const recovered = await routerSendTicket(
    f.project,
    openFailed.id,
    { kind: "send", workerId: openFailed.workerId },
    "Try again.",
  );
  assert.equal(recovered.workerId, openFailed.workerId);
  await waitFor(
    async () =>
      (await tickets.result(openFailed.id, openFailed.workerId)).text === "Recovered reply.",
    "recovered reply",
  );
  const afterRecovery = await tickets.get(openFailed.id);
  assert.equal(afterRecovery.workers[0]?.failure, undefined);
  assert.equal(afterRecovery.workers[0]?.closedAt, undefined);

  const { ticket: closed } = await tickets.closeWorker(openFailed.id, openFailed.workerId);
  const before = await tickets.get(openFailed.id);
  assert.ok(before.workers[0]?.closedAt !== undefined);
  await assert.rejects(
    routerSendTicket(
      f.project,
      openFailed.id,
      { kind: "send", workerId: openFailed.workerId },
      "Try again.",
    ),
    { code: "ticket_busy", message: /closed/ },
  );
  assert.deepEqual(await tickets.get(openFailed.id), before);
  assert.ok(closed.closedAt === undefined);
});

test("the first admitted Worker prompt uses the latest brief and preserves queued inputs after closing a Worker", async () => {
  const gate = Promise.withResolvers<void>();
  let occupied = false;
  let workerId = WorkerId.from(1);
  const seen: string[][] = [];
  const fixture = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    responses: fauxResponses(async (ctx) => {
      const m = lastNonSystem(ctx);
      const text = m ? messageText(m) : "";
      if (text.endsWith("hold-slot")) {
        occupied = true;
        await gate.promise;
        return reply("Released.");
      }
      if (text === "add guidance") {
        return reply([call("worker", { action: "send", workerId, message: "Check examples." })], {
          stopReason: "toolUse",
        });
      }
      if (text.endsWith("Only Markdown.")) {
        seen.push(
          ctx.messages
            .filter((x) => x.role === "user" && !messageText(x).startsWith("Today:"))
            .map(messageText),
        );
      }
      return reply("Finished.");
    }),
  });
  const p = fixture.project;
  try {
    await startTicket(p, { title: "A", prompt: "hold-slot" });
    await waitFor(() => occupied, "slot in use");
    const b = await routerCreateTicket(p, { content: "# Guide\n\n- [ ] Examples\n" });
    const id = b.id;
    const first = await routerSendTicket(
      p,
      id,
      { kind: "start", profile: "Balanced", title: "Guide first" },
      "Superseded.",
    );
    workerId = first.workerId;
    await waitFor(
      async () =>
        ((await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? []).some(
          (item) => item.conversationId === workerConversationId(workerId),
        ),
      "queued",
    );
    await routerCloseWorker(p, workerId);
    await assert.rejects(routerSendTicket(p, id, { kind: "send", workerId }, "Only docs."), {
      code: "ticket_busy",
    });
    const idleSummary = (await p.snapshot()).tickets.find((row) => row.id === id);
    assert.equal(idleSummary?.activity, undefined);
    const replacement = await routerSendTicket(
      p,
      id,
      { kind: "start", profile: "Balanced", title: "Documentation" },
      "Only docs.",
    );
    workerId = replacement.workerId;
    await p.router.send("add guidance");
    await waitFor(
      async () =>
        ((await p.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items ?? []).filter(
          (item) => item.conversationId === workerConversationId(workerId),
        ).length >= 2,
      "router guidance queued",
    );
    await routerEditTicket(p, id, { oldText: "# Guide", newText: "# Guide\n\nCurrent" });
    await routerSendTicket(p, id, { kind: "send", workerId }, "Only Markdown.");
    gate.resolve();
    await waitFor(() => isProjectQuiet(p), "quiet");
    assert.ok(seen.length > 0);
    const combined = seen.at(-1) ?? [];
    const positions = [
      `[Router]\n<ticket id="${id}" title="Guide">\n# Guide\n\nCurrent\n\n- [ ] Examples\n</ticket>\n\n[Assignment]\nOnly docs.`,
      "[Router]\nCheck examples.",
      "[Router]\nOnly Markdown.",
    ].map((needle) => combined.indexOf(needle));
    const [firstPos, secondPos, thirdPos] = positions;
    assert.ok(
      firstPos !== undefined &&
        secondPos !== undefined &&
        thirdPos !== undefined &&
        firstPos >= 0 &&
        secondPos > firstPos &&
        thirdPos > secondPos,
      JSON.stringify(combined),
    );
    assert.ok(!combined.some((text) => text.includes("Superseded.")));
    const { items } = await p.agents.entries(
      { kind: "worker", ticketId: id, workerId },
      { order: "ascending" },
      30,
    );
    assert.deepEqual(
      items
        .filter((e) => e.kind === "pi.user" || e.kind === "eevee.router-message")
        .map((e) => e.kind),
      ["eevee.router-message", "eevee.router-message", "eevee.router-message"],
    );
  } finally {
    gate.resolve();
    await fixture.close();
  }
});

test("a Worker message notice and user guidance steer the same busy Router turn", async () => {
  const chat = Promise.withResolvers<void>();
  const workerReplyGate = Promise.withResolvers<void>();
  let busy = false;
  let workerFinishedModel = false;
  let recorded = false;
  let id: TicketId;
  let workerId = WorkerId.from(1);
  const batches: string[][] = [];
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const isWorker = ctx.messages.some(
        (message) => message.role === "user" && messageText(message).includes("Ask while working."),
      );
      const m = lastNonSystem(ctx);
      const text = m ? messageText(m) : "";
      if (isWorker) {
        if (text.endsWith("Ask while working.")) {
          return reply([call("message_router", { message: "Keep the old API?" })], {
            stopReason: "toolUse",
          });
        }
        if (m?.role === "toolResult" && m.toolName === "message_router") {
          await workerReplyGate.promise;
          workerFinishedModel = true;
          return reply("Kept API after follow-up.");
        }
        return reply("Worker done.");
      }
      if (text === "chat") {
        busy = true;
        await chat.promise;
        return reply([call("ticket", { action: "list" })], { stopReason: "toolUse" });
      }
      const users = ctx.messages.filter((message) => message.role === "user").map(messageText);
      if (
        !recorded &&
        users.some((message) => message.endsWith("Keep the old API?")) &&
        users.includes("user first")
      ) {
        recorded = true;
        batches.push(users);
      }
      return reply([call("end_turn", {})], { stopReason: "toolUse" });
    }),
  });
  const p = f.project;
  try {
    await p.router.send("chat");
    await waitFor(() => busy, "user chatting");
    const b = await startTicket(p, { title: "API", prompt: "Ask while working." });
    id = b.id;
    workerId = b.workerId;
    await waitFor(
      async () =>
        !!(await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT))?.items.some(
          (item) => item.entry?.kind === "eevee.notice",
        ),
      "Worker message notice queued",
    );
    assert.equal((await p.tickets.get(id)).workers[0]?.activity, "running");
    assert.deepEqual(await p.questions.list(), []);
    await p.router.send("user first");
    const pending = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    assert.deepEqual(
      pending?.items.map((item) => item.mode),
      ["steer", "steer"],
    );
    chat.resolve();
    await waitFor(() => batches.length === 1, "Router consumed both steers together");
    assert.equal(workerFinishedModel, false);
    workerReplyGate.resolve();
    await waitFor(() => isProjectQuiet(p), "finished");
    assert.equal(batches.length, 1);
    assert.match(batches[0]?.at(-2) ?? "", /Keep the old API\?$/);
    assert.equal(batches[0]?.at(-1), "user first");
    assert.equal((await p.tickets.result(id, workerId)).text, "Kept API after follow-up.");
    const entries = await p.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
    assert.deepEqual(
      entries.items
        .filter((e) => e.kind === "eevee.notice")
        .map((e) => parseNoticeData(e.data)?.type),
      ["ticket_message", "worker_replies"],
    );
  } finally {
    chat.resolve();
    workerReplyGate.resolve();
    await f.close();
  }
});

test("a blank message_router call is rejected and closing Worker keeps its queued notice without a reply", async () => {
  const chat = Promise.withResolvers<void>();
  const lateReply = Promise.withResolvers<void>();
  let busy = false;
  let invalid = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const isWorker = ctx.messages.some(
        (message) => message.role === "user" && messageText(message).includes("Send two."),
      );
      const m = lastNonSystem(ctx);
      const text = m ? messageText(m) : "";
      if (isWorker) {
        if (text.endsWith("Send two.")) {
          return reply([call("message_router", { message: "   " })], { stopReason: "toolUse" });
        }
        if (m?.role === "toolResult" && m.toolName === "message_router" && m.isError) {
          invalid = true;
          return reply([call("message_router", { message: "Old message" })], {
            stopReason: "toolUse",
          });
        }
        if (m?.role === "toolResult" && m.toolName === "message_router" && !m.isError) {
          await lateReply.promise;
          return reply("Must not publish after close.");
        }
        return reply("Worker fallback.");
      }
      if (text === "chat") {
        busy = true;
        await chat.promise;
        return reply("Done chatting.");
      }
      return reply("Noted.");
    }),
  });
  const p = f.project;
  try {
    await p.router.send("chat");
    await waitFor(() => busy, "user chatting");
    const b = await startTicket(p, { title: "Message", prompt: "Send two." });
    const id = b.id;
    await waitFor(
      async () =>
        invalid &&
        !!(await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT))?.items.some(
          (item) => item.entry?.kind === "eevee.notice",
        ),
      "Worker message notice queued",
    );
    assert.equal((await p.tickets.get(id)).workers[0]?.activity, "running");
    await routerCloseWorker(p, b.workerId);
    lateReply.resolve();
    chat.resolve();
    await waitFor(() => isProjectQuiet(p), "settled");
    assert.equal((await p.tickets.get(id)).closedAt, undefined);
    const worker = (await p.tickets.get(id)).workers[0];
    assert.ok(worker && worker.closedAt !== undefined && worker.activity === "closed");
    const entries = await p.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
    const types = entries.items
      .filter((e) => e.kind === "eevee.notice")
      .map((e) => parseNoticeData(e.data)?.type);
    assert.deepEqual(types, ["ticket_message"]);
    assert.ok(
      entries.items.some((e) => e.model?.some((x) => messageText(x).includes("Old message"))),
    );
  } finally {
    lateReply.resolve();
    chat.resolve();
    await f.close();
  }
});

async function routerReportRound() {
  const hold = Promise.withResolvers<void>();
  let started = false;
  let interrupted = false;
  let prior: string[] | undefined;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx, options) => {
      const m = lastNonSystem(ctx);
      const text = m ? messageText(m) : "";
      if (text.endsWith("Start report.")) return reply("Background finding.");
      if (text.startsWith("[Worker ") && text.includes("Background finding.")) {
        started = true;
        options?.signal?.addEventListener(
          "abort",
          () => {
            interrupted = true;
            hold.resolve();
          },
          { once: true },
        );
        await hold.promise;
        return interrupted ? reply("", { stopReason: "aborted" }) : reply("Uninterrupted.");
      }
      if (text === "New direction" || text === "Afterwards") {
        prior = ctx.messages
          .filter((x) => x.role === "user")
          .map(messageText)
          .filter((s) => s.includes("Background finding."));
      }
      return reply("User answered.");
    }),
  });
  return { f, hold, state: () => ({ started, interrupted, prior }) };
}

test("a user steer never interrupts the Router's notification generation and is answered next", async () => {
  const { f, hold, state } = await routerReportRound();
  try {
    const p = f.project;
    const b = await startTicket(p, { title: "Notes", prompt: "Start report." });
    await waitFor(() => state().started, "Router handling Worker report");
    await p.router.send("New direction");
    assert.equal(state().interrupted, false);
    hold.resolve();
    await waitFor(() => state().prior !== undefined, "user gets the next request");
    await waitFor(() => isProjectQuiet(p), "quiet");
    assert.equal(state().prior?.length, 1);
    assert.ok(state().prior?.[0]?.includes(b.id));
    const texts = (
      await p.agents.entries({ kind: "router" }, { order: "ascending" }, 50)
    ).items.flatMap((e) => (e.model ?? []).map((m) => `${m.role}:${messageText(m)}`));
    const answer = texts.indexOf("assistant:Uninterrupted.");
    const user = texts.indexOf("user:New direction");
    assert.ok(answer >= 0 && answer < user && user < texts.indexOf("assistant:User answered."));
  } finally {
    hold.resolve();
    await f.close();
  }
});

test("a user follow-up waits for the Router's notification generation", async () => {
  const { f, hold, state } = await routerReportRound();
  try {
    const p = f.project;
    await startTicket(p, { title: "Notes", prompt: "Start report." });
    await waitFor(() => state().started, "Router handling Worker report");
    await p.router.send("Afterwards", { mode: "followUp" });
    assert.equal(state().interrupted, false);
    hold.resolve();
    await waitFor(() => isProjectQuiet(p), "quiet");
    const texts = (
      await p.agents.entries({ kind: "router" }, { order: "ascending" }, 50)
    ).items.flatMap((e) => (e.model ?? []).map((m) => `${m.role}:${messageText(m)}`));
    const report = texts.findIndex((t) => t.includes("Background finding."));
    const answer = texts.indexOf("assistant:Uninterrupted.");
    const user = texts.indexOf("user:Afterwards");
    assert.ok(report >= 0 && report < answer && answer < user);
  } finally {
    hold.resolve();
    await f.close();
  }
});
