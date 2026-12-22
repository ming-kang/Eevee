import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { BackgroundTaskId } from "@eevee/protocol";
import {
  TicketDoc,
  TicketIndexDoc,
  WorkerBindingDoc,
  WorkerRunDoc,
  WorkQueueDoc,
} from "../src/docs.ts";
import { appendEvents, EventsDoc } from "../src/events.ts";
import { recordTaskTransition } from "../src/task-events.ts";
import { workerUpdateTicket } from "../src/ticket-ops.ts";
import { ticketForConversation } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
} from "./project-fixture.ts";

test("queued activity leaves the revision valid and stopping two Workers records one revision", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project } = f;
  const { tickets, router } = project;
  const first = await startTicket(project, { title: "Check both", prompt: "Check A" });
  const second = await routerSendTicket(
    project,
    first.id,
    { kind: "start", title: "B" },
    "Check B",
  );
  const { id, revision } = second.ticket;
  await project.settled();
  const before = (await tickets.events(id)).events;
  assert.deepEqual(
    before.filter((event) => event.rev !== undefined).map((event) => [event.type, event.rev]),
    [
      ["ticket.created", 1],
      ["ticket.status", 2],
      ["ticket.status", 3],
    ],
  );
  const queued = before.filter((event) => event.type === "run.queued");
  assert.deepEqual(
    queued.map((event) => event.workerId),
    [first.workerId, second.workerId],
  );
  assert.ok(queued.every((event) => event.rev === undefined));

  const stop = { status: "stopped", allWorkers: true } as const;
  const stopped = await router.work.update(id, { ...stop, expectedRevision: revision });
  assert.equal(stopped.revision, revision + 1);
  const changes = (await tickets.events(id)).events.slice(before.length);
  assert.deepEqual(
    changes.map((event) => [event.type, event.workerId]),
    [
      ["ticket.status", undefined],
      ["run.ended", first.workerId],
      ["run.ended", second.workerId],
    ],
  );
  for (const event of changes) {
    assert.equal(event.rev, stopped.revision);
    assert.equal(event.at, stopped.updatedAt);
  }

  await assert.rejects(router.work.update(id, { ...stop, expectedRevision: revision }), {
    code: "revision_conflict",
    currentRevision: stopped.revision,
    current: stopped,
  });
  assert.deepEqual(await router.work.update(id, stop), stopped);
  assert.deepEqual((await tickets.events(id)).events.slice(before.length), changes);
});

test("updating one Worker does not republish unrelated Tickets", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project } = f;
  const { harness } = project;
  const worker = await startTicket(project, { title: "Running", prompt: "Wait" });
  const archive = await routerCreateTicket(project, { title: "Old", body: "x".repeat(8192) });
  await project.settled();
  const writes: string[] = [];
  const kinds: string[] = [];
  const watch = harness.observeCommits({
    advance(publication) {
      for (const change of publication.changes) {
        if (change.type === "document" && change.kind === "change") {
          writes.push(JSON.stringify(change.value));
          kinds.push(change.record.kind);
        }
      }
    },
    end() {},
  });
  await workerUpdateTicket(
    {
      commit: harness.commit.bind(harness),
      conversationId: workerConversationId(worker.workerId),
    },
    { progress: "Working" },
    context,
  );
  assert.ok(kinds.includes(TicketDoc.definition.kind));
  for (const token of [TicketIndexDoc, WorkQueueDoc, WorkerRunDoc]) {
    assert.equal(kinds.includes(token.definition.kind), false);
  }
  await harness.commit(
    (tx) =>
      recordTaskTransition(tx, {
        kind: "started",
        at: Date.now(),
        conversationId: workerConversationId(worker.workerId),
        taskId: BackgroundTaskId.from(1),
        command: "echo hello",
      }),
    context,
  );
  await project.settled();
  watch.detach();
  assert.ok(writes.length);
  assert.equal(
    writes.some((write) => write.includes(archive.body)),
    false,
  );
  assert.equal((await project.tickets.get(worker.id)).activeTasks, 1);
  assert.deepEqual((await harness.snapshot(WorkQueueDoc, context))?.taskTicketIds, [worker.id]);
});

test("only active Tickets survive in the work queue, with a durable owner per Worker", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { id, workerId } = await startTicket(f.project, { title: "First", prompt: "Do it" });
  const { harness, tickets, router } = await f.restart();
  assert.equal(
    (await ticketForConversation(harness, workerConversationId(workerId), context))?.ticket.id,
    id,
  );
  assert.deepEqual((await harness.snapshot(WorkQueueDoc, context))?.ticketIds, [id]);
  await router.work.update(id, { status: "stopped", allWorkers: true });
  assert.deepEqual((await harness.snapshot(WorkQueueDoc, context))?.ticketIds, []);
  assert.deepEqual((await harness.snapshot(TicketIndexDoc, context))?.openIds, []);
  assert.deepEqual((await harness.snapshot(TicketIndexDoc, context))?.closedIds, [id]);
  assert.equal((await tickets.get(id)).status, "stopped");
  await tickets.delete(id);
  assert.equal(await harness.snapshot(WorkerBindingDoc, workerId, context), undefined);
  assert.equal(await harness.snapshot(TicketDoc, id, context), undefined);
  assert.deepEqual((await harness.snapshot(TicketIndexDoc, context))?.closedIds, []);
});

test("a task trimmed during its own commit still updates the project view atomically", async (t) => {
  const fixture = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => fixture.close());
  const { project } = fixture;
  const { harness } = project;
  const { id, workerId } = await startTicket(project, {
    title: "Full history",
    prompt: "Wait",
  });
  await project.settled();
  await harness.commit(
    (tx) =>
      appendEvents(
        tx,
        Array.from({ length: 1000 }, () => ({
          type: "ticket.seen" as const,
          ticketId: id,
          data: {},
        })),
      ),
    context,
  );
  const before = await project.snapshot();
  const observed: number[] = [];
  const stop = project.subscribeEvents({
    change: (change) => {
      for (const ticket of change.tickets) observed.push(ticket.activeTasks);
    },
  });
  t.after(stop);
  await harness.commit(
    (tx) =>
      recordTaskTransition(tx, {
        kind: "started",
        at: Date.now(),
        conversationId: workerConversationId(workerId),
        taskId: BackgroundTaskId.from(1),
        command: "echo ok",
      }),
    context,
  );
  const timeline = await harness.snapshot(EventsDoc, `ticket:${id}`, context);
  assert.ok(timeline && !timeline.events.some((e) => e.type === "task.started"));
  assert.deepEqual(observed, [1]);
  assert.equal((await project.snapshot()).seq, before.seq + 1);
  await project.questions.create({ items: [{ question: "Continue?" }] });
  assert.equal((await project.snapshot()).tickets[0]?.activeTasks, 1);
});
