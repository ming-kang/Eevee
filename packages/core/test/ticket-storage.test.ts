import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { TaskRecordDoc } from "@eevee/agent";
import { BackgroundTaskId, type ProjectChange } from "@eevee/protocol";
import {
  NOTICE_ENTRY_KIND,
  TicketDoc,
  TicketIndexDoc,
  WorkerBindingDoc,
  WorkerRunDoc,
  WorkQueueDoc,
} from "../src/docs.ts";
import { appendEvents, TicketEventsDoc } from "../src/events.ts";
import { recordTaskTransition } from "../src/task-events.ts";
import { ticketForConversation } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  openTestProject,
  routerCloseWorker,
  routerCreateTicket,
  routerSendTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("queued activity leaves internal revision alone and closing Workers records worker.closed events", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project } = f;
  const { tickets } = project;
  const first = await startTicket(project, { title: "Check both", prompt: "Check A" });
  const second = await routerSendTicket(
    project,
    first.id,
    { kind: "start", title: "B" },
    "Check B",
  );
  const { id } = second.ticket;
  await project.settled();
  const before = (await tickets.events(id)).events;
  assert.deepEqual(
    before.filter((event) => event.type !== "run.queued").map((event) => event.type),
    ["ticket.created", "run.assigned", "run.assigned"],
  );
  const queued = before.filter((event) => event.type === "run.queued");
  assert.deepEqual(
    queued.map((event) => event.workerId),
    [first.workerId, second.workerId],
  );
  const storedBefore = await project.harness.snapshot(TicketDoc, id, context);
  assert.equal(storedBefore?.ticket?.revision, 3, "queueing leaves revision alone");

  await routerCloseWorker(project, first.workerId);
  await routerCloseWorker(project, second.workerId);
  const changes = (await tickets.events(id)).events.slice(before.length);
  assert.deepEqual(
    changes.map((event) => [event.type, event.workerId]),
    [
      ["worker.closed", first.workerId],
      ["worker.closed", second.workerId],
    ],
  );
  const closedTicket = await tickets.get(id);
  assert.equal(closedTicket.closedAt, undefined, "closing Workers does not close Ticket");
  assert.ok(closedTicket.workers.every((worker) => worker.closedAt !== undefined));
  assert.deepEqual((await project.harness.snapshot(WorkQueueDoc, context))?.ticketIds, []);

  await tickets.close(id);
  assert.ok((await tickets.get(id)).closedAt !== undefined);
});

test("updating one Worker does not republish unrelated Tickets", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project } = f;
  const { harness } = project;
  const worker = await startTicket(project, { title: "Running", prompt: "Wait" });
  await routerCreateTicket(project, { content: `# Old\n\n${"x".repeat(8192)}` });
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
  await project.router.work.edit(
    worker.id,
    { oldText: "# Running", newText: "# Running edited" },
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
    writes.some((write) => write.includes("x".repeat(8192))),
    false,
  );
  assert.equal((await project.tickets.get(worker.id)).activeTasks, 1);
  assert.deepEqual((await harness.snapshot(WorkQueueDoc, context))?.taskTicketIds, [worker.id]);
});

test("only active Tickets survive in the work queue, with a durable owner per Worker", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { id, workerId } = await startTicket(f.project, { title: "First", prompt: "Do it" });
  const { harness, tickets } = await f.restart();
  assert.equal(
    (await ticketForConversation(harness, workerConversationId(workerId), context))?.ticket.id,
    id,
  );
  assert.deepEqual((await harness.snapshot(WorkQueueDoc, context))?.ticketIds, [id]);
  await routerCloseWorker(f.project, workerId);
  await tickets.close(id);
  assert.deepEqual((await harness.snapshot(WorkQueueDoc, context))?.ticketIds, []);
  assert.deepEqual((await harness.snapshot(TicketIndexDoc, context))?.openIds, []);
  assert.deepEqual((await harness.snapshot(TicketIndexDoc, context))?.closedIds, [id]);
  assert.ok((await tickets.get(id)).closedAt !== undefined);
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
        id,
        Array.from({ length: 1000 }, () => ({ type: "run.waiting" as const, data: {} })),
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
  const timeline = await harness.snapshot(TicketEventsDoc, id, context);
  assert.ok(timeline && !timeline.events.some((e) => e.type === "task.started"));
  assert.deepEqual(observed, [1]);
  assert.equal((await project.snapshot()).seq, before.seq + 1);
  await project.questions.create({ items: [{ question: "Continue?" }] });
  assert.equal((await project.snapshot()).tickets[0]?.activeTasks, 1);
});

test("a Worker's reply leaves the Router's own task list alone, and a Router task refreshes it", async (t) => {
  const fixture = await openTestProject({ responses: fauxResponses(() => reply("Done.")) });
  t.after(() => fixture.close());
  const { project } = fixture;
  const changes: ProjectChange[] = [];
  t.after(project.subscribeEvents({ change: (change) => changes.push(change) }));
  await startTicket(project, { title: "Check", prompt: "Check it." });
  await waitFor(() => isProjectQuiet(project), "the reply reaches the Router");
  const entries = await project.harness.commit(
    async (tx) => (await tx.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 50)).items,
    context,
  );
  assert.ok(entries.some((entry) => entry.kind === NOTICE_ENTRY_KIND));
  assert.ok(changes.length);
  assert.ok(changes.every((change) => !change.routerTasks));

  await project.harness.commit(async (tx) => {
    await tx.doc(TaskRecordDoc, ROOT_CONVERSATION_ID, BackgroundTaskId.from(9), {
      id: BackgroundTaskId.from(9),
      command: "serve",
      status: "running",
      startedAt: 1,
    });
  }, context);
  await waitFor(() => changes.at(-1)?.routerTasks === true, "the Router task list refreshes");
});
