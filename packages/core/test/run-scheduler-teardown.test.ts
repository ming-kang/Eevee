import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { TicketId, WorkerId } from "@eevee/protocol";
import { TicketDoc, WorkerRunDoc, WorkQueueDoc } from "../src/docs.ts";
import { RunScheduler } from "../src/run-scheduler.ts";
import { recordTicketRevision } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";

const CTX = BACKGROUND_CONTEXT;

async function flush(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

test("closed Ticket retains WorkQueue and persistent stopping through teardown failure and timer retry until cleanup succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    CTX,
  );
  t.after(() => harness.close(CTX).catch(() => undefined));

  const conversation = await harness.commit(
    (tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
    CTX,
  );
  const workerId = WorkerId.from(conversation.id);
  const conversationId = workerConversationId(workerId);
  const ticketId = TicketId.from(1);

  await harness.commit(async (tx) => {
    const doc = await tx.doc(TicketDoc, ticketId, null);
    doc.ticket = {
      id: ticketId,
      content: "# T",
      workers: [
        {
          id: workerId,
          title: "W",
          cwd: "/tmp",
          activeTasks: 1,
          startedAt: 1,
          closedAt: 50,
        },
      ],
      activeTasks: 1,
      failedTasks: 0,
      createdAt: 1,
      updatedAt: 50,
      revision: 1,
      closedAt: 50,
    };
    const state = await tx.doc(WorkerRunDoc, conversationId);
    state.stopping = true;
    const ticket = doc.ticket;
    await recordTicketRevision(tx, ticket, []);
  }, CTX);

  assert.deepEqual(
    (await harness.snapshot(WorkQueueDoc, CTX))?.ticketIds,
    [ticketId],
    "closed Ticket kept in WorkQueue while worker stopping",
  );

  let calls = 0;
  const firstCall = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const scheduler = new RunScheduler(harness, {
    context: CTX,
    onError: (error) => errors.push(error),
    stopTasks: async () => {
      calls++;
      if (calls === 1) {
        firstCall.resolve();
        await releaseFirst.promise;
        throw new Error("injected teardown failure");
      }
      return 1;
    },
  });
  t.after(() => scheduler.close());

  scheduler.request();
  await scheduler.idle();
  await firstCall.promise;
  await flush();
  assert.equal(
    (await harness.snapshot(WorkerRunDoc, conversationId, CTX))?.stopping,
    true,
    "stopping persists during teardown",
  );
  assert.deepEqual((await harness.snapshot(WorkQueueDoc, CTX))?.ticketIds, [ticketId]);

  releaseFirst.resolve();
  await flush(20);
  assert.equal(errors.length, 1, "teardown failure reported");
  assert.equal((await harness.snapshot(WorkerRunDoc, conversationId, CTX))?.stopping, true);
  assert.deepEqual((await harness.snapshot(WorkQueueDoc, CTX))?.ticketIds, [ticketId]);

  t.mock.timers.tick(1000);
  for (let i = 0; i < 60; i++) {
    await flush(5);
    if ((await harness.snapshot(WorkerRunDoc, conversationId, CTX))?.stopping === undefined) break;
  }
  assert.ok(calls >= 3, `expected retry stopTasks calls, got ${calls}`);
  assert.equal((await harness.snapshot(WorkerRunDoc, conversationId, CTX))?.stopping, undefined);
  assert.deepEqual(
    (await harness.snapshot(WorkQueueDoc, CTX))?.ticketIds,
    [],
    "WorkQueue entry released after teardown finishes on closed Ticket",
  );
});
