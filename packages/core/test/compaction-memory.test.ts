import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { NoticeEntry } from "../src/docs.ts";
import {
  compactTicketWorker,
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

const settings = { compaction: { keepRecentTokens: 12, backgroundTokens: 0 } };

test("Router checkpoints distinguish history ranges from non-retrievable Ticket notices", async (t) => {
  const f = await openTestProject({
    project: {
      settings,
      openRouterIndex: () => ({
        position: () => ({ through: 0, count: 0 }),
        replaceTail: () => {},
        byEntry: () => [],
        following: () => [],
        calendar: () => [],
        search: () => [],
        tree: () => [],
        turns: () => undefined,
        close: () => {},
      }),
    },
    responses: fauxResponses(() => reply("No details in the model summary. ".repeat(3))),
  });
  t.after(() => f.close());
  const { project } = f;
  const ticket = await routerCreateTicket(project, { content: "# Audit" });
  const question = await project.questions.create({ items: [{ question: "Ship?" }] });
  await project.questions.answer(question.id, { answers: ["No, review only."] });
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  await project.tickets.close(ticket.id);
  await project.router.send("Summarize the review.");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const notices = (await conversationEntries(project.root)).filter(NoticeEntry.is);
  const answer = notices.find((entry) => entry.data?.type === "question_answered");
  const closure = notices.find((entry) => entry.data?.type === "ticket_update");
  assert.ok(answer && closure);
  assert.equal((await project.router.compact()).compacted, true);
  const summary = (await project.root.context(BACKGROUND_CONTEXT)).head?.model
    ?.map(messageText)
    .join("");
  assert.ok(summary);
  assert.ok(summary.includes(`history(action="read", range="m-${answer.id}")`));
  assert.match(summary, /Answer: No, review only\./);
  assert.match(summary, /Do not reopen it unless the user asks/);
  assert.ok(!summary.includes(`eevee:m-${answer.id}`));
  assert.ok(!summary.includes(`eevee:m-${closure.id}`));
  assert.match(summary, /\[User eevee:m-\d+\]\nSummarize the review\./);
});

test("a repeated Worker handoff identifies missing guidance before relying on an old assignment", async (t) => {
  const resumed: string[] = [];
  let recalled = "";
  const f = await openTestProject({
    project: { settings },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last && messageText(last);
      if (text?.startsWith("Stop working on the current task.")) return reply("Work paused.");
      if (last?.role === "toolResult" && last.toolName === "history") recalled = messageText(last);
      if (text?.endsWith("What remains?")) {
        const messages = ctx.messages.map(messageText).join("\n");
        resumed.push(messages);
        const gap =
          /Check intervening guidance: history\(action="read", from=(\d+), to=(\d+)\)/.exec(
            messages,
          );
        if (gap)
          return reply(
            [fauxToolCall("history", { action: "read", from: Number(gap[1]), to: Number(gap[2]) })],
            { stopReason: "toolUse" },
          );
      }
      return reply("Acknowledged the latest message. ".repeat(3));
    }),
  });
  t.after(() => f.close());
  const { project } = f;
  const { id, workerId } = await startTicket(project, {
    title: "Draft",
    prompt: `You may edit. ${"background ".repeat(470)}But do not commit.`,
  });
  const quiet = () => waitFor(() => isProjectQuiet(project), "Worker response");
  const send = async (text: string) => {
    await routerSendTicket(project, id, { kind: "send", workerId }, text);
    await quiet();
  };
  await quiet();
  await send("Correction: read only.");
  assert.ok(await compactTicketWorker(project, workerId));
  await send("What remains?");
  for (let i = 0; i < 5; i++) await send(`Background ${i}: ${"info ".repeat(850)}`);
  assert.ok(await compactTicketWorker(project, workerId));
  await send("What remains?");
  const [first, second] = resumed;
  assert.ok(first && second);
  assert.match(first, /But do not commit\./);
  assert.match(first, /Correction: read only\./);
  assert.match(second, /But do not commit\./);
  assert.match(second, /Earlier messages are omitted\./);
  assert.match(second, /not permission/);
  assert.match(recalled, /Correction: read only\./);
});
