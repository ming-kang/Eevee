import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { parseNoticeData } from "@eevee/protocol";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("a Worker waits across restart for one reply and a late message identifies its report", async (t) => {
  const storage = new MemoryStorage();
  storage.close = async () => {};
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
          call("worker", { action: "read", id: conversationId }),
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
    if (text === "Edge.") {
      answers++;
      const result = ctx.messages.find((message) => message.role === "toolResult");
      if (result?.role === "toolResult" && !result.isError) receipt = messageText(result);
      return reply("Tested Edge.");
    }
    return reply("Noted.");
  });
  const f = await openTestProject({ storage, responses });
  t.after(() => f.close());
  const { id, conversationId } = await startTicket(f.project, {
    title: "Input",
    prompt: "Ask first.",
  });
  await waitFor(
    async () => questions === 1 && (await f.project.snapshot()).router.activity !== "running",
    "Router got question",
  );
  assert.equal(premature, 0);
  assert.equal((await f.project.tickets.get(id)).status, "running");
  await f.project.close();
  const g = await openTestProject({
    dir: f.dir,
    storage,
    configCell: f.config,
    faux: f.faux,
    models: f.models,
  });
  t.after(() => g.close());
  const p = g.project;
  await p.router.send("Inspect pending.");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(pending.length, 2);
  for (const text of pending) assert.match(text, /Awaiting reply: Which browser\?/);
  const target = { kind: "send", conversationId } as const;
  const answer = () =>
    p.tickets.send(id, target, "Edge.", BACKGROUND_CONTEXT, {
      request: { requestId: "reply", fingerprint: "Edge." },
    });
  assert.equal((await answer()).run, 1);
  await waitFor(() => isProjectQuiet(p), "one report after reply");
  assert.equal((await answer()).reportId, undefined);
  const before = await p.tickets.get(id);
  const late = await p.tickets.send(id, target, "Another check.");
  assert.equal(late.reportId, "R-00001");
  assert.equal(late.run, 1);
  assert.deepEqual(late.ticket, before);
  assert.equal((await p.tickets.result(id, 1)).text, "Tested Edge.");
  assert.equal(questions, 1);
  assert.equal(answers, 1);
  assert.equal(receipt, "Reply received.");
  assert.equal(premature, 0);
  assert.equal((await p.tickets.results(id)).results.length, 1);
});

test("a follow-up admitted before the report replaces the draft, but a late send cannot reopen it", async (t) => {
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
      if (text === "Also check Safari.") {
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
  const { id, conversationId } = await startTicket(f.project, {
    title: "Browsers",
    prompt: "Check Edge.",
  });
  await waitFor(() => drafting, "Worker drafting its first answer");
  const { tickets } = f.project;
  const send = (requestId: string) =>
    tickets.send(id, { kind: "send", conversationId }, "Also check Safari.", BACKGROUND_CONTEXT, {
      mode: "followUp",
      request: { requestId, fingerprint: "Safari" },
    });
  const [first, retry] = await Promise.all([send("before"), send("before")]);
  assert.equal(first.reportId, undefined);
  assert.equal(retry.ticket.revision, first.ticket.revision);
  gate.resolve();
  await waitFor(() => isProjectQuiet(f.project), "one report with both checks");
  const ticket = await tickets.get(id);
  assert.equal((await tickets.result(id, 1)).text, "Edge and Safari.");
  assert.equal(deliveries, 1);
  assert.equal((await send("before")).reportId, undefined);
  const late = await send("after");
  assert.equal(late.reportId, "R-00001");
  assert.deepEqual(await send("after"), late);
  assert.deepEqual(await tickets.get(id), ticket);
  assert.equal((await tickets.results(id)).results.length, 1);
});

test("the first admitted Worker prompt uses the latest brief and preserves each queued sender after replacing a stopped Worker", async () => {
  const gate = Promise.withResolvers<void>();
  let occupied = false;
  let id = "";
  let conversationId = 0;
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
              id: conversationId,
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
    const b = await p.tickets.create({
      title: "Guide",
      body: "Old",
      todos: [{ text: "Examples" }],
    });
    id = b.id;
    const first = await p.tickets.send(id, { kind: "start", title: b.title }, "Superseded.");
    conversationId = first.conversationId;
    await waitFor(
      async () => (await p.tickets.events(id)).events.some((e) => e.type === "run.queued"),
      "queued",
    );
    await p.tickets.update(id, { status: "stopped", conversationId, run: first.run });
    await assert.rejects(p.tickets.send(id, { kind: "send", conversationId }, "Only docs."), {
      code: "ticket_busy",
    });
    await p.tickets.update(id, {
      status: "draft",
      expectedRevision: (await p.tickets.get(id)).revision,
    });
    const replacement = await p.tickets.send(
      id,
      { kind: "start", title: "Documentation" },
      "Only docs.",
    );
    conversationId = replacement.conversationId;
    assert.notEqual(first.conversationId, conversationId);
    await p.router.send("add guidance");
    await waitFor(
      async () =>
        (await p.tickets.events(id)).events.some(
          (e) => e.type === "run.steered" && e.data.by === "router",
        ),
      "router guidance",
    );
    await p.tickets.update(id, { body: "Current" });
    await p.tickets.send(id, { kind: "send", conversationId }, "Only Markdown.");
    gate.resolve();
    await waitFor(() => isProjectQuiet(p), "quiet");
    assert.deepEqual(seen, [
      [
        '<ticket title="Guide">\nCurrent\n\nTo-dos:\n- [ ] t1 Examples\n</ticket>\n\nOnly docs.',
        "[Router]\nCheck examples.",
        "Only Markdown.",
      ],
    ]);
    const { items } = await p.tickets.entries(id, conversationId, { order: "ascending" }, 30);
    assert.deepEqual(
      items
        .filter((e) => e.kind === "pi.user" || e.kind === "eevee.router-message")
        .map((e) => e.kind),
      ["pi.user", "eevee.router-message", "pi.user"],
    );
  } finally {
    gate.resolve();
    await fixture.close();
  }
});

test("Worker can ask Router mid-run without interrupting the user, leaking ids, or producing a second report", async () => {
  const chat = Promise.withResolvers<void>();
  let busy = false;
  let premature = false;
  let id = "";
  let conversationId = 0;
  const order: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const m = lastNonSystem(ctx);
      const text = m ? messageText(m) : "";
      if (text === "chat") {
        busy = true;
        await chat.promise;
        return reply([call("today", { action: "read" })], { stopReason: "toolUse" });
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
              id: conversationId,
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
    conversationId = b.conversationId;
    await waitFor(
      async () =>
        !!(await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT))?.items.length,
      "worker question",
    );
    assert.equal(premature, false);
    assert.equal((await p.tickets.get(id)).status, "running");
    assert.deepEqual(await p.inbox.list(), []);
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
    const t = await p.tickets.get(id);
    assert.equal(t.workers[0]?.n, 1);
    assert.equal((await p.tickets.result(id, 1)).text, "Kept API.");
    const entries = await p.router.entries({ order: "ascending" }, 100);
    assert.deepEqual(
      entries.items
        .filter((e) => e.kind === "eevee.notice")
        .map((e) => parseNoticeData(e.data)?.type),
      ["ticket_message", "ticket_reports"],
    );
  } finally {
    chat.resolve();
    await f.close();
  }
});

test("a blank Worker message is rejected and a pending one is withdrawn when the user stops the Ticket", async () => {
  const chat = Promise.withResolvers<void>();
  let busy = false;
  let invalid = false;
  let id = "";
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
    await p.tickets.update(id, {
      status: "stopped",
      conversationId: b.conversationId,
      run: b.worker.n,
    });
    chat.resolve();
    await waitFor(() => isProjectQuiet(p), "settled");
    assert.equal((await p.tickets.get(id)).status, "stopped");
    const entries = await p.router.entries({ order: "ascending" }, 100);
    const types = entries.items
      .filter((e) => e.kind === "eevee.notice")
      .map((e) => parseNoticeData(e.data)?.type);
    assert.ok(!types.includes("ticket_message"));
    assert.ok(types.includes("ticket_reports"));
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
      if (text.startsWith("Ticket tk-") && text.includes("Background finding.")) {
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
