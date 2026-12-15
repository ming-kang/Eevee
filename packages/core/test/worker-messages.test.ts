import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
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

test("the first admitted Worker prompt uses the latest brief and preserves each queued sender across stop and resume", async () => {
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
            call("ticket", {
              action: "send",
              ticketId: id,
              target: { kind: "continue", conversationId },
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
    const first = await p.tickets.send(
      id,
      { kind: "new", title: b.title, assignment: b.title },
      "Superseded.",
    );
    conversationId = first.conversationId;
    await waitFor(
      async () => (await p.tickets.events(id)).events.some((e) => e.type === "run.queued"),
      "queued",
    );
    await p.tickets.update(id, { status: "stopped", conversationId, run: first.run });
    const resumed = await p.tickets.send(id, { kind: "continue", conversationId }, "Only docs.");
    assert.equal(first.conversationId, resumed.conversationId);
    await p.router.send("add guidance");
    await waitFor(
      async () =>
        (await p.tickets.events(id)).events.some(
          (e) => e.type === "run.steered" && e.data.by === "router",
        ),
      "router guidance",
    );
    await p.tickets.update(id, { body: "Current" });
    await p.tickets.send(id, { kind: "continue", conversationId }, "Only Markdown.");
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
  const worker = Promise.withResolvers<void>();
  let busy = false;
  let asked = false;
  let receipt = "";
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
        return reply([call("ticket", { action: "send", message: "Keep the old API?" })], {
          stopReason: "toolUse",
        });
      }
      if (
        m?.role === "toolResult" &&
        m.toolName === "ticket" &&
        ctx.messages.some((x) => x.role === "user" && messageText(x).endsWith("Ask while working."))
      ) {
        receipt = text;
        asked = true;
        await worker.promise;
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
            call("ticket", {
              action: "send",
              ticketId: id,
              target: { kind: "continue", conversationId },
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
    await waitFor(() => asked, "worker tool result");
    assert.equal(receipt, "Sent to Router.");
    assert.ok(!receipt.includes(id));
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
    worker.resolve();
    await waitFor(() => isProjectQuiet(p), "finished");
    assert.deepEqual(order, ["user", "worker"]);
    const t = await p.tickets.get(id);
    assert.equal(t.run?.n, 1);
    assert.equal(t.report?.text, "Kept API.");
    const entries = await p.router.entries({ order: "ascending" }, 100);
    assert.deepEqual(
      entries.items
        .filter((e) => e.kind === "eevee.notice")
        .map((e) => parseNoticeData(e.data)?.type),
      ["ticket_message", "ticket_report"],
    );
  } finally {
    chat.resolve();
    worker.resolve();
    await f.close();
  }
});

test("a blank Worker message is rejected and a pending one is withdrawn when the user stops the Ticket", async () => {
  const chat = Promise.withResolvers<void>();
  const worker = Promise.withResolvers<void>();
  let busy = false;
  let invalid = false;
  let queued = false;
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
        return reply([call("ticket", { action: "send", message: "   " })], {
          stopReason: "toolUse",
        });
      }
      if (m?.role === "toolResult" && m.toolName === "ticket" && m.isError) {
        invalid = true;
        return reply([call("ticket", { action: "send", message: "Old question" })], {
          stopReason: "toolUse",
        });
      }
      if (m?.role === "toolResult" && m.toolName === "ticket") {
        queued = true;
        await worker.promise;
        return reply("Interim only.");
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
    await waitFor(() => invalid && queued, "worker messages");
    await p.tickets.update(id, {
      status: "stopped",
      conversationId: b.conversationId,
      run: b.run.n,
    });
    worker.resolve();
    chat.resolve();
    await waitFor(() => isProjectQuiet(p), "settled");
    assert.equal((await p.tickets.get(id)).status, "stopped");
    const entries = await p.router.entries({ order: "ascending" }, 100);
    const types = entries.items
      .filter((e) => e.kind === "eevee.notice")
      .map((e) => parseNoticeData(e.data)?.type);
    assert.ok(!types.includes("ticket_message"));
    assert.ok(types.includes("ticket_report"));
    assert.ok(
      !entries.items.some((e) => e.model?.some((x) => messageText(x).includes("Old question"))),
    );
  } finally {
    chat.resolve();
    worker.resolve();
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
