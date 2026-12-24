import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import { parseNoticeData, type TicketId, ticketActivity, WorkerId } from "@eevee/protocol";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  nextRouterDispatch,
  openTestProject,
  type RouterDispatch,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  saveReport,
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
    if (last?.role === "toolResult") premature++;
    if (text.endsWith("\nEdge.")) {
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
  assert.equal(ticketActivity(await f.project.tickets.get(id)), "running");
  const p = await f.restart();
  await p.router.send("Inspect pending.");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(pending.length, 2);
  for (const text of pending) assert.match(text, /Awaiting reply: Which browser\?/);
  const target = { kind: "send", workerId } as const;
  const dispatch = nextRouterDispatch();
  const answer = () => routerSendTicket(p, id, target, "Edge.", dispatch);
  await answer();
  await waitFor(() => isProjectQuiet(p), "one report after reply");
  assert.equal((await answer()).workerId, workerId);
  await saveReport(p, id, workerId);
  assert.equal((await p.tickets.result(id, workerId)).text, "Tested Edge.");
  assert.equal(questions, 1);
  assert.equal(answers, 1);
  assert.equal(receipt, "Reply received.");
  assert.equal(premature, 0);
  assert.equal((await p.tickets.results(id)).results.length, 1);
});

test("a message admitted before the reply replaces the draft, but one after a saved report is refused", async (t) => {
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
  const before = nextRouterDispatch();
  const after = nextRouterDispatch();
  const send = (dispatch: RouterDispatch) =>
    routerSendTicket(f.project, id, { kind: "send", workerId }, "Also check Safari.", dispatch);
  const [first, retry] = await Promise.all([send(before), send(before)]);
  assert.equal(retry.ticket.revision, first.ticket.revision);
  gate.resolve();
  await waitFor(() => isProjectQuiet(f.project), "one reply with both checks");
  await saveReport(f.project, id, workerId);
  const ticket = await tickets.get(id);
  assert.equal((await tickets.result(id, workerId)).text, "Edge and Safari.");
  assert.equal(deliveries, 1);
  assert.equal((await send(before)).workerId, workerId);
  assert.deepEqual(await tickets.get(id), ticket);
  await assert.rejects(send(after), { code: "ticket_busy", message: /already has a saved report/ });
  assert.deepEqual(await tickets.get(id), ticket);
  assert.equal((await tickets.results(id)).results.length, 1);
});

test("a failed or stopped Worker takes no more messages and stays as it ended", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 1 } },
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      return last && messageText(last).endsWith("Survey the cellar.")
        ? reply("", { stopReason: "error", errorMessage: "quota exhausted" })
        : reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const { tickets } = f.project;
  const failed = await startTicket(f.project, { title: "Survey", prompt: "Survey the cellar." });
  await waitFor(() => isProjectQuiet(f.project), "failure");
  const stopped = await startTicket(f.project, { title: "Later", prompt: "Look around." });
  await waitFor(() => isProjectQuiet(f.project), "reply");
  await tickets.stop(stopped.id, { status: "stopped", workerId: stopped.workerId });
  await waitFor(() => isProjectQuiet(f.project), "stop");
  for (const [{ id, workerId }, message] of [
    [failed, /failed, so its assignment is over/],
    [stopped, /was stopped, so its assignment is over/],
  ] as const) {
    const before = await tickets.get(id);
    await assert.rejects(
      routerSendTicket(f.project, id, { kind: "send", workerId }, "Try again."),
      { code: "ticket_busy", message },
    );
    assert.deepEqual(await tickets.get(id), before);
  }
});

test("the first admitted Worker prompt uses the latest brief and preserves each queued sender after replacing a stopped Worker", async () => {
  const gate = Promise.withResolvers<void>();
  let occupied = false;
  let id: TicketId;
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
        return reply(
          [
            call("worker", {
              action: "send",
              workerId,
              message: "Check examples.",
            }),
          ],
          {
            stopReason: "toolUse",
          },
        );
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
    const b = await routerCreateTicket(p, {
      title: "Guide",
      body: "Old",
      todos: [{ text: "Examples" }],
    });
    id = b.id;
    const first = await routerSendTicket(p, id, { kind: "start", title: b.title }, "Superseded.");
    workerId = first.workerId;
    await waitFor(
      async () => (await p.tickets.events(id)).events.some((e) => e.type === "run.queued"),
      "queued",
    );
    await p.tickets.stop(id, { status: "stopped", workerId });
    await assert.rejects(routerSendTicket(p, id, { kind: "send", workerId }, "Only docs."), {
      code: "ticket_busy",
    });
    assert.equal(ticketActivity(await p.tickets.get(id)), undefined);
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
        (await p.tickets.events(id)).events.some(
          (e) => e.type === "run.steered" && e.data.by === "router",
        ),
      "router guidance",
    );
    await routerUpdateTicket(p, id, { body: "Current" });
    await routerSendTicket(p, id, { kind: "send", workerId }, "Only Markdown.");
    gate.resolve();
    await waitFor(() => isProjectQuiet(p), "quiet");
    assert.deepEqual(seen, [
      [
        '[Router]\n<ticket title="Guide">\nCurrent\n\nTo-dos:\n- [ ] todo-1 Examples\n</ticket>\n\n[Assignment]\nOnly docs.',
        "[Router]\nCheck examples.",
        "[Router]\nOnly Markdown.",
      ],
    ]);
    const { items } = await p.tickets.entries(id, workerId, { order: "ascending" }, 30);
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

test("Worker can ask Router mid-run without interrupting the user, leaking ids, or producing a second reply", async () => {
  const chat = Promise.withResolvers<void>();
  let busy = false;
  let premature = false;
  let id: TicketId;
  let workerId = WorkerId.from(1);
  const order: string[] = [];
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
      if (
        m?.role === "toolResult" &&
        m.toolName === "ask_router" &&
        ctx.messages.some((x) => x.role === "user" && messageText(x).endsWith("Ask while working."))
      ) {
        premature = true;
        return reply("Interim only.");
      }
      if (text === "user first") {
        order.push("user");
        return reply("Answer for user.");
      }
      if (text.endsWith("Keep the old API?")) {
        order.push("worker");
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
      if (text === "[Router]\nKeep it.") return reply("Kept API.");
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
    assert.equal(premature, false);
    assert.equal(ticketActivity(await p.tickets.get(id)), "running");
    assert.deepEqual(await p.questions.list(), []);
    await p.router.send("user first");
    const pending = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    assert.deepEqual(
      pending?.items.map((item) => item.mode),
      ["followUp", "steer"],
    );
    chat.resolve();
    await waitFor(
      async () =>
        (await p.tickets.events(id)).events.some(
          (e) => e.type === "run.steered" && e.data.by === "router",
        ),
      "live response",
    );
    await waitFor(() => isProjectQuiet(p), "finished");
    assert.equal(premature, false);
    assert.deepEqual(order, ["user", "worker"]);
    assert.equal((await p.tickets.result(id, workerId)).text, "Kept API.");
    const entries = await p.router.entries({ order: "ascending" }, 100);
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

test("a blank Worker message is rejected and a pending one is withdrawn when the user stops the Worker", async () => {
  const chat = Promise.withResolvers<void>();
  let busy = false;
  let invalid = false;
  let id: TicketId;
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
        return reply([call("ask_router", { question: "   " })], {
          stopReason: "toolUse",
        });
      }
      if (m?.role === "toolResult" && m.toolName === "ask_router" && m.isError) {
        invalid = true;
        return reply([call("ask_router", { question: "Old question" })], {
          stopReason: "toolUse",
        });
      }
      return reply("Ack.");
    }),
  });
  const p = f.project;
  try {
    await p.router.send("chat");
    await waitFor(() => busy, "user chatting");
    const b = await startTicket(p, { title: "Ask", prompt: "Ask twice." });
    id = b.id;
    await waitFor(
      async () =>
        invalid &&
        !!(await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT))?.items.length,
      "worker messages",
    );
    await p.tickets.stop(id, {
      status: "stopped",
      workerId: b.workerId,
    });
    chat.resolve();
    await waitFor(() => isProjectQuiet(p), "settled");
    assert.equal(ticketActivity(await p.tickets.get(id)), undefined);
    assert.equal((await p.tickets.get(id)).workers[0]?.status, "stopped");
    const entries = await p.router.entries({ order: "ascending" }, 100);
    const types = entries.items
      .filter((e) => e.kind === "eevee.notice")
      .map((e) => parseNoticeData(e.data)?.type);
    assert.ok(!types.includes("ticket_message"));
    assert.ok(types.includes("worker_replies"));
    assert.ok(
      !entries.items.some((e) => e.model?.some((x) => messageText(x).includes("Old question"))),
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
    const notices = (await p.router.entries({ order: "ascending" }, 50)).items.filter(
      (e) => e.kind === "eevee.notice",
    );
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
    await p.router.send("Afterwards", BACKGROUND_CONTEXT, { mode: "followUp" });
    assert.equal(state().interrupted, false);
    hold.resolve();
    await waitFor(() => isProjectQuiet(p), "quiet");
    const texts = (await p.router.entries({ order: "ascending" }, 50)).items.flatMap((e) =>
      (e.model ?? []).map((m) => `${m.role}:${messageText(m)}`),
    );
    const report = texts.findIndex((t) => t.includes("Background finding."));
    const answer = texts.indexOf("assistant:Uninterrupted.");
    const user = texts.indexOf("user:Afterwards");
    assert.ok(report >= 0 && report < answer && answer < user);
  } finally {
    hold.resolve();
    await f.close();
  }
});
