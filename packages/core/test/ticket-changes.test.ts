import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { TicketId, WorkerId } from "@eevee/protocol";
import { AgentScheduleDoc, RouterDispatchEntry, TicketDoc, WorkerRunDoc } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { openTestProject, routerSendTicket, startTicket } from "./project-fixture.ts";

const open = { action: "open" as const, content: "# Review\n\nDraft\n\n- [ ] Check" };
const edits = [
  { oldText: "Draft", newText: "Verified" },
  { oldText: "[ ]", newText: "[x]" },
];

test("one receipt covers creation, exact batch edits, races and final edits on close", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { mutate } = f.project.router.work;
  const first = await mutate(open, 101);
  assert.equal(first.revision, 1);
  assert.deepEqual(await mutate(open, 101), first);
  await assert.rejects(mutate({ ...open, content: "Different" }, 101), {
    code: "idempotency_mismatch",
  });
  const ticketId = first.id;
  const patch = { action: "edit" as const, ticketId, revision: 1, edits };
  await assert.rejects(
    mutate(
      {
        ...patch,
        edits: [...edits, { oldText: "Check", newText: "Done" }, { oldText: "raft", newText: "" }],
      },
      102,
    ),
    /overlap/i,
  );
  await assert.rejects(
    mutate({ ...patch, edits: [...edits, { oldText: "Verified", newText: "Other" }] }, 103),
    /not found/,
  );
  assert.equal((await f.project.tickets.get(ticketId)).content, open.content);
  const [left, right] = await Promise.allSettled([mutate(patch, 104), mutate(patch, 105)]);
  const winner = left.status === "fulfilled" ? left : right;
  const failed = left.status === "fulfilled" ? right : left;
  assert.equal(winner.status, "fulfilled");
  assert.equal(failed.status, "rejected");
  assert.equal(failed.reason.code, "revision_conflict");
  const saved = await f.project.tickets.get(ticketId);
  assert.equal(saved.content, "# Review\n\nVerified\n\n- [x] Check");
  assert.equal(saved.revision, 2);
  const finish = await mutate(
    {
      action: "close",
      ticketId,
      revision: 2,
      edits: [{ oldText: "Check", newText: "Manual verification" }],
    },
    106,
  );
  assert.equal(finish.revision, 3);
  const reopened = await f.restart();
  const closed = await reopened.tickets.get(ticketId);
  assert.match(closed.content, /Manual verification/);
  assert.ok(closed.closedAt);
  const request = { revision: 3, requestId: "restore" };
  const restored = await reopened.tickets.open(ticketId, request);
  assert.equal(restored.revision, 4);
  assert.equal(restored.contentUpdatedAt, closed.contentUpdatedAt);
  assert.deepEqual(await reopened.tickets.open(ticketId, request), restored);
  await assert.rejects(reopened.tickets.close(ticketId, request), { code: "idempotency_mismatch" });
  await assert.rejects(reopened.tickets.close(ticketId, { revision: 2, requestId: "old" }), {
    code: "revision_conflict",
  });
  await assert.rejects(reopened.tickets.delete(ticketId, { revision: 4, requestId: "active" }), {
    code: "ticket_busy",
  });
  await reopened.tickets.close(ticketId, { revision: 4, requestId: "final" });
  const remove = { revision: 5, requestId: "remove" };
  await reopened.tickets.delete(ticketId, remove);
  assert.equal(await reopened.tickets.delete(ticketId, remove), ticketId);
  assert.deepEqual(
    await reopened.router.work.mutate(patch, left.status === "fulfilled" ? 104 : 105),
    winner.value,
  );
  assert.deepEqual(await reopened.router.work.mutate(open, 101), first);
  assert.deepEqual(await reopened.tickets.list(), []);
  assert.equal((await reopened.router.work.mutate(open, 107)).id, TicketId.from(2));
});

test("an edit commits each targeted instruction exactly once, with no partial fanout or wakeups", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project: p } = f;
  const a = await startTicket(p, {
    title: "Review",
    prompt: "Check navigation",
    content: open.content,
  });
  const b = await routerSendTicket(
    p,
    a.id,
    { kind: "start", title: "B", profile: "Balanced" },
    "Check sorting",
  );
  const c = await routerSendTicket(
    p,
    a.id,
    { kind: "start", title: "C", profile: "Balanced" },
    "Check tests",
  );
  const other = await startTicket(p, { title: "Unrelated", prompt: "Other" });
  const { mutate } = p.router.work;
  const ticketId = a.id;
  const patch = { action: "edit" as const, ticketId, revision: 1, edits };
  const guidance = [
    { workerId: a.workerId, message: "Use home" },
    { workerId: c.workerId, message: "Update tests" },
  ];
  const before = await p.tickets.get(ticketId);
  const queue = await p.harness.snapshot(AgentScheduleDoc, context);
  const noop = await mutate(
    { ...patch, edits: [{ oldText: "Draft", newText: "Draft" }], guidance },
    201,
  );
  assert.equal(noop.changed, false);
  for (const [n, target] of [other.workerId, WorkerId.from(999999), a.workerId].entries()) {
    await assert.rejects(
      mutate({ ...patch, guidance: [...guidance, { workerId: target, message: "bad" }] }, 202 + n),
      new RegExp(target),
    );
  }
  await assert.rejects(mutate({ ...patch, action: "close" }, 205), { code: "ticket_busy" });
  assert.deepEqual(await p.tickets.get(ticketId), before);
  assert.deepEqual(await p.harness.snapshot(AgentScheduleDoc, context), queue);
  const after = await mutate({ ...patch, guidance }, 206);
  assert.equal(after.revision, 2);
  const restarted = await f.restart();
  assert.deepEqual(await restarted.router.work.mutate({ ...patch, guidance }, 206), after);
  const pending = (await restarted.harness.snapshot(AgentScheduleDoc, context))?.items.filter(
    (item) => item.kind === "message",
  );
  assert.deepEqual(
    pending?.map((item) => [WorkerId.from(item.conversationId), item.content]),
    guidance.map((item) => [item.workerId, item.message]),
  );
  const entries = (await restarted.root.entries({ order: "ascending" }, 100, undefined, context))
    .items;
  assert.equal(
    entries.filter((entry) => RouterDispatchEntry.is(entry) && entry.data.text === "Use home")
      .length,
    1,
  );
  const stored = (await restarted.harness.snapshot(TicketDoc, ticketId, context))?.ticket;
  assert.ok(stored && !("workers" in stored));
  assert.deepEqual(stored.workerIds, [a.workerId, b.workerId, c.workerId]);
  assert.equal(
    (await restarted.harness.snapshot(WorkerRunDoc, workerConversationId(a.workerId), context))
      ?.worker?.id,
    a.workerId,
  );
});
