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

test("a Worker waits across restart for one reply and a late message identifies its report", async (t) => {
  let questions = 0;
  let answers = 0;
  let premature = 0;
  let receipt: string | undefined;
  const pending: string[] = [];
  const responses = fauxResponses((ctx) => {
    const last = lastNonSystem(ctx);
    const text = last ? messageText(last) : "";
    if (text.endsWith("Ask first."))
      return reply([call("ask_router", { question: "Which browser?" })], {
        stopReason: "toolUse",
      });
    if (last?.role === "user" && text === "Inspect pending.")
      return reply(
        [
          call("ticket", { action: "read", ticketId: id }),
          call("worker", { action: "read", workerId }),
        ],
        { stopReason: "toolUse" },
      );
    if (last?.role === "toolResult" && last.toolName === "worker") {
      for (const message of ctx.messages)
        if (message.role === "toolResult" && ["ticket", "worker"].includes(message.toolName))
          pending.push(messageText(message));
      return reply("Noted.");
    }
    if (text.endsWith("Which browser?")) questions++;
    if (last?.role === "toolResult" && last.toolName !== "ask_router") premature++;
    if (last?.role === "toolResult" && last.toolName === "ask_router" && text.trim() === "Edge.") {
      answers++;
      const result = ctx.messages.find((message) => message.role === "toolResult");
      if (result?.role === "toolResult" && !result.isError) receipt = messageText(result);
      return reply("Tested Edge.");
    }
    return reply("Noted.");
  });
  const f = await openTestProject({ responses });
  t.after(() => f.close());
  const { id, workerId } = await startTicket(f.project, {
    title: "Input",
    prompt: "Ask first.",
  });
  await waitFor(
    async () => questions === 1 && (await f.project.snapshot()).router.activity !== "running",
    "Router got question",
  );
  assert.equal(premature, 0);
  assert.equal((await f.project.tickets.get(id)).workers[0]?.activity, "waiting");
  const p = await f.restart();
  await p.router.send("Inspect pending.");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(pending.length, 2);
  for (const text of pending) assert.match(text, /Awaiting reply: Which browser\?/);
  const target = { kind: "send", workerId } as const;
  const task = newRouterTask();
  const answer = () => routerSendTicket(p, id, target, "Edge.", task);
  await answer();
  await waitFor(() => isProjectQuiet(p), "one report after reply");
  assert.equal((await answer()).workerId, workerId);
  await waitFor(() => isProjectQuiet(p), "answer replay");
  assert.equal((await p.tickets.result(id, workerId)).text, "Tested Edge.");
  assert.equal((await p.tickets.get(id)).workers[0]?.closedAt, undefined);
  assert.equal(questions, 1);
  assert.equal(answers, 1);
  assert.equal(receipt, "Edge.");
  assert.equal(premature, 0);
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
      { kind: "start", title: "Guide first" },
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
      { kind: "start", title: "Documentation" },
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

test("a Worker question and user guidance steer the same Router turn and yield one Worker reply", async () => {
  const chat = Promise.withResolvers<void>();
  let busy = false;
  let id: TicketId;
  let workerId = WorkerId.from(1);
  const batches: string[][] = [];
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const m = lastNonSystem(ctx);
      const text = m ? messageText(m) : "";
      if (text === "chat") {
        busy = true;
        await chat.promise;
        return reply([call("ticket", { action: "list" })], { stopReason: "toolUse" });
      }
      if (text.endsWith("Ask while working.")) {
        return reply([call("ask_router", { question: "Keep the old API?" })], {
          stopReason: "toolUse",
        });
      }
      if (text === "user first" || text.endsWith("Keep the old API?")) {
        batches.push(ctx.messages.filter((message) => message.role === "user").map(messageText));
        return reply(
          [
            call("worker", {
              action: "send",
              workerId,
              message: "Keep it.",
            }),
          ],
          {
            stopReason: "toolUse",
          },
        );
      }
      if (m?.role === "toolResult" && m.toolName === "ask_router" && text.trim() === "Keep it.")
        return reply("Kept API.");
      return reply("Ack.");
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
        !!(await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT))?.items.length,
      "worker question",
    );
    assert.equal((await p.tickets.get(id)).workers[0]?.activity, "waiting");
    assert.deepEqual(await p.questions.list(), []);
    await p.router.send("user first");
    const pending = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    assert.deepEqual(
      pending?.items.map((item) => item.mode),
      ["steer", "steer"],
    );
    chat.resolve();
    await waitFor(() => isProjectQuiet(p), "finished");
    assert.equal(batches.length, 1);
    assert.match(batches[0]?.at(-2) ?? "", /Keep the old API\?$/);
    assert.equal(batches[0]?.at(-1), "user first");
    assert.equal((await p.tickets.result(id, workerId)).text, "Kept API.");
    const entries = await p.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
    assert.deepEqual(
      entries.items
        .filter((e) => e.kind === "eevee.notice")
        .map((e) => parseNoticeData(e.data)?.type),
      ["ticket_message", "worker_replies"],
    );
  } finally {
    chat.resolve();
    await f.close();
  }
});

test("a blank Worker question is rejected and closing Worker does not withdraw its queued question notice", async () => {
  const chat = Promise.withResolvers<void>();
  let busy = false;
  let invalid = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const m = lastNonSystem(ctx);
      const text = m ? messageText(m) : "";
      if (text === "chat") {
        busy = true;
        await chat.promise;
        return reply("Done chatting.");
      }
      if (text.endsWith("Ask twice.")) {
        return reply([call("ask_router", { question: "   " })], { stopReason: "toolUse" });
      }
      if (m?.role === "toolResult" && m.toolName === "ask_router" && m.isError) {
        invalid = true;
        return reply([call("ask_router", { question: "Old question" })], { stopReason: "toolUse" });
      }
      if (text.startsWith("[Ticket ")) return toolEnd();
      return reply("Ack.");
    }),
  });
  function toolEnd() {
    return reply([call("end_turn", {})], { stopReason: "toolUse" });
  }
  const p = f.project;
  try {
    await p.router.send("chat");
    await waitFor(() => busy, "user chatting");
    const b = await startTicket(p, { title: "Ask", prompt: "Ask twice." });
    const id = b.id;
    await waitFor(
      async () =>
        invalid &&
        !!(await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT))?.items.some(
          (item) => item.entry?.kind === "eevee.notice",
        ),
      "worker question notice queued",
    );
    await routerCloseWorker(p, b.workerId);
    chat.resolve();
    await waitFor(() => isProjectQuiet(p), "settled");
    assert.equal((await p.tickets.get(id)).closedAt, undefined);
    const worker = (await p.tickets.get(id)).workers[0];
    assert.ok(worker && worker.closedAt !== undefined && worker.activity === "closed");
    const entries = await p.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
    const types = entries.items
      .filter((e) => e.kind === "eevee.notice")
      .map((e) => parseNoticeData(e.data)?.type);
    assert.ok(
      types.includes("ticket_message"),
      "queued notice not withdrawn from pi Inbox on close",
    );
    assert.ok(
      !types.includes("worker_replies"),
      "Router close does not fabricate a stopped reply notice",
    );
    assert.ok(
      entries.items.some((e) => e.model?.some((x) => messageText(x).includes("Old question"))),
    );
  } finally {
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

test("a user steer takes over a notification-only Router generation and keeps the report in context once", async () => {
  const { f, hold, state } = await routerReportRound();
  try {
    const p = f.project;
    const b = await startTicket(p, { title: "Notes", prompt: "Start report." });
    await waitFor(() => state().started, "Router handling Worker report");
    await p.router.send("New direction");
    await waitFor(
      () => state().prior !== undefined,
      "user gets the next request before the background answer",
      2000,
    );
    assert.equal(state().interrupted, true);
    assert.equal(state().prior?.length, 1);
    assert.ok(state().prior?.[0]?.includes(b.id));
    await waitFor(() => isProjectQuiet(p), "quiet after interrupt");
    const notices = (
      await p.agents.entries({ kind: "router" }, { order: "ascending" }, 50)
    ).items.filter((e) => e.kind === "eevee.notice");
    assert.equal(notices.length, 1);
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
