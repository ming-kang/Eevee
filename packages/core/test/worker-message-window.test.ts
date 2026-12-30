import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  InboxDoc,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import { parseNoticeData, TicketId, WorkerId } from "@eevee/protocol";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
} from "./project-fixture.ts";
import { isRouterCall } from "./task-fixture.ts";

test("Worker windows count prose across raw pages and compaction, authorize cache hits and resume after cancellation", async (t) => {
  const f = await openTestProject({ responses: fauxResponses(() => reply("Done")) });
  t.after(() => f.close());
  const { id: ticketId, workerId } = await startTicket(f.project, {
    title: "Test",
    prompt: "Start",
  });
  const ref = { kind: "worker", ticketId, workerId } as const;
  const cid = workerConversationId(workerId);
  await waitFor(() => isProjectQuiet(f.project), "worker settled");
  const { gap, tail } = await f.project.harness.commit(async (tx) => {
    for (let i = 0; i < 130; i++)
      await tx.appendEntry(AssistantEntry, cid, { model: [reply(`Part ${i}`)] });
    const gap = await tx.appendEntry(CompactionEntry, cid, {
      head: "self",
      data: { reason: "manual" },
    });
    for (const stopReason of ["error", "aborted"] as const)
      await tx.appendEntry(AssistantEntry, cid, { model: [reply("failed", { stopReason })] });
    await tx.appendEntry(AssistantEntry, cid, { model: [reply("   ")] });
    const tail = await tx.appendEntry(cid, { kind: "test.tail" });
    return { gap, tail };
  }, BACKGROUND_CONTEXT);
  const controller = new AbortController();
  const scan = f.storage.scanEntries.bind(f.storage);
  const mins: number[] = [];
  f.storage.scanEntries = async (...args) => {
    if (args[0].conversationId === cid) {
      mins.push(args[0].minEntryId ?? 0);
      if (mins.length === 2) controller.abort();
    }
    return scan(...args);
  };
  const { messages } = f.project.agents;
  await assert.rejects(messages(ref, {}, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(mins.length, 0);
  await assert.rejects(messages(ref, {}, controller.signal), { name: "AbortError" });
  const [page, first] = await Promise.all([
    messages(ref, { entryId: gap.id }),
    messages(ref, { index: 0, limit: 1 }),
  ]);
  assert.equal(first.rows[0]?.preview, "Start");
  assert.equal(first.firstEntryId, first.rows[0]?.entryId);
  assert.equal(page.total, 132);
  assert.equal(page.focus, 131);
  assert.equal(page.rows.length, 41);
  assert.equal(page.rows.at(-1)?.preview, "Part 129");
  assert.equal(page.through, tail.id);
  assert.equal(mins.length, 3);
  assert.ok((mins[2] ?? 0) > 1);
  await assert.rejects(messages({ ...ref, ticketId: TicketId.from(999) }));
  assert.deepEqual(await messages(ref), page);
  assert.equal(mins.length, 3);
  await f.project.harness.commit(
    (tx) => tx.appendEntry(AssistantEntry, cid, { model: [reply("new")] }),
    BACKGROUND_CONTEXT,
  );
  assert.equal((await messages(ref)).total, 133);
  assert.deepEqual(mins.slice(3), [tail.id + 1]);
});

test("only confirmed reports expose exact bodies, before and after Router delivery and restart", {
  timeout: 10000,
}, async (t) => {
  const hold = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const body = `${"💡".repeat(200)} private suffix`;
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (isRouterCall(ctx)) {
        if (text === "Hold") {
          entered.resolve();
          await hold.promise;
        }
        return reply("ok");
      }
      if (text.endsWith("Probe"))
        return reply(
          [
            { type: "text", text: "Interim" },
            call("message_router", { message: body }),
            call("message_router", { message: " " }),
            call("message_router", { message: "Wrong ticket" }),
            call("message_router", { message: "Wrong worker" }),
          ],
          { stopReason: "toolUse" },
        );
      return reply("Final");
    }),
  });
  t.after(async () => {
    hold.resolve();
    await f.close();
  });
  await f.project.router.send("Hold");
  await entered.promise;
  const { id: ticketId, workerId } = await startTicket(f.project, {
    title: "Test",
    prompt: "Probe",
  });
  const ref = { kind: "worker", ticketId, workerId } as const;
  await waitFor(
    async () => (await f.project.tickets.result(ticketId, workerId)).text === "Final",
    "worker final",
  );
  await f.project.harness.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, f.project.root.id);
    for (const item of inbox.items) {
      if (item.mode === "write" || !item.entry) continue;
      const data = parseNoticeData(item.entry.data);
      if (data?.type !== "ticket_message") continue;
      if (data.body === "Wrong ticket") item.entry.data = { ...data, ticketId: TicketId.from(999) };
      if (data.body === "Wrong worker") item.entry.data = { ...data, workerId: WorkerId.from(999) };
      if (data.body === body)
        item.entry.data = {
          ...data,
          replies: [
            {
              ticketId,
              workerId: WorkerId.from(999),
              body: "Peer only",
              title: "Peer",
              status: "replied",
              editedPaths: [],
            },
          ],
        };
    }
  }, BACKGROUND_CONTEXT);
  const scan = f.storage.scanEntries.bind(f.storage);
  f.storage.scanEntries = (query, limit, cursor, context) =>
    scan(
      query,
      query.conversationId === workerConversationId(workerId) ? 1 : limit,
      cursor,
      context,
    );
  const page = await f.project.agents.messages(ref);
  f.storage.scanEntries = scan;
  assert.deepEqual(
    page.rows.map((row) => row.kind),
    ["instruction", "text", "report", "text"],
  );
  assert.equal(page.rows[1]?.preview, "Interim");
  assert.ok(!JSON.stringify(page).includes("private suffix"));
  const report = page.rows[2];
  assert.ok(report);
  const raw = await f.project.agents.entries(ref, { order: "ascending" }, 100);
  const result = raw.items.find(
    (entry) => ToolResultEntry.is(entry) && entry.id === report.entryId,
  );
  assert.ok(result?.byTaskId);
  assert.ok([...report.preview].length <= 160);
  const exact = { entryId: report.entryId, limit: 1, includeBody: true };
  assert.equal((await f.project.agents.messages(ref, exact)).rows[0]?.body, body);
  const wrong = await f.project.agents.messages(ref, { ...exact, entryId: report.entryId + 1 });
  assert.equal(wrong.rows[0]?.body, undefined);
  hold.resolve();
  await waitFor(() => isProjectQuiet(f.project), "delivered");
  await f.restart();
  assert.deepEqual(await f.project.agents.messages(ref), page);
  assert.equal((await f.project.agents.messages(ref, exact)).rows[0]?.body, body);
});
