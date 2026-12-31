import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { CommitChange, CommitObserver } from "@earendil-works/pi-durable";
import {
  type ProjectState,
  summarizeTicket,
  TicketId,
  TicketSchema,
  validateWithSchema,
} from "@eevee/protocol";
import { WorkerRunDoc } from "../src/docs.ts";
import { ProjectStateTracker } from "../src/project-state.ts";
import { listTickets } from "../src/ticket-ops.ts";
import { touchWorker } from "../src/ticket-store.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { toTicket } from "../src/views.ts";
import {
  fauxResponses,
  isProjectQuiet,
  openTestProject,
  routerCreateTicket,
  routerEditTicket,
  startTicket,
  userCloseTicket,
  userDeleteTicket,
  userOpenTicket,
  waitFor,
} from "./project-fixture.ts";

test("toTicket projects record fields, takes max Worker updatedAt, and hides internal Worker fields", () => {
  const now = 1_000;
  const ticket = toTicket(
    {
      id: TicketId.from(7),
      content: "# Seven\n\nBody",
      revision: 4,
      contentUpdatedAt: now + 10,
      createdAt: now,
      updatedAt: now + 20,
      workerIds: [],
      workers: [
        {
          id: "w-1" as never,
          title: "One",
          cwd: "eevee:work/",
          startedAt: now - 5,
          updatedAt: now + 50,
          editedPaths: ["a.ts"],
        },
        {
          id: "w-2" as never,
          title: "Two",
          cwd: "eevee:work/",
          startedAt: now - 3,
          updatedAt: now + 30,
          closedAt: now + 40,
        },
      ],
    },
    undefined,
    { activeTasks: 0, failedTasks: 0 },
  );
  assert.equal(ticket.revision, 4);
  assert.equal(ticket.contentUpdatedAt, now + 10);
  assert.equal(ticket.updatedAt, now + 50);
  assert.equal(ticket.workers[0]?.activity, "idle");
  assert.equal(ticket.workers[1]?.activity, "closed");
  assert.ok(!("updatedAt" in (ticket.workers[0] ?? {})));
  assert.ok(!("editedPaths" in (ticket.workers[0] ?? {})));
  assert.equal(validateWithSchema(TicketSchema, ticket).ok, true);
});

test("a real Worker reply updates only its own summary row and reads no storage in the tracker", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Conclusion with **bold**."), 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const other = await routerCreateTicket(p, {
    content: `# Quiet\n\n${"长文段落。".repeat(20_000)}\n`,
  });
  const first = await startTicket(p, {
    title: "Speaker",
    prompt: "Speak.",
    content: `# Speaker\n\n${"背景说明。".repeat(20_000)}`,
  });
  await waitFor(async () => {
    const row = (await p.snapshot()).tickets.find((item) => item.id === first.id);
    return row?.lastWorker?.text?.includes("Conclusion") === true;
  }, "initial worker reply on board");
  await waitFor(() => isProjectQuiet(p), "initial reply delivered to the Router");

  const { projectId } = await p.snapshot();
  const tracker = await ProjectStateTracker.open(p.harness, projectId);
  t.after(() => tracker.close());
  const base = tracker.snapshot();
  const quietBefore = base.tickets.find((row) => row.id === other.id);
  const activeBefore = base.tickets.find((row) => row.id === first.id);
  assert.ok(quietBefore && activeBefore);

  const harness = p.harness;
  const originalSnapshot = harness.snapshot.bind(harness);
  let storageSnapshots = 0;
  harness.snapshot = ((...args: unknown[]) => {
    storageSnapshots++;
    return Reflect.apply(originalSnapshot, harness, args);
  }) as typeof harness.snapshot;
  try {
    const convId = workerConversationId(first.workerId);
    await harness.commit(async (tx) => {
      const run = await tx.doc(WorkerRunDoc, convId);
      assert.ok(run.worker);
      run.worker.reply = { entryId: 321, summary: "Second note" };
      touchWorker(run.worker, activeBefore.updatedAt + 100);
    }, context);
    await waitFor(
      () =>
        tracker.snapshot().tickets.find((row) => row.id === first.id)?.lastWorker?.text ===
        "Second note",
      "tracker applies WorkerRunDoc reply",
    );
  } finally {
    harness.snapshot = originalSnapshot;
  }
  assert.equal(
    storageSnapshots,
    0,
    "tracker summarizes from publication maps without snapshot reads",
  );

  const after = tracker.snapshot();
  const quietAfter = after.tickets.find((row) => row.id === other.id);
  const activeAfter = after.tickets.find((row) => row.id === first.id);
  assert.equal(quietAfter, quietBefore);
  assert.equal(activeAfter?.updatedAt, activeBefore.updatedAt + 100);
  assert.equal(after.revisions?.tickets[other.id], base.revisions?.tickets[other.id]);
  assert.equal(after.revisions?.routerTasks, base.revisions?.routerTasks);

  const beforeChurnSeq = after.seq;
  const convId = workerConversationId(first.workerId);
  await harness.commit(async (tx) => {
    (await tx.doc(WorkerRunDoc, convId)).stopping = true;
  }, context);
  await harness.commit(async (tx) => {
    delete (await tx.doc(WorkerRunDoc, convId)).stopping;
  }, context);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(tracker.snapshot().seq, beforeChurnSeq);
});

test("shuffled changes from real transactions produce the same view as live and cold views", async (t) => {
  const f = await openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fauxResponses(() => reply("Never runs"), 5),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "A", prompt: "Queued A" });
  const b = await routerCreateTicket(p, { content: "# B\n\nInitial body\n" });
  const c = await routerCreateTicket(p, { content: "# C\n\n- [ ] keep\n" });
  const harness = p.harness;

  let shuffledTrackerAttached = false;
  const originalObserve = harness.observeCommits.bind(harness);
  harness.observeCommits = ((observer: CommitObserver) => {
    shuffledTrackerAttached = true;
    return originalObserve({
      advance(publication) {
        const changes: CommitChange[] = [...publication.changes].reverse();
        const midpoint = Math.floor(changes.length / 2);
        const rotated = [...changes.slice(midpoint), ...changes.slice(0, midpoint)];
        observer.advance({ ...publication, changes: rotated }, context);
      },
      end() {},
    });
  }) as typeof harness.observeCommits;
  let tracker: ProjectStateTracker;
  try {
    tracker = await ProjectStateTracker.open(harness, (await p.snapshot()).projectId);
  } finally {
    harness.observeCommits = originalObserve;
  }
  t.after(() => tracker.close());
  assert.ok(shuffledTrackerAttached);

  const assertParity = async (label: string) => {
    const expected = await p.snapshot();
    const actual = tracker.snapshot();
    assert.deepEqual(actual.tickets, expected.tickets, `${label}: tickets`);
    assert.deepEqual(actual.questions, expected.questions, `${label}: questions`);
    assert.deepEqual(actual.counts, expected.counts, `${label}: counts`);
    assert.equal(actual.history?.tickets, expected.history?.tickets, `${label}: history`);
  };

  await assertParity("after tracker open");

  await routerEditTicket(p, b.id, { oldText: "Initial body", newText: "Revised body" });
  await p.questions.create({ ticketId: b.id, items: [{ question: "Close while asked?" }] });
  await userCloseTicket(p, b.id);
  await assertParity("after close with question and edits");

  await userOpenTicket(p, b.id);
  await assertParity("after reopen");

  await harness.commit(async (tx) => {
    const run = await tx.doc(WorkerRunDoc, workerConversationId(a.workerId));
    assert.ok(run.worker);
    run.worker.reply = { entryId: 42, summary: "Wrote summary" };
    touchWorker(run.worker);
  }, context);
  await waitFor(async () => {
    const row = (await p.snapshot()).tickets.find((item) => item.id === a.id);
    return row?.lastWorker?.text === "Wrote summary";
  }, "live view sees manual reply");
  await assertParity("after worker reply");

  await userCloseTicket(p, b.id);
  await userDeleteTicket(p, b.id);
  await assertParity("after delete");

  const fresh = await listTickets(harness, context);
  for (const row of tracker.snapshot().tickets) {
    const full = fresh.find((ticket) => ticket.id === row.id);
    assert.ok(full);
    assert.deepEqual(row, summarizeTicket(full));
  }
  assert.ok(c);

  const cold = await ProjectStateTracker.open(harness, (await p.snapshot()).projectId);
  try {
    assert.deepEqual(cold.snapshot().tickets, tracker.snapshot().tickets);
    assert.deepEqual(cold.snapshot().counts, tracker.snapshot().counts);
  } finally {
    cold.close();
  }
});

test("Worker membership requires both ticket.workerIds and matching WorkerRunDoc ticketId", async (t) => {
  const f = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Owner A", prompt: "Hold" });
  const b = await routerCreateTicket(p, { content: "# Plain B\n" });
  const convId = workerConversationId(a.workerId);
  await p.harness.commit(async (tx) => {
    const run = await tx.doc(WorkerRunDoc, convId);
    assert.ok(run.worker);
    run.worker.reply = { entryId: 11, summary: "From A worker" };
  }, context);
  await waitFor(
    async () =>
      (await p.snapshot()).tickets.find((row) => row.id === a.id)?.lastWorker?.text ===
      "From A worker",
    "A summary shows worker",
  );

  await p.harness.commit(async (tx) => {
    (await tx.doc(WorkerRunDoc, convId)).ticketId = b.id;
  }, context);
  await waitFor(
    async () => !(await p.snapshot()).tickets.find((row) => row.id === a.id)?.lastWorker,
    "A drops worker once run.ticketId moves away",
  );
  let state: ProjectState = await p.snapshot();
  assert.equal(state.tickets.find((row) => row.id === b.id)?.lastWorker, undefined);

  await p.harness.commit(async (tx) => {
    (await tx.doc(WorkerRunDoc, convId)).ticketId = a.id;
  }, context);
  await waitFor(
    async () =>
      (await p.snapshot()).tickets.find((row) => row.id === a.id)?.lastWorker?.text ===
      "From A worker",
    "restoring run.ticketId restores A summary",
  );
  state = await p.snapshot();
  assert.equal(state.tickets.find((row) => row.id === b.id)?.lastWorker, undefined);
});
