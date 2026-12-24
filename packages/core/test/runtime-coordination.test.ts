import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { CompactionEntry } from "@earendil-works/pi-durable";
import { parseNoticeData, SPEC_CHANGED_NOTE, type WorkerId } from "@eevee/protocol";
import { enqueueReplyNoticeInTx } from "../src/router-outbox.ts";
import {
  compactTicketWorker,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseTicket,
  routerCreateTicket,
  routerEditTicket,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

test("user closing Worker and Ticket emits ticket_update notices to Router, keeps reply, and Router close stays silent", async (t) => {
  const notices: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (
        last?.role === "user" &&
        (text.startsWith("[Ticket update:") || text.startsWith("[Worker reply:"))
      ) {
        notices.push(text);
        return reply([call("end_turn", {})], { stopReason: "toolUse" });
      }
      return reply("Worker answer kept.");
    }, 50),
  });
  t.after(() => f.close());
  const p = f.project;

  const started = await startTicket(p, { title: "Board close", prompt: "Answer once." });
  await waitFor(() => isProjectQuiet(p), "Worker replied");
  const before = await workerOf(p, started.id, started.workerId);
  assert.ok(before.reply?.entryId);

  await p.tickets.closeWorker(started.id, started.workerId);
  await waitFor(async () => {
    const entries = (
      await p.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
    ).items;
    return entries.some((entry) => {
      const n = parseNoticeData(entry.data);
      return (
        n?.type === "ticket_update" && n.body.includes(`User closed Worker ${started.workerId}`)
      );
    });
  }, "user closeWorker ticket_update delivered");

  const afterWorkerClose = await workerOf(p, started.id, started.workerId);
  assert.equal(afterWorkerClose.closedAt !== undefined, true);
  assert.equal(
    afterWorkerClose.reply?.entryId,
    before.reply?.entryId,
    "user close of idle Worker keeps reply",
  );

  const entries = (await p.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT))
    .items;
  const workerUpdate = entries.find((entry) => {
    const n = parseNoticeData(entry.data);
    return n?.type === "ticket_update" && n.body.includes(`User closed Worker ${started.workerId}`);
  });
  assert.ok(workerUpdate);
  assert.deepEqual(parseNoticeData(workerUpdate.data), {
    type: "ticket_update",
    ticketId: started.id,
    body: `User closed Worker ${started.workerId} on ${started.id} from the Board. Do not restart or reopen it unless the user asks.`,
  });
  assert.ok(JSON.stringify(workerUpdate.model).includes("[Ticket update:"));

  await p.tickets.close(started.id);
  await waitFor(async () => {
    const rootEntries = (
      await p.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
    ).items;
    return rootEntries.some((entry) => {
      const n = parseNoticeData(entry.data);
      return (
        n?.type === "ticket_update" &&
        n.body === `User closed Ticket ${started.id}. Do not reopen it unless the user asks.`
      );
    });
  }, "user close Ticket ticket_update delivered");

  const other = await routerCreateTicket(p, { content: "# Router closed\n" });
  await routerCloseTicket(p, other.id);
  await p.settled();
  const allUpdates = (
    await p.root.entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT)
  ).items.filter((entry) => parseNoticeData(entry.data)?.type === "ticket_update");
  assert.equal(allUpdates.length, 2, "Router close emits no ticket_update notice");
});

test("a batched reply notice includes eevee:w-N/m-M links and shortens only the longest reply past its budget", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker reply:")) return reply("Noted.");
      return reply("Ack.");
    }, 30),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Research\n" });
  const bodies = ["s".repeat(1500), "m".repeat(6000), "x".repeat(20_000)];
  const workerIds: WorkerId[] = [];
  for (let i = 0; i < 3; i++) {
    const { workerId } = await routerSendTicket(
      p,
      id,
      { kind: "start", title: `W${i}` },
      "Hold queued.",
    );
    workerIds.push(workerId);
  }
  await p.settled();

  await p.harness.commit(async (tx) => {
    for (const [i, body] of bodies.entries()) {
      const workerId = workerIds[i];
      assert.ok(workerId);
      await enqueueReplyNoticeInTx(
        tx,
        {
          body,
          ticketId: id,
          status: "replied",
          workerId,
          workerTitle: `W${i}`,
          title: "Research",
          answerEntryId: 10 + i,
          editedPaths: [],
        },
        Date.now() + i,
        false,
      );
    }
  }, BACKGROUND_CONTEXT);

  await waitFor(async () => {
    const entries = (
      await p.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT)
    ).items;
    return entries.some((entry) => parseNoticeData(entry.data)?.type === "worker_replies");
  }, "batched notice delivered");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  const noticeEntry = (
    await p.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT)
  ).items.find((entry) => parseNoticeData(entry.data)?.type === "worker_replies");
  assert.ok(noticeEntry);
  const notice = noticeEntry.model?.map(messageText).join("\n") ?? "";
  const [shortBody, mediumBody] = bodies;
  assert.ok(shortBody && mediumBody);
  assert.ok(notice.includes(shortBody));
  assert.ok(notice.includes(mediumBody));
  assert.match(notice, /x{8500}\n\n\[\+11500 characters; worker read w-\d+ shows the full reply\]/);
  assert.equal(notice.match(/ shows the full reply/g)?.length, 1);
  assert.equal(
    notice.match(/Reply link: \[eevee:w-\d+\/m-\d+\]\(eevee:w-\d+\/m-\d+\)/g)?.length,
    3,
  );
  for (let i = 0; i < 3; i++) {
    const link = `eevee:${workerIds[i]}/m-${10 + i}`;
    assert.ok(notice.includes(`Reply link: [${link}](${link})`));
  }
});

test("opening after compaction lists open and recently closed Tickets and directions include Q&A and user close notices", async (t) => {
  let resumed: string[] = [];
  const f = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 12, backgroundTokens: 0 } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.endsWith("What's next?")) {
        resumed = ctx.messages.filter((m) => m.role === "user").map(messageText);
        return reply("Ready.");
      }
      if (
        last?.role === "toolResult" ||
        text.startsWith("[Ticket update:") ||
        text.startsWith("[Worker ")
      ) {
        return reply([call("end_turn", {})], { stopReason: "toolUse" });
      }
      return reply("Direction noted. ".repeat(5));
    }),
  });
  t.after(() => f.close());
  const p = f.project;

  const openTicket = await routerCreateTicket(p, { content: "# Open continuity\n" });
  const closedTicket = await routerCreateTicket(p, { content: "# Recently closed item\n" });
  await routerCloseTicket(p, closedTicket.id);
  const question = await p.questions.create({
    ticketId: openTicket.id,
    items: [{ question: "Ship version 2?" }],
  });
  await p.questions.answer(question.id, { answers: ["Yes, ship on Friday"] });
  await p.root.waitForIdle(BACKGROUND_CONTEXT);

  const closedByUser = await routerCreateTicket(p, { content: "# User closed doc\n" });
  await p.tickets.close(closedByUser.id);
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  await waitFor(() => isProjectQuiet(p), "close notices settled");

  const userLine = "Keep release branch stable.";
  await p.router.send(`${userLine}\n${"padding words here. ".repeat(80)}`);
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal((await p.router.compact()).compacted, true);

  resumed = [];
  await p.router.send("What's next?");
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  const checkpoint = resumed.find(
    (text) => text.includes("<opening>") && text.includes("<directions>"),
  );
  assert.ok(checkpoint, resumed.join("\n---\n"));

  assert.match(checkpoint, new RegExp(`- ${openTicket.id} \\(open\\) Open continuity`));
  assert.match(checkpoint, /Recently closed Tickets:/);
  assert.match(checkpoint, new RegExp(`- ${closedByUser.id} \\[closed\\] User closed doc`));
  assert.match(checkpoint, new RegExp(`- ${closedTicket.id} \\[closed\\] Recently closed item`));

  const directionBlock = checkpoint.match(/<directions>[\s\S]*?<\/directions>/)?.[0] ?? "";
  assert.match(
    directionBlock,
    /\[User answer eevee:m-\d+\]\n1\. Ship version 2\?\n {3}Answer: Yes, ship on Friday/,
  );
  assert.ok(
    directionBlock.includes(
      `User closed Ticket ${closedByUser.id}. Do not reopen it unless the user asks.`,
    ),
    directionBlock,
  );
  assert.match(directionBlock, /\[Ticket notice eevee:m-\d+\]/);
  assert.ok(directionBlock.includes(userLine));

  const compactionEntries = (
    await p.root.entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT)
  ).items.filter((entry) => CompactionEntry.is(entry));
  assert.ok(compactionEntries.length >= 1);
});

test("Worker opening prompt embeds Ticket Markdown and edit attaches updated brief with SPEC_CHANGED_NOTE without spec versions", async (t) => {
  const openings: string[] = [];
  let continuedMessages: string[] = [];
  const f = await openTestProject({
    project: { settings: { compaction: { keepRecentTokens: 12, backgroundTokens: 0 } } },
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("Stop working on the current task.")) {
        return reply("Initial check paused on range question.");
      }
      if (text.includes(SPEC_CHANGED_NOTE)) {
        continuedMessages = ctx.messages.filter((m) => m.role === "user").map(messageText);
        return reply("Reviewed updated Ticket.");
      }
      if (text.endsWith("Own check.")) {
        openings.push(text);
        return reply("Completed initial inspection of rows 1 to 10. ".repeat(4), {
          stopReason: "toolUse",
        });
      }
      if (text.endsWith("Proceed.") || text.includes("Proceed.")) return reply("Own done.");
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const { id } = await routerCreateTicket(p, { content: "# Verify table\n\nCheck rows 1-10.\n" });
  const sent = await routerSendTicket(p, id, { kind: "start", title: "Blind" }, "Own check.");
  await waitFor(() => isProjectQuiet(p), "initial check replied");
  assert.match(openings[0] ?? "", /<\/ticket>\n\n\[Assignment\]\nOwn check\.$/);
  assert.doesNotMatch(openings[0] ?? "", /Independent check|spec v1/);

  assert.equal(await compactTicketWorker(p, sent.workerId), true);
  await routerEditTicket(p, id, { oldText: "Check rows 1-10.", newText: "Check rows 1-20." });
  await routerSendTicket(p, id, { kind: "send", workerId: sent.workerId }, "Proceed.");
  await waitFor(() => isProjectQuiet(p), "follow-up finished");
  assert.ok(
    continuedMessages.some(
      (msg) =>
        msg.includes(SPEC_CHANGED_NOTE) &&
        msg.includes("Check rows 1-20.") &&
        msg.includes("Proceed."),
    ),
  );
  assert.equal((await workerOf(p, id, sent.workerId)).closedAt, undefined);
});
