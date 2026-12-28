import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { type EntryId, InboxDoc, type SubmissionId } from "@earendil-works/pi-durable";
import { TicketId, type WorkerId } from "@eevee/protocol";
import {
  AgentScheduleDoc,
  NoticeEntry,
  ProjectIndexDoc,
  RouterDispatchEntry,
  TicketDoc,
  TicketReceiptDoc,
  WorkerRunDoc,
} from "../src/docs.ts";
import type { RouterTicketCommand } from "../src/ticket-changes.ts";
import { workerInTx } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  userDeleteTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";

const body = "# 文件选择器\n\n默认打开 Projects 目录。\n\n- [ ] 补用例\n";

function ticketFactTexts(entries: Awaited<ReturnType<typeof conversationEntries>>): string[] {
  return entries.flatMap((entry) => {
    if (!NoticeEntry.is(entry)) return [];
    const data = entry.data;
    return "body" in data && typeof data.body === "string" ? [data.body] : [];
  });
}

test("no-op writes keep Ticket state, schedule and user facts untouched; receipts store no second brief", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const p = f.project;
  const created = await p.router.work.create({ content: body });
  const docBefore = (await p.harness.snapshot(TicketDoc, created.id, context))?.ticket;
  const queueBefore = await p.harness.snapshot(AgentScheduleDoc, context);
  const factsBefore = ticketFactTexts(await conversationEntries(p.root));
  assert.ok(docBefore);

  const noopChange = await p.router.work.mutate(
    {
      action: "edit",
      ticketId: created.id,
      revision: 1,
      edits: [{ oldText: "默认打开 Projects 目录。", newText: "默认打开 Projects 目录。" }],
    },
    5001,
  );
  assert.deepEqual(noopChange, {
    id: created.id,
    revision: 1,
    title: "文件选择器",
    changed: false,
  });
  noopChange.title = "mutated locally";
  noopChange.revision = 99;

  const receipt = (await p.harness.snapshot(TicketReceiptDoc, "router:5001", context))?.receipt;
  assert.ok(receipt);
  assert.deepEqual(Object.keys(receipt.result).sort(), ["changed", "id", "revision", "title"]);
  assert.ok(!("content" in receipt.result));
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 1024);

  const userNoopOpen = await p.tickets.open(created.id, { revision: 1, requestId: "noop-open" });
  assert.equal(userNoopOpen.revision, 1);
  assert.equal(ticketFactTexts(await conversationEntries(p.root)).length, factsBefore.length);

  const closed = await p.tickets.close(created.id, { revision: 1, requestId: "close-1" });
  assert.equal(closed.revision, 2);
  assert.ok(closed.closedAt !== undefined);
  const factsAfterClose = ticketFactTexts(await conversationEntries(p.root));
  assert.equal(factsAfterClose.length, factsBefore.length + 1);

  const againClosed = await p.tickets.close(created.id, { revision: 2, requestId: "close-2" });
  assert.equal(againClosed.revision, 2);
  assert.equal(againClosed.closedAt, closed.closedAt);
  const routerAgainClose = await p.router.work.mutate(
    { action: "close", ticketId: created.id, revision: 2 },
    5002,
  );
  assert.equal(routerAgainClose.changed, false);
  assert.equal(routerAgainClose.revision, 2);
  await assert.rejects(
    p.router.work.mutate(
      {
        action: "close",
        ticketId: created.id,
        revision: 2,
        edits: [{ oldText: "补用例", newText: "其他" }],
      },
      5003,
    ),
    { code: "invalid_request" },
  );

  const afterAll = (await p.harness.snapshot(TicketDoc, created.id, context))?.ticket;
  assert.ok(afterAll);
  assert.equal(afterAll.content, body);
  assert.equal(afterAll.contentUpdatedAt, docBefore.contentUpdatedAt);
  assert.equal(afterAll.revision, 2);
  assert.equal(afterAll.closedAt, closed.closedAt);
  assert.deepEqual(
    (await p.harness.snapshot(AgentScheduleDoc, context)) ?? { items: [], deliveryFrom: {} },
    queueBefore ?? { items: [], deliveryFrom: {} },
  );
  assert.equal(ticketFactTexts(await conversationEntries(p.root)).length, factsAfterClose.length);
});

test("guidance validates every target even on text no-ops and never writes partially", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "A", prompt: "A task", content: body });
  const b = await startTicket(p, { title: "B", prompt: "B task" });
  const extra = await routerSendTicket(
    p,
    a.id,
    { kind: "start", title: "Later closed", profile: "Balanced" },
    "Another task",
  );
  const closedExtraId = extra.workerId;
  await p.tickets.closeWorker(a.id, closedExtraId);

  const docBefore = await p.harness.snapshot(TicketDoc, a.id, context);
  const queueBefore = await p.harness.snapshot(AgentScheduleDoc, context);
  const dispatchCount = async () =>
    (await p.root.entries({ order: "ascending" }, 200, undefined, context)).items.filter((entry) =>
      RouterDispatchEntry.is(entry),
    ).length;
  const dispatchBefore = await dispatchCount();

  const noopEdits = [{ oldText: "补用例", newText: "补用例" }];
  await assert.rejects(
    p.router.work.mutate(
      {
        action: "edit",
        ticketId: a.id,
        revision: 1,
        edits: noopEdits,
        guidance: [{ workerId: b.workerId, message: "Cross-ticket guidance on noop" }],
      },
      5101,
    ),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "invalid_request");
      assert.ok((error as Error).message.includes(b.workerId));
      return true;
    },
  );
  await assert.rejects(
    p.router.work.mutate(
      {
        action: "edit",
        ticketId: a.id,
        revision: 1,
        edits: [{ oldText: "补用例", newText: "改过了" }],
        guidance: [{ workerId: closedExtraId, message: "To closed worker" }],
      },
      5102,
    ),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "ticket_busy");
      assert.ok((error as Error).message.includes(closedExtraId));
      return true;
    },
  );
  for (const badGuidance of [
    [],
    [{ workerId: "t-1" as unknown as WorkerId, message: "not a worker id" }],
    [{ workerId: a.workerId, message: "   " }],
  ]) {
    await assert.rejects(
      p.router.work.mutate(
        { action: "edit", ticketId: a.id, revision: 1, edits: noopEdits, guidance: badGuidance },
        5103,
      ),
      { code: "invalid_request" },
    );
  }
  await assert.rejects(
    p.router.work.mutate(
      {
        action: "edit",
        ticketId: a.id,
        revision: 1,
        edits: noopEdits,
        guidance: [
          { workerId: a.workerId, message: "first" },
          { workerId: a.workerId, message: "second" },
        ],
      },
      5104,
    ),
    /Duplicate guidance/,
  );

  assert.deepEqual(await p.harness.snapshot(TicketDoc, a.id, context), docBefore);
  assert.deepEqual(await p.harness.snapshot(AgentScheduleDoc, context), queueBefore);
  assert.equal(await dispatchCount(), dispatchBefore);

  await p.harness.commit(async (tx) => {
    const schedule = await tx.doc(AgentScheduleDoc);
    schedule.items = schedule.items.filter(
      (item) => item.conversationId !== workerConversationId(a.workerId),
    );
  }, context);
  await p.tickets.close(a.id, { revision: 1, requestId: "close-a" });
  await assert.rejects(
    p.router.work.mutate(
      {
        action: "edit",
        ticketId: a.id,
        revision: 2,
        edits: [{ oldText: "补用例", newText: "closed edit" }],
      },
      5105,
    ),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "invalid_request");
      assert.match((error as Error).message, /closed/);
      return true;
    },
  );
  assert.equal((await p.tickets.get(a.id)).content, body);
});

test("blocked close rolls back final edits and timestamps, preserves pending questions across restart, then closes atomically", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "A", prompt: "Queued task", content: body });
  const other = await startTicket(p, { title: "Other", prompt: "Other task" });
  const question = await p.questions.create({
    ticketId: a.id,
    items: [{ question: "Confirm home?" }],
  });
  const otherQuestion = await p.questions.create({
    ticketId: other.id,
    items: [{ question: "Other question?" }],
  });

  const conversationId = workerConversationId(a.workerId);
  const docBefore = await p.harness.snapshot(TicketDoc, a.id, context);
  const queueBefore = await p.harness.snapshot(AgentScheduleDoc, context);

  await assert.rejects(
    p.router.work.mutate(
      {
        action: "close",
        ticketId: a.id,
        revision: 1,
        edits: [{ oldText: "默认打开 Projects 目录。", newText: "默认打开主目录。" }],
      },
      5201,
    ),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "ticket_busy");
      assert.ok((error as Error).message.includes(a.workerId));
      assert.match((error as Error).message, /queued work/);
      return true;
    },
  );

  await p.harness.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, conversationId);
    inbox.items.push({
      id: 987_654_321 as SubmissionId,
      mode: "steer",
      content: "Unread guidance",
    });
  }, context);
  await assert.rejects(
    p.tickets.close(a.id, { revision: 1, requestId: "close-unread" }),
    /unread guidance/,
  );
  await p.harness.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, conversationId);
    inbox.items = inbox.items.filter((item) => item.id !== 987_654_321);
  }, context);

  await p.harness.commit(async (tx) => {
    const schedule = await tx.doc(AgentScheduleDoc);
    schedule.deliveryFrom[conversationId] = 1234 as EntryId;
  }, context);
  await assert.rejects(
    p.router.work.mutate({ action: "close", ticketId: a.id, revision: 1 }, 5202),
    /undelivered result/,
  );
  await p.harness.commit(async (tx) => {
    const schedule = await tx.doc(AgentScheduleDoc);
    delete schedule.deliveryFrom[conversationId];
    (await tx.doc(WorkerRunDoc, conversationId)).stopping = true;
  }, context);
  await assert.rejects(
    p.tickets.close(a.id, { revision: 1, requestId: "close-cleaning" }),
    /cleaning up/,
  );
  await p.harness.commit(async (tx) => {
    delete (await tx.doc(WorkerRunDoc, conversationId)).stopping;
  }, context);

  const reopened = await f.restart();
  assert.deepEqual(await reopened.harness.snapshot(TicketDoc, a.id, context), docBefore);
  assert.deepEqual(await reopened.harness.snapshot(AgentScheduleDoc, context), queueBefore);
  assert.equal((await reopened.questions.get(question.id)).status, "pending");

  await reopened.harness.commit(async (tx) => {
    const schedule = await tx.doc(AgentScheduleDoc);
    schedule.items = schedule.items.filter((item) => item.conversationId !== conversationId);
  }, context);
  const closedA = await reopened.tickets.close(a.id, { revision: 1, requestId: "close-a-real" });
  assert.equal(closedA.revision, 2);
  assert.equal(closedA.content, body);
  assert.equal(closedA.contentUpdatedAt, docBefore?.ticket?.contentUpdatedAt);
  assert.ok(closedA.closedAt !== undefined);
  assert.equal(closedA.workers.find((worker) => worker.id === a.workerId)?.activity, "closed");
  assert.equal((await reopened.questions.get(question.id)).status, "withdrawn");
  assert.deepEqual(
    (await reopened.harness.snapshot(ProjectIndexDoc, context))?.pendingQuestionIds,
    [otherQuestion.id],
  );
  assert.equal((await reopened.questions.get(otherQuestion.id)).status, "pending");
});

test("running worker blocks close and reopen never revives closed Workers or authorizes work", async (t) => {
  let entered = false;
  const gate = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (transcript: TranscriptContext) => {
      const last = transcript.messages.findLast((message) => message.role === "user");
      if (last && messageText(last).includes("RUN-BLOCKED")) {
        entered = true;
        await gate.promise;
        return fauxAssistantMessage("finished blocked work");
      }
      return fauxAssistantMessage("idle report");
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const started = await startTicket(p, { title: "Running", prompt: "RUN-BLOCKED" });
  await waitFor(() => entered, "worker started running");
  await assert.rejects(
    p.tickets.close(started.id, { revision: 1, requestId: "close-running" }),
    /running/,
  );
  gate.resolve();
  await waitFor(() => isProjectQuiet(p), "worker finished and reply delivered");
  const question = await p.questions.create({
    ticketId: started.id,
    items: [{ question: "Still needed?" }],
  });

  const closed = await p.tickets.close(started.id, { revision: 1, requestId: "close-after-run" });
  assert.ok(closed.closedAt);
  assert.equal(closed.workers[0]?.closedAt !== undefined, true);
  assert.equal((await p.questions.get(question.id)).status, "withdrawn");

  const reopened = await p.tickets.open(started.id, {
    revision: closed.revision,
    requestId: "reopen-1",
  });
  assert.equal(reopened.closedAt, undefined);
  assert.equal(reopened.workers[0]?.closedAt !== undefined, true);
  assert.equal(reopened.workers[0]?.activity, "closed");
  await p.settled();
  assert.equal((await workerOf(p, started.id, started.workerId)).activity, "closed");
});

test("user retries after intervening revisions do not replay actions, validate inputs and survive races", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const created = await p.router.work.create({ content: body });

  for (const bad of ["", "bad space", "x".repeat(129), "a/b"]) {
    await assert.rejects(p.tickets.close(created.id, { revision: 1, requestId: bad }), {
      code: "invalid_request",
    });
  }
  for (const badRevision of [0, -1, 1.5]) {
    await assert.rejects(
      p.tickets.close(created.id, { revision: badRevision, requestId: "bad-rev" }),
      { code: "invalid_request" },
    );
  }
  for (const badTaskId of [0, -1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(p.router.work.mutate({ action: "open", content: body }, badTaskId), {
      code: "invalid_request",
    });
  }
  assert.equal((await p.tickets.get(created.id)).revision, 1);

  const closed = await p.tickets.close(created.id, { revision: 1, requestId: "close-1" });
  const reopened = await p.tickets.open(created.id, {
    revision: closed.revision,
    requestId: "open-1",
  });
  const replayClose = await p.tickets.close(created.id, { revision: 1, requestId: "close-1" });
  assert.equal(replayClose.closedAt, undefined);
  assert.equal(replayClose.revision, reopened.revision);
  await assert.rejects(p.tickets.close(created.id, { revision: 2, requestId: "close-1" }), {
    code: "idempotency_mismatch",
  });
  const facts = ticketFactTexts(await conversationEntries(p.root)).filter((text) =>
    text.includes("User closed Ticket"),
  );
  assert.equal(facts.length, 1);

  await p.router.work.mutate(
    { action: "close", ticketId: created.id, revision: reopened.revision },
    5301,
  );
  const replayOpen = await p.tickets.open(created.id, {
    revision: closed.revision,
    requestId: "open-1",
  });
  assert.ok(replayOpen.closedAt !== undefined, "replayed open receipt must not reopen the Ticket");

  const beforeRace = await p.tickets.list();
  const same = await Promise.all(
    Array.from({ length: 8 }, () =>
      p.router.work.mutate({ action: "open", content: "# Concurrent receipt\n" }, 5302),
    ),
  );
  for (const item of same) assert.deepEqual(item, same[0]);
  const afterRace = await p.tickets.list();
  assert.equal(afterRace.length, beforeRace.length + 1);
  const newId = afterRace.find((ticket) => !beforeRace.some((old) => old.id === ticket.id))?.id;
  assert.ok(newId);
  assert.equal((await p.tickets.get(newId)).revision, 1);

  const results = await Promise.allSettled([
    p.router.work.mutate({ action: "open", content: "# Winner A\n" }, 5303),
    p.router.work.mutate({ action: "open", content: "# Winner B\n" }, 5303),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.find((r) => r.status === "rejected");
  assert.equal((rejected as PromiseRejectedResult).reason.code, "idempotency_mismatch");
});

test("deleting a closed Ticket retires identity and state without reusing numbers or resurrecting records", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("Alpha findings"), 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, {
    title: "Alpha",
    prompt: "Alpha task",
    content: "# Alpha brief\n\nFindings body",
  });
  const b = await startTicket(p, { title: "Beta", prompt: "Beta task" });
  await waitFor(() => isProjectQuiet(p), "workers settled");
  await p.tickets.close(a.id, { revision: a.revision, requestId: "close-a" });

  await assert.rejects(userDeleteTicket(p, b.id), { code: "ticket_busy" });

  const toDelete = await p.tickets.get(a.id);
  const input = { revision: toDelete.revision, requestId: "delete-alpha" };
  assert.equal(await p.tickets.delete(a.id, input), a.id);
  assert.equal(await p.tickets.delete(a.id, input), a.id);
  await assert.rejects(
    p.tickets.delete(a.id, { revision: toDelete.revision + 1, requestId: "delete-alpha" }),
    { code: "idempotency_mismatch" },
  );

  await assert.rejects(p.tickets.get(a.id), { code: "ticket_not_found" });
  assert.deepEqual(await p.tickets.list(), [await p.tickets.get(b.id)]);
  assert.deepEqual(
    (await p.tickets.search({ q: "Findings body" })).tickets.map((ticket) => ticket.id),
    [],
  );
  await assert.rejects(p.tickets.workerTicket(a.workerId), { code: "ticket_not_found" });
  await assert.rejects(p.tickets.result(a.id, a.workerId), { code: "ticket_not_found" });
  await assert.rejects(routerSendTicket(p, a.id, { kind: "send", workerId: a.workerId }, "again"), {
    code: "ticket_not_found",
  });
  await assert.rejects(routerSendTicket(p, b.id, { kind: "send", workerId: a.workerId }, "cross"), {
    code: "ticket_not_found",
  });
  const commands: RouterTicketCommand[] = [
    { action: "open", ticketId: a.id, revision: toDelete.revision },
    { action: "close", ticketId: a.id, revision: toDelete.revision },
    {
      action: "edit",
      ticketId: a.id,
      revision: toDelete.revision,
      edits: [{ oldText: "Alpha", newText: "Omega" }],
    },
  ];
  for (const [index, command] of commands.entries()) {
    await assert.rejects(p.router.work.mutate(command, 5400 + index), { code: "ticket_not_found" });
  }
  await assert.rejects(
    p.tickets.open(a.id, { revision: toDelete.revision, requestId: "open-deleted" }),
    {
      code: "ticket_not_found",
    },
  );
  assert.equal(await p.harness.snapshot(TicketDoc, a.id, context), undefined);

  const workerRun = await p.harness.snapshot(
    WorkerRunDoc,
    workerConversationId(a.workerId),
    context,
  );
  assert.equal(workerRun?.ticketId, undefined);
  assert.equal(workerRun?.worker, undefined);
  const boundInTx = await p.harness.commit(
    async (tx) => workerInTx(tx, a.workerId).then((owner) => Boolean(owner)),
    context,
  );
  assert.equal(boundInTx, false);

  const deleteFacts = ticketFactTexts(await conversationEntries(p.root)).filter((text) =>
    text.includes(`User deleted Ticket ${a.id}`),
  );
  assert.equal(deleteFacts.length, 1);

  const reopened = await f.restart();
  await assert.rejects(reopened.tickets.get(a.id), { code: "ticket_not_found" });
  const fresh = await reopened.router.work.create({ content: "# Gamma\n" });
  assert.notEqual(fresh.id, a.id);
  assert.ok(TicketId.number(fresh.id) > TicketId.number(a.id));
});

test("closeWorker and Ticket reads return detached plain snapshots, never settled Draft proxies", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("Detailed worker report"), 10),
  });
  t.after(() => f.close());
  const p = f.project;
  const started = await startTicket(p, { title: "Model check", prompt: "Do work" });
  await waitFor(() => isProjectQuiet(p), "worker reply delivered");

  const closedWorkerResult = await p.router.work.closeWorker(started.workerId);
  assert.equal(closedWorkerResult.closed, true);
  const json = JSON.stringify(closedWorkerResult);
  assert.ok(json.includes("Model check") || json.includes(started.id));
  assert.equal(typeof closedWorkerResult.ticket.workers[0]?.id, "string");

  const stored = await p.tickets.get(started.id);
  const returnedTicket = closedWorkerResult.ticket;
  try {
    returnedTicket.content = "local tamper";
    returnedTicket.workers.length = 0;
  } catch {
    // frozen snapshots may reject writes; they must still never read from a revoked Draft
  }
  assert.ok(JSON.stringify(returnedTicket).length >= 0);
  const after = await p.tickets.get(started.id);
  assert.equal(after.content, stored.content);
  assert.equal(after.workers.length, stored.workers.length);
  assert.equal(after.revision, stored.revision);
});

test("close never silently drops final edits on closed Tickets or failed no-ops", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const p = f.project;
  const created = await p.router.work.create({
    content: "# Close edits\n\nRule A stays.\n\nRule B goes.\n",
  });
  const closeWithEdits = {
    action: "close" as const,
    ticketId: created.id,
    revision: 1,
    edits: [
      { oldText: "Rule A stays.", newText: "Rule A verified." },
      { oldText: "\n\nRule B goes.", newText: "" },
    ],
  };

  const closed = await p.router.work.mutate(closeWithEdits, 5601);
  assert.equal(closed.changed, true);
  assert.equal(closed.revision, 2);
  const closedTicket = await p.tickets.get(created.id);
  assert.ok(closedTicket.closedAt);
  assert.match(closedTicket.content, /Rule A verified/);
  assert.doesNotMatch(closedTicket.content, /Rule B/);

  assert.deepEqual(await p.router.work.mutate(closeWithEdits, 5601), closed);

  const repeat = await p.router.work.mutate(
    { action: "close", ticketId: created.id, revision: 2 },
    5602,
  );
  assert.deepEqual(repeat, { id: created.id, revision: 2, title: closed.title, changed: false });

  for (const edits of [
    [{ oldText: "Rule A verified.", newText: "Rule A changed later" }],
    [{ oldText: "Rule A verified.", newText: "Rule A verified." }],
  ]) {
    await assert.rejects(
      p.router.work.mutate({ action: "close", ticketId: created.id, revision: 2, edits }, 5603),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "invalid_request");
        assert.match((error as Error).message, /closed/);
        return true;
      },
    );
  }
  const unchangedClosed = await p.tickets.get(created.id);
  assert.equal(unchangedClosed.content, closedTicket.content);
  assert.equal(unchangedClosed.revision, 2);

  const t2 = await p.router.work.create({ content: "# Small\n\nOnly line.\n" });
  await assert.rejects(
    p.router.work.mutate(
      {
        action: "close",
        ticketId: t2.id,
        revision: 1,
        edits: [{ oldText: "# Small\n\nOnly line.\n", newText: "  \n" }],
      },
      5610,
    ),
    { code: "invalid_request" },
  );
  await assert.rejects(
    p.router.work.mutate(
      {
        action: "close",
        ticketId: t2.id,
        revision: 1,
        edits: [{ oldText: "Missing", newText: "x" }],
      },
      5611,
    ),
    { code: "invalid_request" },
  );
  await assert.rejects(
    p.router.work.mutate({ action: "close", ticketId: t2.id, revision: 1, edits: [] }, 5612),
    { code: "invalid_request" },
  );
  const stillOpen = await p.tickets.get(t2.id);
  assert.equal(stillOpen.closedAt, undefined);
  assert.equal(stillOpen.revision, 1);
  assert.equal(stillOpen.content, t2.content);

  const retryOk = await p.router.work.mutate(
    {
      action: "close",
      ticketId: t2.id,
      revision: 1,
      edits: [{ oldText: "Only line.", newText: "Only verified line." }],
    },
    5610,
  );
  assert.equal(retryOk.changed, true);
  assert.equal(retryOk.revision, 2);
  assert.match((await p.tickets.get(t2.id)).content, /Only verified line/);
});
