import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type Tx } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { TicketId, WorkerId, type WorkerReplyNoticeData } from "@eevee/protocol";
import {
  type StoredTicket,
  type StoredWorker,
  TicketDoc,
  WorkerBindingDoc,
  WorkerRunDoc,
} from "../src/docs.ts";
import { TicketEventsDoc } from "../src/events.ts";
import { withdrawTicketNoticesInTx } from "../src/notice.ts";
import { RouterOutboxDoc } from "../src/router-outbox.ts";
import { closeWorkerInTx } from "../src/ticket-closure.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { finishWorkerRunInTx } from "../src/worker-report.ts";

const CTX = BACKGROUND_CONTEXT;

async function openHarness(t: { after(fn: () => Promise<void>): void }): Promise<Harness> {
  const h = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    CTX,
  );
  t.after(() => h.close(CTX));
  await h.root(CTX);
  return h;
}

async function seedRun(tx: Tx, id: TicketId, n: number) {
  const { id: cid } = await tx.createConversation({ ownership: { kind: "ownerless" } });
  const worker: StoredWorker = {
    id: WorkerId.from(cid),
    cwd: ".",
    title: `W${n}`,
    activeTasks: 0,
    startedAt: 1,
  };
  (await tx.doc(WorkerBindingDoc, worker.id, null)).ticketId = id;
  const ticket: StoredTicket = {
    id,
    content: `# Ticket ${n}\n`,
    workers: [worker],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  };
  (await tx.doc(TicketDoc, id, null)).ticket = ticket;
  const state = await tx.doc(WorkerRunDoc, workerConversationId(worker.id));
  state.runStartedAt = 1;
  return { ticket, worker, state };
}

async function pendingReplies(h: Harness) {
  const pending = (await h.snapshot(RouterOutboxDoc, CTX))?.pending ?? [];
  return pending.flatMap((entry) => ("reply" in entry ? [entry] : []));
}

async function expectOutbox(h: Harness, expected: string[]) {
  const pending = await pendingReplies(h);
  assert.deepEqual(
    pending.map((e) => `${e.reply.ticketId}${e.urgent ? ":urgent" : ""}`),
    expected,
  );
  for (const entry of pending) {
    const ended = (await h.snapshot(TicketEventsDoc, entry.reply.ticketId, CTX))?.events.at(-1);
    assert.equal(ended?.type, "run.ended");
    assert.ok(entry.id > 0);
  }
}

test("finishWorkerRunInTx notifies on normal replies and failures and skips closed Workers", async (t) => {
  const h = await openHarness(t);
  const seeds = await h.commit(async (tx) => {
    const out = [];
    for (let i = 0; i < 4; i++) out.push(await seedRun(tx, TicketId.from(i + 1), i + 1));
    return out;
  }, CTX);
  const ends = [
    { outcome: "answered" as const, text: "ok", entryId: 1, truncated: false },
    { outcome: "answered" as const, text: "cut", entryId: 2, truncated: true },
    { outcome: "failed" as const, failure: { reason: "error", detail: "boom" } },
    { outcome: "answered" as const, text: "too late", entryId: 4, truncated: false },
  ];
  for (let i = 0; i < ends.length; i++) {
    const seed = seeds[i];
    const end = ends[i];
    if (!seed || !end) continue;
    if (i === 3) {
      await h.commit(async (tx) => {
        const owner = await tx.doc(TicketDoc, seed.ticket.id, null);
        const ticket = owner.ticket;
        const worker = ticket?.workers[0];
        assert.ok(ticket && worker);
        worker.closedAt = 50;
        await finishWorkerRunInTx(
          tx,
          ticket,
          worker,
          await tx.doc(WorkerRunDoc, workerConversationId(worker.id)),
          end,
        );
      }, CTX);
      continue;
    }
    await h.commit(async (tx) => {
      const owner = await tx.doc(TicketDoc, seed.ticket.id, null);
      const ticket = owner.ticket;
      const worker = ticket?.workers[0];
      assert.ok(ticket && worker);
      const state = await tx.doc(WorkerRunDoc, workerConversationId(worker.id));
      state.runStartedAt = 1;
      if (end.outcome === "answered" && !end.truncated) {
        await finishWorkerRunInTx(tx, ticket, worker, state, end);
      } else {
        await tx.scanEntries(
          { conversationId: workerConversationId(worker.id), order: "ascending" },
          1,
        );
        await finishWorkerRunInTx(tx, ticket, worker, state, end);
      }
    }, CTX);
  }
  await expectOutbox(h, ["t-1", "t-2:urgent", "t-3:urgent"]);
  const [first] = await pendingReplies(h);
  assert.equal(first?.reply.status, "replied");
  assert.equal(first?.reply.answerEntryId, 1);
  assert.equal(first?.reply.body, "ok");
});

test("closeWorkerInTx closes queued Worker permanently and Worker-scoped withdrawal spares ticket_update notices", async (t) => {
  const h = await openHarness(t);
  const seeded = await h.commit(async (tx) => {
    const one = await seedRun(tx, TicketId.from(1), 1);
    const two = await seedRun(tx, TicketId.from(2), 2);
    return { w1: one.worker.id, w2: two.worker.id, t1: one.ticket.id, t2: two.ticket.id };
  }, CTX);
  const w1 = seeded.w1;
  const w2 = seeded.w2;

  const makeReply = (workerId: typeof w1, ticketId: typeof seeded.t1): WorkerReplyNoticeData => ({
    body: `body ${workerId}`,
    ticketId,
    status: "replied",
    workerId,
    title: "Ticket",
    answerEntryId: 7,
    editedPaths: [],
  });

  await h.commit(async (tx) => {
    const doc1 = (await tx.doc(TicketDoc, seeded.t1, null)).ticket;
    const doc2 = (await tx.doc(TicketDoc, seeded.t2, null)).ticket;
    assert.ok(doc1 && doc2);
    const worker1 = doc1.workers.find((w) => w.id === w1);
    const worker2 = doc2.workers.find((w) => w.id === w2);
    assert.ok(worker1 && worker2);
    const state1 = await tx.doc(WorkerRunDoc, workerConversationId(w1));
    state1.queue = { seq: 1, inputs: [{ text: "Work." }] };
    delete state1.runStartedAt;

    await closeWorkerInTx(tx, worker1, "router", 42);
    await closeWorkerInTx(tx, worker2, "user", 43);
    assert.equal(worker1.closedAt, 42);
    assert.equal(worker2.closedAt, 43);

    const outbox = await tx.doc(RouterOutboxDoc);
    outbox.pending.push(
      { id: 1, at: 1, reply: makeReply(w1, seeded.t1) },
      { id: 2, at: 2, reply: makeReply(w2, seeded.t1) },
      { id: 3, at: 3, reply: makeReply(w1, seeded.t2) },
    );
    await withdrawTicketNoticesInTx(tx, seeded.t1, { workerId: w1 });
  }, CTX);

  const pending = await pendingReplies(h);
  assert.deepEqual(
    pending.map((item) => item.reply.workerId),
    [w2, w1],
  );
  assert.deepEqual(
    pending.map((item) => item.reply.ticketId),
    [seeded.t1, seeded.t2],
  );

  const secondClose = await h.commit(async (tx) => {
    const worker = (await tx.doc(TicketDoc, seeded.t1, null)).ticket?.workers[0];
    assert.ok(worker);
    return closeWorkerInTx(tx, worker, "router", 99);
  }, CTX);
  assert.equal(secondClose.closedNow, false);
  assert.deepEqual(secondClose.events, []);
});
