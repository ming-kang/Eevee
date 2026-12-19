import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type Tx } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { TicketId, WorkerId } from "@eevee/protocol";
import {
  type StoredTicket,
  type StoredWorker,
  WorkerBindingDoc,
  WorkerRunDoc,
} from "../src/docs.ts";
import { EventsDoc } from "../src/events.ts";
import { nextRevision } from "../src/revision.ts";
import { RouterOutboxDoc } from "../src/router-outbox.ts";
import { stopTicketInTx } from "../src/ticket-closure.ts";
import { recordTicketRevision } from "../src/ticket-store.ts";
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
    dispatchNo: n,
    cwd: ".",
    title: `W${n}`,
    status: "running",
    activeTasks: 0,
    startedAt: 1,
    updatedAt: 1,
  };
  (await tx.doc(WorkerBindingDoc, worker.id, null)).ticketId = id;
  const ticket: StoredTicket = {
    id,
    title: id,
    body: "",
    todos: [],
    status: "running",
    workers: [worker],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    specVersion: 1,
    lastTodo: 0,
  };
  return { ticket, worker, state: await tx.doc(WorkerRunDoc, workerConversationId(worker.id)) };
}

async function expectOutbox(h: Harness, expected: string[]) {
  const pending = (await h.snapshot(RouterOutboxDoc, CTX))?.pending ?? [];
  assert.deepEqual(
    pending.map((e) => `${e.ticketId}:${e.dispatchNo}:${e.outcome}`),
    expected,
  );
  for (const entry of pending) {
    const ended = (await h.snapshot(EventsDoc, `ticket:${entry.ticketId}`, CTX))?.events.at(-1);
    assert.equal(ended?.type, "run.ended");
    assert.ok(entry.id > 0);
  }
}

test("finishWorkerRunInTx notifies on review, blocked, failed, and user stop only", async (t) => {
  const h = await openHarness(t);
  const cases = [
    { end: { outcome: "reply" as const, text: "ok", entryId: 1, truncated: false } },
    {
      outcome: "blocked" as const,
      end: { outcome: "reply" as const, text: "stuck", entryId: 2, truncated: false },
    },
    { end: { outcome: "failed" as const, failure: { reason: "error", detail: "boom" } } },
    { stopBy: "user" as const, end: { outcome: "stopped" as const } },
    { stopBy: "router" as const, end: { outcome: "stopped" as const } },
    { end: { outcome: "stopped" as const } },
  ];
  await h.commit(async (tx) => {
    for (const [i, item] of cases.entries()) {
      const { ticket, worker, state } = await seedRun(tx, TicketId.from(i + 1), i + 1);
      state.specVersionRead = 1;
      if (item.outcome) state.outcome = item.outcome;
      if (item.stopBy) state.stopBy = item.stopBy;
      await finishWorkerRunInTx(tx, ticket, worker, state, item.end);
    }
  }, CTX);
  await expectOutbox(h, ["t-1:1:review", "t-2:2:blocked", "t-3:3:failed", "t-4:4:stopped"]);
});

test("stopTicketInTx on queued Worker notifies for user stop after invalidation, not router stop", async (t) => {
  const h = await openHarness(t);
  for (const by of ["user", "router"] as const) {
    await h.commit(async (tx) => {
      const { ticket, worker, state } = await seedRun(
        tx,
        by === "user" ? TicketId.from(1) : TicketId.from(2),
        2,
      );
      const outbox = await tx.doc(RouterOutboxDoc);
      outbox.pending.push({
        id: 999,
        ticketId: ticket.id,
        workerId: worker.id,
        dispatchNo: 1,
        at: 1,
        outcome: "review",
      });
      state.execution = { kind: "queued", seq: 1, inputs: ["Work."] };
      const next = nextRevision(ticket, 42);
      const events = await stopTicketInTx(
        tx,
        ticket,
        { status: "stopped", allWorkers: true },
        by,
        next,
      );
      await recordTicketRevision(tx, ticket, events, next);
    }, CTX);
  }
  await expectOutbox(h, ["t-1:2:stopped"]);
});
