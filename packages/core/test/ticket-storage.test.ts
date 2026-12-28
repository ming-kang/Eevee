import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { createBackgroundShellTask } from "@eevee/agent";
import type { ProjectState } from "@eevee/protocol";
import {
  AgentScheduleDoc,
  NoticeEntry,
  TicketDoc,
  TicketIndexDoc,
  WorkerRunDoc,
} from "../src/docs.ts";
import { ProjectStateTracker } from "../src/project-state.ts";
import { ticketForConversation } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  openTestProject,
  routerCloseWorker,
  routerCreateTicket,
  routerEditTicket,
  routerSendTicket,
  startTicket,
  userCloseTicket,
  userDeleteTicket,
  waitFor,
  waitForTicketWorkerCleanup,
} from "./project-fixture.ts";

test("queued assignments are removed on Worker close without closing the Ticket", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project } = f;
  const { tickets } = project;
  const first = await startTicket(project, { title: "Check both", prompt: "Check A" });
  const second = await routerSendTicket(
    project,
    first.id,
    { kind: "start", profile: "Balanced", title: "B" },
    "Check B",
  );
  const { id } = second.ticket;
  await project.settled();
  const queued = (await project.harness.snapshot(AgentScheduleDoc, context))?.items ?? [];
  assert.equal(queued.length > 0, true);
  for (const workerId of [first.workerId, second.workerId]) {
    assert.ok(queued.some((item) => item.conversationId === workerConversationId(workerId)));
  }

  await routerCloseWorker(project, first.workerId);
  await routerCloseWorker(project, second.workerId);
  const closedTicket = await tickets.get(id);
  assert.equal(closedTicket.closedAt, undefined, "closing Workers does not close Ticket");
  assert.ok(closedTicket.workers.every((worker) => worker.closedAt !== undefined));
  assert.deepEqual((await project.harness.snapshot(AgentScheduleDoc, context))?.items, []);
  await waitForTicketWorkerCleanup(project, closedTicket);

  await userCloseTicket({ tickets }, id);
  assert.ok((await tickets.get(id)).closedAt !== undefined);
});

test("updating one Worker does not republish unrelated Tickets", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { project } = f;
  const { harness } = project;
  const worker = await startTicket(project, { title: "Running", prompt: "Wait" });
  const other = await routerCreateTicket(project, { content: `# Old\n\n${"x".repeat(8192)}` });
  await project.settled();
  const previous = await project.snapshot();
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
  await routerEditTicket(
    project,
    worker.id,
    { oldText: "# Running", newText: "# Running edited" },
    context,
  );
  const next = await project.snapshot();
  assert.equal(next.revisions?.tickets[worker.id], next.seq);
  assert.equal(next.revisions?.tickets[other.id], previous.revisions?.tickets[other.id]);
  assert.equal(next.revisions?.routerTasks, 0);
  assert.ok(kinds.includes(TicketDoc.definition.kind));
  for (const token of [TicketIndexDoc, WorkerRunDoc]) {
    assert.equal(kinds.includes(token.definition.kind), false);
  }
  kinds.length = 0;
  const convId = workerConversationId(worker.workerId);
  const taskId = await harness.commit(
    (tx) =>
      tx.createTask(
        createBackgroundShellTask(),
        {
          command: `${JSON.stringify(process.execPath)} -e 'setInterval(()=>{},1000)'`,
          shell: "bash",
        },
        { ownership: { kind: "conversation" }, conversationId: convId, background: true },
      ),
    context,
  );
  await waitFor(
    async () => (await project.tickets.get(worker.id)).activeTasks === 1,
    "task counted on ticket",
  );
  await project.settled();
  watch.detach();
  assert.ok(!kinds.includes(TicketDoc.definition.kind));
  assert.ok(!kinds.includes(WorkerRunDoc.definition.kind));
  assert.equal(
    writes.some((write) => write.includes("x".repeat(8192))),
    false,
  );
  assert.equal((await project.tickets.get(worker.id)).activeTasks, 1);
  assert.equal(
    (await project.snapshot()).tickets.find((item) => item.id === worker.id)?.activeTasks,
    1,
  );
  await harness.abortTask(taskId, context);
  await harness.waitForTask(taskId, context);
});

test("closing and deleting a Ticket keeps ownerless Worker membership until retirement", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { id, workerId } = await startTicket(f.project, { title: "First", prompt: "Do it" });
  const { harness, tickets } = await f.restart();
  assert.equal(
    (await ticketForConversation(harness, workerConversationId(workerId), context))?.ticket.id,
    id,
  );
  assert.equal((await f.project.tickets.get(id)).workers.length, 1);
  await routerCloseWorker(f.project, workerId);
  await waitForTicketWorkerCleanup(f.project, await tickets.get(id));
  await userCloseTicket({ tickets }, id);
  assert.deepEqual((await harness.snapshot(AgentScheduleDoc, context))?.items, []);
  assert.deepEqual((await harness.snapshot(TicketIndexDoc, context))?.openIds, []);
  assert.deepEqual((await harness.snapshot(TicketIndexDoc, context))?.closedIds, [id]);
  assert.ok((await tickets.get(id)).closedAt !== undefined);
  const conversationId = workerConversationId(workerId);
  const record = await harness.commit((tx) => tx.conversation(conversationId), context);
  assert.ok(record);
  assert.equal(record.owner, undefined, "Worker conversation stays ownerless");
  assert.equal((await ticketForConversation(harness, conversationId, context))?.ticket.id, id);
  await userDeleteTicket({ tickets }, id);
  assert.equal(await ticketForConversation(harness, conversationId, context), undefined);
  assert.equal(await harness.snapshot(TicketDoc, id, context), undefined);
  assert.deepEqual((await harness.snapshot(TicketIndexDoc, context))?.closedIds, []);
});

test("a task start updates the derived project view without rewriting the Ticket doc", async (t) => {
  const fixture = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => fixture.close());
  const { project } = fixture;
  const { harness } = project;
  const { workerId } = await startTicket(project, {
    title: "Full history",
    prompt: "Wait",
  });
  await project.settled();
  const before = await project.snapshot();
  const observed: number[] = [];
  const stop = project.subscribe((state) => {
    const ticket = state.tickets.find((item) => item.activeTasks > 0);
    if (ticket) observed.push(ticket.activeTasks);
  });
  t.after(stop);
  const convId = workerConversationId(workerId);
  const taskId = await harness.commit(
    (tx) =>
      tx.createTask(
        createBackgroundShellTask(),
        {
          command: `${JSON.stringify(process.execPath)} -e 'setInterval(()=>{},1000)'`,
          shell: "bash",
        },
        { ownership: { kind: "conversation" }, conversationId: convId, background: true },
      ),
    context,
  );
  await waitFor(() => observed.includes(1), "task start observed on project view");
  assert.ok((await project.snapshot()).seq > before.seq);
  await project.questions.create({ items: [{ question: "Continue?" }] });
  assert.equal((await project.snapshot()).tickets[0]?.activeTasks, 1);
  await harness.abortTask(taskId, context);
  await harness.waitForTask(taskId, context);
});

test("a Worker's reply leaves the Router's own task list alone, and a Router task refreshes it", async (t) => {
  const fixture = await openTestProject({ responses: fauxResponses(() => reply("Done.")) });
  t.after(() => fixture.close());
  const { project } = fixture;
  const snapshots: ProjectState[] = [];
  t.after(project.subscribe((state) => snapshots.push(state)));
  await startTicket(project, { title: "Check", prompt: "Check it." });
  await waitFor(() => isProjectQuiet(project), "the reply reaches the Router");
  const entries = await project.harness.commit(
    async (tx) => (await tx.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 50)).items,
    context,
  );
  assert.ok(entries.some((entry) => entry.kind === NoticeEntry.kind));
  const beforeRouterTask = snapshots.length;
  assert.ok(beforeRouterTask > 0);
  assert.ok(snapshots.every((state) => !state.revisions?.routerTasks));

  const routerTaskId = await project.harness.commit(
    (tx) =>
      tx.createTask(
        createBackgroundShellTask(),
        {
          command: `${JSON.stringify(process.execPath)} -e 'setInterval(()=>{},1000)'`,
          shell: "bash",
        },
        {
          ownership: { kind: "conversation" },
          conversationId: ROOT_CONVERSATION_ID,
          background: true,
        },
      ),
    context,
  );
  await waitFor(
    () =>
      snapshots.slice(beforeRouterTask).some((state) => state.revisions?.routerTasks === state.seq),
    "the Router task list refreshes",
  );
  await project.harness.abortTask(routerTaskId, context);
  await project.harness.waitForTask(routerTaskId, context);
});

test("a tracker opened while a task is active stops counting it once it ends", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const { harness } = f.project;
  const worker = await startTicket(f.project, { title: "Late tracker", prompt: "Wait" });
  const taskId = await harness.commit(
    (tx) =>
      tx.createTask(
        createBackgroundShellTask(),
        {
          command: `${JSON.stringify(process.execPath)} -e 'setInterval(()=>{},1000)'`,
          shell: "bash",
        },
        {
          ownership: { kind: "conversation" },
          conversationId: workerConversationId(worker.workerId),
          background: true,
        },
      ),
    context,
  );
  await waitFor(
    async () => (await f.project.tickets.get(worker.id)).activeTasks === 1,
    "task counted",
  );
  const { projectId } = await f.project.snapshot();
  const tracker = await ProjectStateTracker.open(harness, projectId, {});
  t.after(() => tracker.close());
  const active = () =>
    tracker.snapshot().tickets.find((item) => item.id === worker.id)?.activeTasks;
  assert.equal(active(), 1);
  await harness.abortTask(taskId, context);
  await harness.waitForTask(taskId, context);
  await waitFor(() => active() === 0, "the ended task leaves the count");
});
