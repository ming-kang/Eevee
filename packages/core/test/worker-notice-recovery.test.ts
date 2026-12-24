import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as ai from "@earendil-works/pi-ai";
import { createRegistry, Harness, InboxDoc, type Storage } from "@earendil-works/pi-durable";
import {
  extractContentText,
  formatEeveeRef,
  parseNoticeData,
  type TicketId,
  WorkerId,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, TicketDoc, WorkerRunDoc } from "../src/docs.ts";
import type { ProjectHandle } from "../src/index.ts";
import { enqueueReplyNoticeInTx, RouterOutboxDoc } from "../src/router-outbox.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { finishWorkerRunInTx } from "../src/worker-report.ts";
import * as fx from "./project-fixture.ts";

const CTX = BACKGROUND_CONTEXT;
const TITLE = "Batch";
const FIRST_TEXT = "First worker complete answer.";
const SECOND_TEXT = "Second worker complete answer.";
const TICKET = { content: `# ${TITLE}\n` };
const say = ai.fauxAssistantMessage;
const { lastNonSystem: lastOf, messageText: textOf, waitFor: wait } = fx;

type Seeded = { id: TicketId; a: WorkerId; b: WorkerId; entryA: number; entryB: number };
type Gate = ReturnType<typeof Promise.withResolvers<void>>;

async function seedReplies(h: Harness, id: TicketId): Promise<Seeded> {
  return h.commit(async (tx) => {
    const doc = await tx.doc(TicketDoc, id, null);
    const ticket = doc.ticket;
    assert.ok(ticket);
    const [a, b] = ticket.workers;
    assert.ok(a && b);
    const stateA = await tx.doc(WorkerRunDoc, workerConversationId(a.id));
    const stateB = await tx.doc(WorkerRunDoc, workerConversationId(b.id));
    stateA.runStartedAt = 1;
    stateB.runStartedAt = 1;
    stateA.editedPaths = ["src/a.ts"];
    stateB.editedPaths = ["src/b.ts"];
    const entryARec = await tx.appendEntry(workerConversationId(a.id), {
      kind: "pi.assistant",
      model: [say(FIRST_TEXT)],
    });
    const entryBRec = await tx.appendEntry(workerConversationId(b.id), {
      kind: "pi.assistant",
      model: [say(SECOND_TEXT)],
    });
    await finishWorkerRunInTx(tx, ticket, a, stateA, {
      outcome: "answered",
      text: FIRST_TEXT,
      entryId: entryARec.id,
      truncated: false,
    });
    await finishWorkerRunInTx(tx, ticket, b, stateB, {
      outcome: "answered",
      text: SECOND_TEXT,
      entryId: entryBRec.id,
      truncated: false,
    });
    return { id, a: a.id, b: b.id, entryA: entryARec.id, entryB: entryBRec.id };
  }, CTX);
}

function noticeParts(data: unknown, content: unknown): WorkerReplyNoticeData[] {
  const notice = parseNoticeData(data);
  if (notice?.type !== "worker_replies") return [];
  const text = extractContentText(content);
  for (const report of notice.replies) {
    assert.ok(
      text.includes(
        `${report.workerId} on ${report.ticketId}] ${report.workerTitle} · ${report.title}`,
      ),
      text,
    );
    assert.ok(text.includes(report.body));
    if (report.answerEntryId !== undefined) {
      const link = formatEeveeRef({
        kind: "message",
        workerId: report.workerId,
        entryId: report.answerEntryId,
      });
      assert.ok(text.includes(`Reply link: [${link}](${link})`), text);
    }
  }
  return notice.replies;
}

async function queuedBatch(project: ProjectHandle) {
  const queue = await project.harness.snapshot(InboxDoc, project.root.id, CTX);
  const items = (queue?.items ?? []).filter(
    (item) => item.mode !== "write" && item.entry?.kind === NOTICE_ENTRY_KIND,
  );
  assert.ok(items.length <= 1);
  const item = items[0];
  if (!item || item.mode === "write") return [];
  return noticeParts(item.entry?.data, item.content);
}

async function expectReports(project: ProjectHandle, seed: Seeded, parts: WorkerReplyNoticeData[]) {
  assert.deepEqual(parts.map((p) => p.workerId).sort(), [seed.a, seed.b].sort());
  for (const part of parts) {
    const isA = part.workerId === seed.a;
    const text = isA ? FIRST_TEXT : SECOND_TEXT;
    const edited = isA ? ["src/a.ts"] : ["src/b.ts"];
    const entryId = isA ? seed.entryA : seed.entryB;
    assert.deepEqual(part, {
      body: text,
      ticketId: seed.id,
      workerId: part.workerId,
      workerTitle: isA ? "Check" : "Fix",
      title: TITLE,
      status: "replied",
      answerEntryId: entryId,
      editedPaths: edited,
    });
    const result = await project.tickets.result(seed.id, part.workerId);
    assert.equal(result.text, text);
    assert.deepEqual(result.editedPaths, edited);
    assert.equal((await fx.workerOf(project, seed.id, part.workerId)).reply?.entryId, entryId);
    assert.equal((await fx.workerOf(project, seed.id, part.workerId)).closedAt, undefined);
  }
}

async function outbox(h: Pick<Harness, "snapshot">): Promise<string[]> {
  const pending = ((await h.snapshot(RouterOutboxDoc, CTX))?.pending ?? []).flatMap((entry) =>
    "reply" in entry ? [entry] : [],
  );
  return pending.map(({ reply, urgent }) => `${reply.workerId}${urgent ? ":urgent" : ""}`);
}

function responder(gate?: { entered: Gate; release: Gate }): ai.FauxResponseFactory {
  return async (context) => {
    const last = lastOf(context);
    const text = last === undefined ? "" : textOf(last);
    if (gate && last?.role === "user" && text === "hold") {
      gate.entered.resolve();
      await gate.release.promise;
      return say("Router released.");
    }
    return say(text.startsWith("[Worker ") ? "Noted." : "Ack.");
  };
}

async function startPair(project: ProjectHandle) {
  const { id } = await fx.routerCreateTicket(project, TICKET);
  await fx.routerSendTicket(project, id, { kind: "start", title: "Check" }, "A.");
  await fx.routerSendTicket(project, id, { kind: "start", title: "Fix" }, "B.");
  return id;
}

async function deliveredReports(project: ProjectHandle) {
  const { items } = await project.router.entries({ order: "ascending" }, 100);
  const notices = items.filter((entry) => entry.kind === NOTICE_ENTRY_KIND);
  assert.equal(notices.length, 1);
  assert.deepEqual(await outbox(project.harness), []);
  return notices.flatMap((entry) =>
    noticeParts(entry.data, entry.model?.find((message) => message.role === "user")?.content),
  );
}

test("reopening delivers both buffered Worker replies exactly once in one batch with reply links", async (t) => {
  const f = await fx.openTestProject({
    config: { limits: { maxActiveWorkers: 0 } },
    responses: fx.fauxResponses(responder()),
  });
  t.after(() => f.close());
  const id = await startPair(f.project);
  let batch: Seeded | undefined;
  await f.restart(async (storage, models) => {
    const h = await Harness.open(storage, { models, registry: createRegistry() }, CTX);
    try {
      batch = await seedReplies(h, id);
      assert.deepEqual(await outbox(h), [batch.a, batch.b]);
    } finally {
      await h.close(CTX);
    }
  });
  assert.ok(batch);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await f.restart();
    await wait(() => fx.isProjectQuiet(f.project), "recovered replies");
    await expectReports(f.project, batch, await deliveredReports(f.project));
  }
});

test("Router closeWorker withdraws that Worker queued reply notices while other Worker notices stay queued", async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fx.openTestProject({
    prefix: "eevee-worker-notice-busy-",
    config: { title: TITLE, limits: { maxActiveWorkers: 0 } },
    responses: fx.fauxResponses(responder({ entered, release }), 30),
  });
  t.after(async () => {
    release.resolve();
    await f.close();
  });
  const p = f.project;
  await p.router.send("hold");
  await entered.promise;
  const id = await startPair(p);
  const s = await seedReplies(p.harness, id);
  await wait(async () => (await queuedBatch(p)).length === 2, "batch queued");
  await expectReports(p, s, await queuedBatch(p));

  const third = await fx.routerSendTicket(p, id, { kind: "start", title: "Recheck" }, "FOLLOW_UP");
  assert.equal((await queuedBatch(p)).length, 2);

  await fx.routerCloseWorker(p, s.a);
  const afterFirstClose = await queuedBatch(p);
  assert.deepEqual(
    afterFirstClose.map((part) => part.workerId),
    [s.b],
  );
  assert.equal((await fx.workerOf(p, id, s.a)).closedAt !== undefined, true);

  await fx.routerCloseWorker(p, s.b);
  assert.deepEqual(await queuedBatch(p), []);
  assert.deepEqual(await outbox(p.harness), []);

  await fx.routerCloseWorker(p, third.workerId);
  release.resolve();
  await wait(() => fx.isProjectQuiet(p), "Router released after closes");
  for (const idToCheck of [s.a, s.b, third.workerId]) {
    const worker = await fx.workerOf(p, id, idToCheck);
    assert.ok(worker.closedAt !== undefined);
  }
  assert.ok(
    (await fx.workerOf(p, id, s.a)).reply !== undefined,
    "Router close keeps reply pointer",
  );
});

async function enqueueSyntheticReply(
  project: ProjectHandle,
  ticketId: TicketId,
  workerId: WorkerId,
) {
  await project.harness.commit(async (tx) => {
    await enqueueReplyNoticeInTx(
      tx,
      {
        body: "Synthetic buffered body",
        ticketId,
        status: "replied",
        workerId,
        workerTitle: "Queued",
        title: "Queued notice",
        answerEntryId: 1,
        editedPaths: [],
      },
      Date.now(),
      true,
    );
  }, CTX);
}

test("recovers a queued outbox reply notice after a transient outbox snapshot rejection", async (t) => {
  const errors: unknown[] = [];
  const f = await fx.openTestProject({
    prefix: "eevee-worker-notice-retry-",
    config: { title: TITLE, limits: { maxActiveWorkers: 0 } },
    responses: fx.fauxResponses(responder()),
    project: { onError: (error) => errors.push(error) },
  });
  t.after(() => f.close());

  const { id } = await fx.routerCreateTicket(f.project, { content: "# Queued notice\n" });
  const workerId = WorkerId.from(77);
  await f.project.settled();

  const harness = f.project.harness;
  const originalSnapshot = harness.snapshot.bind(harness) as (
    ...args: unknown[]
  ) => Promise<unknown>;
  let failOnce = true;
  harness.snapshot = ((...args: unknown[]) => {
    if (failOnce && args[0] === RouterOutboxDoc) {
      failOnce = false;
      return Promise.reject(new Error("transient outbox snapshot failure"));
    }
    return originalSnapshot(...args);
  }) as Harness["snapshot"];

  await enqueueSyntheticReply(f.project, id, workerId);
  await wait(() => errors.length === 1, "transient outbox error");
  await f.project.settled();
  assert.ok(
    f.project.busy || (await outbox(harness)).length === 0,
    "durable pending notice must not be stranded with project.busy === false",
  );

  await wait(() => fx.isProjectQuiet(f.project), "recovered reply notice");
  assert.deepEqual(await outbox(harness), []);
  assert.deepEqual(
    (await deliveredReports(f.project)).map((part) => [part.workerId, part.status, part.body]),
    [[workerId, "replied", "Synthetic buffered body"]],
  );
  assert.equal((await f.project.tickets.get(id)).closedAt, undefined);
  assert.equal(errors.length, 1);
});

test("real storage failure during notice delivery closes harness without retrying and recovers on reopen", async (t) => {
  const errors: unknown[] = [];
  const reports: string[] = [];
  const f = await fx.openTestProject({
    prefix: "eevee-worker-notice-storage-fail-",
    config: { title: TITLE, limits: { maxActiveWorkers: 0 } },
    responses: fx.fauxResponses(responder()),
    project: {
      onError: (error) => errors.push(error),
      onReport: (report) => reports.push(report.kind),
    },
  });
  let restoreStorageClose: (() => void) | undefined;
  t.after(async () => {
    restoreStorageClose?.();
    await f.close();
  });

  const { id } = await fx.routerCreateTicket(f.project, { content: "# Storage fail\n" });
  const started = { workerId: WorkerId.from(78) };
  await f.project.settled();

  let failOutboxCommit = false;
  let failedCommits = 0;
  let backingStorage: Storage | undefined;
  await f.restart(async (storage) => {
    backingStorage = storage;
    const originalCommit = storage.commit.bind(storage);
    storage.commit = async (batches, receive, context) => {
      if (
        failOutboxCommit &&
        batches.some((batch) =>
          batch.some(
            (write) =>
              write.type === "submission" &&
              write.value.requestId?.startsWith("eevee.ticket.ended:"),
          ),
        )
      ) {
        failedCommits += 1;
        throw new Error("storage offline during notice commit");
      }
      return originalCommit(batches, receive, context);
    };
  });
  assert.ok(backingStorage);
  const storage = backingStorage;
  const originalClose = storage.close.bind(storage);
  storage.close = async () => {};
  restoreStorageClose = () => {
    storage.close = originalClose;
  };

  failOutboxCommit = true;
  await enqueueSyntheticReply(f.project, id, started.workerId);

  const sessionEnd = await f.project.harness.closed;
  assert.equal(sessionEnd.kind, "failed");
  assert.ok(reports.includes("storage_failed"));
  await f.project.settled();
  assert.equal(f.project.busy, false);

  const errorsAtFailure = errors.length;
  const failedCommitsAtFailure = failedCommits;
  assert.equal(failedCommitsAtFailure, 1);

  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(errors.length, errorsAtFailure, "failed session must not keep retrying RouterFeed");
  assert.equal(failedCommits, failedCommitsAtFailure);
  assert.equal(f.project.busy, false);

  failOutboxCommit = false;
  await f.restart();
  await wait(() => fx.isProjectQuiet(f.project), "reopened notice delivery");
  assert.deepEqual(await outbox(f.project.harness), []);
  assert.deepEqual(
    (await deliveredReports(f.project)).map((part) => [part.workerId, part.status]),
    [[started.workerId, "replied"]],
  );
});

test("closing a project while RouterFeed is waiting to retry shuts down promptly", async (t) => {
  const errors: unknown[] = [];
  const f = await fx.openTestProject({
    prefix: "eevee-worker-notice-close-",
    config: { title: TITLE, limits: { maxActiveWorkers: 0 } },
    responses: fx.fauxResponses(responder()),
    project: { onError: (error) => errors.push(error) },
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await f.close();
  });

  const { id } = await fx.routerCreateTicket(f.project, { content: "# Close during retry\n" });
  const workerId = WorkerId.from(79);
  await f.project.settled();

  const harness = f.project.harness;
  const originalSnapshot = harness.snapshot.bind(harness) as (
    ...args: unknown[]
  ) => Promise<unknown>;
  harness.snapshot = ((...args: unknown[]) => {
    if (args[0] === RouterOutboxDoc) {
      return Promise.reject(new Error("persistent non-storage outbox error"));
    }
    return originalSnapshot(...args);
  }) as Harness["snapshot"];

  await enqueueSyntheticReply(f.project, id, workerId);
  await wait(() => errors.length >= 2, "exponential backoff active");
  await f.project.settled();

  const startedAt = Date.now();
  closed = true;
  await f.close();
  assert.ok(Date.now() - startedAt < 500, "project.close must not wait on retry backoff");
});
