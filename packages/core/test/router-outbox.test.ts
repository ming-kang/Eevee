import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type Tx } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { type StoredTicket, type StoredWorker, WorkerRunDoc } from "../src/docs.ts";
import { appendEvents, EventsDoc, ticketEvent } from "../src/events.ts";
import { RouterOutboxDoc } from "../src/router-outbox.ts";
import { stopTicketInTx } from "../src/ticket-stop.ts";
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

async function seedRun(tx: Tx, id: string, n: number) {
  const { id: cid } = await tx.createConversation({ ownership: { kind: "ownerless" } });
  const worker: StoredWorker = {
    n,
    conversationId: cid,
    cwd: ".",
    title: `W${n}`,
    status: "running",
    activeTasks: 0,
    startedAt: 1,
    updatedAt: 1,
  };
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
    nextTodoSeq: 1,
  };
  return { ticket, worker, state: await tx.doc(WorkerRunDoc, cid) };
}

async function expectOutbox(h: Harness, expected: string[]) {
  const pending = (await h.snapshot(RouterOutboxDoc, CTX))?.pending ?? [];
  assert.deepEqual(
    pending.map((e) => `${e.ticketId}:${e.run}:${e.outcome}`),
    expected,
  );
  for (const entry of pending) {
    const ended = (await h.snapshot(EventsDoc, `ticket:${entry.ticketId}`, CTX))?.events.at(-1);
    assert.equal(ended?.type, "run.ended");
    assert.ok(entry.id > 0);
    assert.equal("routerNotice" in (ended ?? {}), false);
  }
}

test("standalone appendEvents of run.ended never enqueues router outbox entries", async (t) => {
  const h = await openHarness(t);
  const outcomes = ["review", "blocked", "failed", "stopped"] as const;
  await h.commit(
    (tx) =>
      appendEvents(
        tx,
        outcomes.map((outcome, i) => ({
          type: "run.ended" as const,
          ticketId: "tk-1",
          conversationId: 10 + i,
          run: i + 1,
          data: {
            outcome,
            durationMs: 1,
            ...(outcome === "stopped" ? { by: "user" as const } : {}),
          },
        })),
      ),
    CTX,
  );
  assert.equal((await h.snapshot(EventsDoc, "ticket:tk-1", CTX))?.events.length, 4);
  await expectOutbox(h, []);
});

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
      const { ticket, worker, state } = await seedRun(tx, `tk-f-${i}`, i + 1);
      state.specVersionRead = 1;
      if (item.outcome) state.outcome = item.outcome;
      if (item.stopBy) state.stopBy = item.stopBy;
      await finishWorkerRunInTx(tx, ticket, worker, state, item.end);
    }
  }, CTX);
  await expectOutbox(h, [
    "tk-f-0:1:review",
    "tk-f-1:2:blocked",
    "tk-f-2:3:failed",
    "tk-f-3:4:stopped",
  ]);
});

test("stopTicketInTx on queued Worker notifies for user stop after invalidation, not router stop", async (t) => {
  const h = await openHarness(t);
  for (const by of ["user", "router"] as const) {
    await h.commit(async (tx) => {
      const { ticket, worker, state } = await seedRun(tx, `tk-q-${by}`, 2);
      const outbox = await tx.doc(RouterOutboxDoc);
      outbox.pending.push({
        id: 999,
        ticketId: ticket.id,
        conversationId: worker.conversationId,
        run: 1,
        at: 1,
        outcome: "review",
      });
      state.execution = { kind: "queued", seq: 1, inputs: ["Work."] };
      const events = await stopTicketInTx(tx, ticket, "all", by, 42);
      await appendEvents(
        tx,
        events.map((draft) => ticketEvent(ticket, draft, { revised: true })),
      );
    }, CTX);
  }
  await expectOutbox(h, ["tk-q-user:2:stopped"]);
});
