import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { parseNoticeData, type TicketId } from "@eevee/protocol";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  waitFor,
} from "./project-fixture.ts";
import { isRouterCall } from "./task-fixture.ts";

async function coordination(t: TestContext) {
  const gates = new Map<string, PromiseWithResolvers<void>>();
  const chat = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const calls: string[][] = [];
  const errors: string[] = [];
  let assignments: ReturnType<typeof call>[] = [];
  const fixture = await openTestProject({
    config: { limits: { maxActiveWorkers: 4 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "toolResult" && last.isError) errors.push(text);
      if (!isRouterCall(ctx)) {
        if (last?.role === "toolResult" && last.toolName === "message_router") {
          await finish.promise;
          return reply("result-B");
        }
        const name = text.split("\n").at(-1);
        assert.ok(name && gates.has(name), text);
        await gates.get(name)?.promise;
        if (name === "Silent") return reply([call("end_turn", {})], { stopReason: "toolUse" });
        if (name === "Ask")
          return reply([call("message_router", { message: "question-B" })], {
            stopReason: "toolUse",
          });
        return reply(`result-${name}`);
      }
      if (text === "Delegate") return reply(assignments, { stopReason: "toolUse" });
      if (last?.role === "toolResult" && last.toolName === "worker") return reply("Assigned.");
      const recent = ctx.messages.slice(
        ctx.messages.findLastIndex((m) => m.role === "assistant") + 1,
      );
      calls.push(
        recent.flatMap((m) => messageText(m).match(/result-[A-Z]|question-B|Chat/g) ?? []).sort(),
      );
      if (text === "Chat") {
        await chat.promise;
        return reply([call("ticket", { action: "list" })], { stopReason: "toolUse" });
      }
      return reply("Noted.");
    }),
  });
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    chat.resolve();
    finish.resolve();
    await fixture.close();
  });
  const { project } = fixture;
  const { id } = await routerCreateTicket(project, { content: "# Research" });
  async function dispatch(work: Record<string, TicketId>) {
    assignments = Object.entries(work).map(([title, ticketId]) => {
      gates.set(title, Promise.withResolvers<void>());
      return call("worker", {
        action: "start",
        title,
        ticketId,
        profile: "Balanced",
        prompt: title,
      });
    });
    await project.router.send("Delegate");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    assert.deepEqual(errors, []);
  }
  async function complete(name: string, ticketId = id) {
    gates.get(name)?.resolve();
    await waitFor(
      async () =>
        (await project.tickets.get(ticketId)).workers.some(
          (w) => w.title === name && w.reply?.summary === `result-${name}`,
        ),
      `${name} replied`,
    );
  }
  async function notices() {
    await waitFor(() => isProjectQuiet(project), "all replies delivered");
    return (await conversationEntries(project.root)).flatMap((entry) => {
      const data = parseNoticeData(entry.data);
      if (data?.type !== "worker_replies" && data?.type !== "ticket_message") return [];
      return [[data.type, ...(data.replies ?? []).map((r) => r.body).sort()]];
    });
  }
  return { project, id, dispatch, complete, notices, calls, gates, chat, finish };
}

test("same-turn peers on one Ticket produce one notice and one Router model call", async (t) => {
  const { id, dispatch, complete, notices, calls } = await coordination(t);
  await dispatch({ A: id, B: id });
  await complete("B");
  await complete("A");
  assert.deepEqual(await notices(), [["worker_replies", "result-A", "result-B"]]);
  assert.deepEqual(calls, [["result-A", "result-B"]]);
});

test("a silent last peer releases the waiting reply without adding an empty one", async (t) => {
  const { id, dispatch, complete, notices, calls, gates } = await coordination(t);
  await dispatch({ A: id, Silent: id });
  await complete("A");
  gates.get("Silent")?.resolve();
  assert.deepEqual(await notices(), [["worker_replies", "result-A"]]);
  assert.deepEqual(calls, [["result-A"]]);
});

test("a normal reply waits across the Router's next tool boundary until the user turn ends", async (t) => {
  const { project, id, dispatch, complete, notices, calls, chat } = await coordination(t);
  await dispatch({ A: id });
  await project.router.send("Chat");
  await waitFor(() => calls.length > 0, "Router answering user");
  await complete("A");
  chat.resolve();
  assert.deepEqual(await notices(), [["worker_replies", "result-A"]]);
  assert.deepEqual(calls, [["Chat"], [], ["result-A"]]);
});

test("message_router brings a waiting peer reply immediately without replaying it on completion", async (t) => {
  const { id, dispatch, complete, notices, calls, gates, finish } = await coordination(t);
  await dispatch({ A: id, Ask: id });
  await complete("A");
  gates.get("Ask")?.resolve();
  await waitFor(() => calls.some((c) => c.includes("question-B")), "knock before B finishes");
  assert.deepEqual(calls, [["question-B", "result-A"]]);
  finish.resolve();
  assert.deepEqual(await notices(), [
    ["ticket_message", "result-A"],
    ["worker_replies", "result-B"],
  ]);
  assert.deepEqual(calls, [["question-B", "result-A"], ["result-B"]]);
});

test("another Ticket and a later turn on the same Ticket need not wait for an earlier group", async (t) => {
  const { project, id, dispatch, complete, notices, calls } = await coordination(t);
  const other = await routerCreateTicket(project, { content: "# Independent" });
  await dispatch({ A: id, B: id, C: other.id });
  await complete("A");
  await complete("C", other.id);
  await waitFor(() => calls.some((c) => c.includes("result-C")), "other Ticket");
  await dispatch({ D: id });
  await complete("D");
  await waitFor(() => calls.some((c) => c.includes("result-D")), "later turn");
  assert.deepEqual(calls, [["result-C"], ["result-D"]]);
  await complete("B");
  assert.deepEqual(await notices(), [
    ["worker_replies", "result-C"],
    ["worker_replies", "result-D"],
    ["worker_replies", "result-A", "result-B"],
  ]);
});
