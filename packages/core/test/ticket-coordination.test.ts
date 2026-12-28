import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { InboxDoc } from "@earendil-works/pi-durable";
import { parseNoticeData, type TicketId, ticketTodoProgress } from "@eevee/protocol";
import { WorkerRunDoc } from "../src/docs.ts";
import { LISTED_MARKS, routerOpening } from "../src/router-opening.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerEditTicket,
  routerSendTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

test("Workers lack the ticket tool and checkbox Markdown edits by Router do not close Workers or Tickets", async (t) => {
  let ticketId: TicketId;
  let workerEditError: string | undefined;
  let workerSawBrief = false;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text.endsWith("Audit this.")) {
        workerSawBrief = text.includes("- [ ] Read files");
        return reply(
          [call("ticket", { action: "edit", ticketId, oldText: "- [ ]", newText: "- [x]" })],
          {
            stopReason: "toolUse",
          },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "ticket" && !workerEditError) {
        workerEditError = text;
        return reply("Tried to edit Ticket but lacked the tool.");
      }
      return reply("Noted.");
    }, 30),
  });
  t.after(() => f.close());
  const { project: p } = f;
  const ticket = await routerCreateTicket(p, {
    content: "# Audit\n\n- [ ] Read files\n- [ ] Check status\n",
  });
  ticketId = ticket.id;
  const { workerId } = await routerSendTicket(
    p,
    ticketId,
    { kind: "start", profile: "Balanced", title: "File audit" },
    "Audit this.",
  );
  await waitFor(() => workerEditError !== undefined, "Worker ticket tool rejection");
  await waitFor(() => isProjectQuiet(p), "Worker reply after rejected tool");

  assert.equal(workerSawBrief, true);
  assert.ok(workerEditError?.includes("not available"), workerEditError);
  assert.equal("progress" in (await workerOf(p, ticketId, workerId)), false);
  assert.deepEqual(ticketTodoProgress((await p.tickets.get(ticketId)).content), {
    total: 2,
    completed: 0,
  });

  await p.router.send("Toggle checkboxes.");
  const updated = await routerEditTicket(p, ticketId, {
    oldText: "- [ ] Read files",
    newText: "- [x] Read files",
  });
  assert.deepEqual(ticketTodoProgress(updated.content), { total: 2, completed: 1 });
  assert.equal(updated.closedAt, undefined);
  assert.equal((await workerOf(p, ticketId, workerId)).closedAt, undefined);
  const runState = await p.harness.snapshot(
    WorkerRunDoc,
    workerConversationId(workerId),
    BACKGROUND_CONTEXT,
  );
  assert.ok(runState);
  assert.equal("pendingTicketChange" in runState, false);
});

test("one unique multi-line edit rewrites a whole Markdown checklist block and rejects collisions cleanly", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const original = [
    "# Checklist",
    "",
    "## Todos",
    "- [ ] Read",
    "- [ ] Compare",
    "- [x] Publish",
    "",
    "## Notes",
    "Keep notes",
    "",
  ].join("\n");
  const { id } = await routerCreateTicket(p, { content: original });
  const oldBlock = "- [ ] Read\n- [ ] Compare\n- [x] Publish";
  const newBlock = "- [x] Read\n- [x] Publish the draft\n- [ ] Verify";
  const edited = await routerEditTicket(p, id, { oldText: oldBlock, newText: newBlock });
  assert.ok(edited.content.includes(newBlock));
  assert.ok(edited.content.includes("## Notes\nKeep notes"));
  assert.deepEqual(ticketTodoProgress(edited.content), { total: 3, completed: 2 });

  await assert.rejects(routerEditTicket(p, id, { oldText: "- [", newText: "x" }), /exactly once/);
  await routerEditTicket(p, id, { oldText: "Keep notes", newText: "notes notes" });
  await assert.rejects(
    routerEditTicket(p, id, { oldText: "notes", newText: "z" }),
    /occurs 2 times/,
  );
  assert.equal((await p.tickets.get(id)).content.includes("notes notes"), true);
});

test("running Workers receive explicit sends without auto Ticket briefs and notices use reply links without spec versions", async (t) => {
  const gate = Promise.withResolvers<void>();
  const active = new Set<string>();
  const briefs: string[] = [];
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker ")) return reply("Received.");
      const name = ctx.messages.some((m) => messageText(m).endsWith("Work A.")) ? "A" : "B";
      if (last?.role === "user" && text.endsWith(`Work ${name}.`)) {
        active.add(name);
        await gate.promise;
        return reply("Initial.");
      }
      if (text.includes("Use the new one.")) {
        briefs.push(text);
        return reply(name === "A" ? "Missing sample." : "Verified with sample.");
      }
      return reply(name === "A" ? "Missing sample." : "Verified with sample.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const { project: p } = f;
  const ticketId = (
    await routerCreateTicket(p, { content: "# Verify the sample\n\nUse sample V1.\n" })
  ).id;
  const a = await routerSendTicket(
    p,
    ticketId,
    { kind: "start", profile: "Balanced", title: "First" },
    "Work A.",
  );
  const b = await routerSendTicket(
    p,
    ticketId,
    { kind: "start", profile: "Balanced", title: "Second" },
    "Work B.",
  );
  await waitFor(() => active.size === 2, "both working on V1");
  await routerEditTicket(p, ticketId, { oldText: "Use sample V1.", newText: "Use sample V2." });
  await routerSendTicket(p, ticketId, { kind: "send", workerId: a.workerId }, "Use the new one.");
  await routerSendTicket(p, ticketId, { kind: "send", workerId: b.workerId }, "Use the new one.");
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "replies settled");

  assert.equal(briefs.length, 2);
  assert.ok(
    briefs.every(
      (text) => text.endsWith("[Router]\nUse the new one.") && !text.includes("<ticket "),
    ),
  );
  const current = await p.tickets.get(ticketId);
  assert.match(current.content, /Use sample V2\./);
  assert.equal(current.closedAt, undefined);
  assert.deepEqual(
    current.workers.map(({ id, closedAt, reply }) => [id, closedAt, reply?.summary]),
    [
      [a.workerId, undefined, "Missing sample."],
      [b.workerId, undefined, "Verified with sample."],
    ],
  );
  const allNoticeText = (
    await p.root.entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT)
  ).items
    .flatMap((entry) => entry.model ?? [])
    .map(messageText)
    .filter((t) => t.startsWith("[Worker "))
    .join("\n");
  assert.match(allNoticeText, new RegExp(`Reply link: \\[eevee:${a.workerId}/m-\\d+\\]`));
  assert.match(allNoticeText, new RegExp(`Reply link: \\[eevee:${b.workerId}/m-\\d+\\]`));
  assert.doesNotMatch(allNoticeText, /spec v\d|current v\d|Worker blocked/);
  assert.equal(await p.questions.list().then((q) => q.length), 0);

  const opening = await routerOpening(p.harness, BACKGROUND_CONTEXT);
  assert.match(opening, new RegExp(`Worker ${a.workerId} \\(idle\\).*eevee:${a.workerId}/m-\\d+`));
});

test("the Router's opening lists recent marks with their notes and points to older ones", async (t) => {
  const f = await openTestProject({ responses: [] });
  t.after(() => f.close());
  const marked = Array.from({ length: LISTED_MARKS + 1 }, (_, id) => ({
    id,
    entryId: 90 - id,
    at: 0,
    source: "assistant" as const,
    text: `Banned words, list ${id}`,
    marks: [
      { author: "user" as const, text: id ? "" : "Check before\nany public copy", references: [] },
    ],
  }));
  const opening = await routerOpening(f.project.harness, BACKGROUND_CONTEXT, marked);
  assert.match(
    opening,
    /- eevee:m-90 assistant: Banned words, list 0 \[marked by user: Check before any public copy\]/,
  );
  assert.match(opening, /- eevee:m-89 assistant: Banned words, list 1 \[marked by user\]/);
  assert.match(
    opening,
    /list 9 \[marked by user\]\n- Older marks: use history search with marked=true/,
  );
  assert.doesNotMatch(await routerOpening(f.project.harness, BACKGROUND_CONTEXT), /Marked/);
});

test("editing Ticket Markdown leaves queued reply notice intact and follow-up does not withdraw it", async (t) => {
  const gate = Promise.withResolvers<void>();
  let held = false;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (last?.role === "user" && text === "Busy.") {
        held = true;
        await gate.promise;
        return reply("Router released.");
      }
      if (last?.role === "user" && text.endsWith("Follow up with details."))
        return reply("Follow-up reply body.");
      return reply("Original evidence.");
    }, 30),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  await p.router.send("Busy.");
  await waitFor(() => held, "busy Router");
  const { id } = await routerCreateTicket(p, { content: "# Original\n" });
  const { workerId } = await routerSendTicket(
    p,
    id,
    { kind: "start", profile: "Balanced", title: "Inspect" },
    "Check.",
  );
  const queuedReplies = async () => {
    const inbox = await p.harness.snapshot(InboxDoc, p.root.id, BACKGROUND_CONTEXT);
    return (inbox?.items ?? []).filter(
      (item) =>
        item.entry?.kind === "eevee.notice" &&
        parseNoticeData(item.entry.data)?.type === "worker_replies" &&
        item.mode !== "write",
    );
  };
  await waitFor(async () => (await queuedReplies()).length === 1, "reply notice queued");
  const original = (await queuedReplies())[0];

  await routerEditTicket(p, id, { oldText: "Original", newText: "Different scope." });
  await routerEditTicket(p, id, { oldText: "Different scope.", newText: "Final scope." });
  const pending = (await queuedReplies())[0];
  assert.deepEqual(pending, original);
  assert.doesNotMatch(JSON.stringify(pending?.entry?.data), /specVersion/);

  await routerSendTicket(p, id, { kind: "send", workerId }, "Follow up with details.");
  assert.equal(
    (await queuedReplies()).length,
    1,
    "follow-up send does not withdraw unread reply notice",
  );
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "follow-up reply delivered");

  const entries = (
    await p.agents.entries({ kind: "router" }, { order: "ascending" }, 100)
  ).items.filter((e) => e.kind === "eevee.notice");
  const replyBodies = entries.flatMap((entry) => {
    const notice = parseNoticeData(entry.data);
    return notice?.type === "worker_replies" ? notice.replies.map((r) => r.body) : [];
  });
  assert.ok(replyBodies.includes("Follow-up reply body."), replyBodies.join(", "));
  assert.ok(
    replyBodies.includes("Original evidence."),
    "original unread reply body still delivered",
  );
  const content = entries.map((e) => e.model?.map(messageText).join("\n") ?? "").join("\n");
  assert.doesNotMatch(content, /spec v\d|current v\d/);
});
