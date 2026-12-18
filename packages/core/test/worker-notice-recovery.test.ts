import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as ai from "@earendil-works/pi-ai";
import {
  type ConversationId,
  createRegistry,
  Harness,
  InboxDoc,
  type Storage,
} from "@earendil-works/pi-durable";
import { extractContentText, parseNoticeData, type TicketReportNoticeData } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, TicketsDoc, WorkerRunDoc } from "../src/docs.ts";
import { RouterOutboxDoc } from "../src/events.ts";
import type { ProjectHandle } from "../src/index.ts";
import { finishWorkerRunInTx, formatEditedPaths } from "../src/worker-report.ts";
import * as fx from "./project-fixture.ts";

const CTX = BACKGROUND_CONTEXT;
const TITLE = "Batch";
const BLOCKED = "Waiting for credentials.";
const PROGRESS = "Missing API key";
const DELIVERED = "Shipped fix B.";
const FOLLOW_UP = "Follow up.";
const TICKET = { title: TITLE, todos: [{ text: "Key" }, { text: "Fix" }] };
const say = ai.fauxAssistantMessage;
const { lastNonSystem: lastOf, messageText: textOf, waitFor: wait } = fx;

type Seeded = { id: string; a: number; b: number; entryA: number; entryB: number };
type Gate = ReturnType<typeof Promise.withResolvers<void>>;

async function seed(h: Harness, id: string): Promise<Seeded> {
  return h.commit(async (tx) => {
    const ticket = (await tx.doc(TicketsDoc)).tickets.find((item) => item.id === id);
    assert.ok(ticket);
    const [a, b] = ticket.workers;
    assert.ok(a && b);
    const specs = [
      { w: a, text: BLOCKED, outcome: "blocked" as const, edited: ["src/a.ts"] },
      { w: b, text: DELIVERED, outcome: undefined, edited: ["src/b.ts"] },
    ] as const;
    const entries: number[] = [];
    for (const { w, text, outcome, edited } of specs) {
      const cid = w.conversationId as ConversationId;
      const entry = await tx.appendEntry(cid, { kind: "test.reply", model: [say(text)] });
      const state = await tx.doc(WorkerRunDoc, cid);
      if (outcome) {
        w.progress = PROGRESS;
        state.outcome = outcome;
      }
      state.editedPaths = [...edited];
      state.specVersionRead = 1;
      const end = { outcome: "reply" as const, text, entryId: entry.id, truncated: false };
      await finishWorkerRunInTx(tx, ticket, w, state, end);
      entries.push(entry.id);
    }
    const [entryA, entryB] = entries;
    assert.ok(entryA && entryB);
    return { id, a: a.conversationId, b: b.conversationId, entryA, entryB };
  }, CTX);
}

const RUNS = {
  1: { outcome: "blocked", text: BLOCKED, edited: ["src/a.ts"] },
  2: { outcome: "review", text: DELIVERED, edited: ["src/b.ts"] },
} as const;
function noticeParts(data: unknown, content: unknown): TicketReportNoticeData[] {
  const notice = parseNoticeData(data);
  if (notice?.type !== "ticket_reports") return [];
  const text = extractContentText(content);
  for (const report of notice.reports) {
    assert.ok(text.includes(`Ticket ${report.ticketId} [${report.status}] ${report.title}`), text);
    assert.ok(text.includes(report.body));
    assert.ok(text.includes(formatEditedPaths(report.editedPaths)));
  }
  return notice.reports;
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

async function expectReports(
  project: ProjectHandle,
  seed: Seeded,
  parts: TicketReportNoticeData[],
) {
  const ticket = await project.tickets.get(seed.id);
  assert.deepEqual(parts.map((p) => p.run).sort(), [1, 2]);
  for (const run of [1, 2] as const) {
    const report = parts.find((p) => p.run === run);
    assert.ok(report);
    const text = report.body;
    const expected = RUNS[run];
    const result = await project.tickets.result(seed.id, run);
    const conversationId = run === 1 ? seed.a : seed.b;
    assert.equal(result.conversationId, conversationId);
    assert.equal(result.outcome, expected.outcome);
    assert.equal(result.text, expected.text);
    assert.deepEqual(result.editedPaths, expected.edited);
    assert.equal(result.entryRef?.conversationId, conversationId);
    assert.equal(result.entryRef?.entryId, run === 1 ? seed.entryA : seed.entryB);
    assert.deepEqual(report, {
      body: text,
      ticketId: seed.id,
      run,
      conversationId,
      title: TITLE,
      status: expected.outcome,
      specVersion: 1,
      currentSpecVersion: ticket.specVersion,
      answerEntryId: result.entryRef?.entryId,
      editedPaths: expected.edited,
    });
    assert.ok(text.startsWith(expected.text), text);
    assert.ok(!text.includes(formatEditedPaths(result.editedPaths)));
    assert.ok(!text.includes(run === 1 ? DELIVERED : BLOCKED));
    if (run === 1) {
      assert.ok(text.includes("Open to-dos (2/2)"));
      assert.ok(text.includes(`Progress: ${PROGRESS}`));
    }
  }
}

async function outbox(h: Pick<Harness, "snapshot">): Promise<string[]> {
  const pending = (await h.snapshot(RouterOutboxDoc, CTX))?.pending ?? [];
  return pending.map(({ conversationId, run, outcome }) => `${conversationId}:${run}:${outcome}`);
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
    return say(text.startsWith("Ticket tk-") ? "Noted." : "Ack.");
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

test("reopening delivers both buffered Worker reports exactly once in one batch", async (t) => {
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
      batch = await seed(h, id);
      assert.deepEqual(await outbox(h), [`${batch.a}:1:blocked`, `${batch.b}:2:review`]);
    } finally {
      await h.close(CTX);
    }
  });
  assert.ok(batch);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await f.restart();
    await wait(() => fx.isProjectQuiet(f.project), "recovered reports");
    await expectReports(f.project, batch, await deliveredReports(f.project));
  }
});

test("a fresh Worker preserves queued reports until an explicit stop withdraws them", async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fx.openTestProject({
    prefix: "eevee-worker-notice-busy-",
    projectId: "worker-notice-busy",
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
  const s = await seed(p.harness, id);
  await wait(async () => (await queuedBatch(p)).length === 2, "batch");
  await expectReports(p, s, await queuedBatch(p));
  const a3 = await fx.routerSendTicket(p, id, { kind: "start", title: "Recheck" }, FOLLOW_UP);
  assert.equal(a3.run, 3);
  assert.notEqual(a3.conversationId, s.a);
  await expectReports(p, s, await queuedBatch(p));
  assert.equal((await p.tickets.get(id)).workers.at(-1)?.status, "running");
  await p.tickets.stop(id, { status: "stopped", allWorkers: true });
  assert.deepEqual(await queuedBatch(p), []);
  assert.deepEqual(await outbox(p.harness), [`${a3.conversationId}:3:stopped`]);
  release.resolve();
  f.config.update(({ limits, ...c }) => ({ ...c, limits: { ...limits, maxActiveWorkers: 2 } }));
  await p.configApplied();
  await wait(() => fx.isProjectQuiet(p), "explicit stop");
  assert.equal((await p.tickets.result(id, 1)).text, BLOCKED);
  assert.equal((await p.tickets.result(id, 2)).text, DELIVERED);
  assert.equal((await p.tickets.result(id, 3)).outcome, "stopped");
  assert.deepEqual(
    (await deliveredReports(p)).map((part) => [part.run, part.status]),
    [[3, "stopped"]],
  );
});

test("recovers a stopped queued Worker notice after a transient outbox snapshot rejection", async (t) => {
  const errors: unknown[] = [];
  const f = await fx.openTestProject({
    prefix: "eevee-worker-notice-retry-",
    projectId: "worker-notice-retry",
    config: { title: TITLE, limits: { maxActiveWorkers: 0 } },
    responses: fx.fauxResponses(responder()),
    project: { onError: (error) => errors.push(error) },
  });
  t.after(() => f.close());

  const { id } = await fx.routerCreateTicket(f.project, { title: "Queued stop" });
  const started = await fx.routerSendTicket(
    f.project,
    id,
    { kind: "start", title: "Queued" },
    "Wait in queue.",
  );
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

  await f.project.tickets.stop(id, { status: "stopped", allWorkers: true });

  await wait(() => errors.length === 1, "transient outbox error");
  await f.project.settled();
  assert.ok(
    f.project.busy || (await outbox(harness)).length === 0,
    "durable pending notice must not be stranded with project.busy === false",
  );

  await wait(() => fx.isProjectQuiet(f.project), "recovered stopped queued Worker notice");
  assert.deepEqual(await outbox(harness), []);
  assert.equal((await f.project.tickets.result(id, 1)).outcome, "stopped");
  assert.deepEqual(
    (await deliveredReports(f.project)).map((part) => [part.run, part.status]),
    [[1, "stopped"]],
  );
  assert.equal(errors.length, 1);
  assert.equal(started.run, 1);
});

test("real storage failure during notice delivery closes harness without retrying and recovers on reopen", async (t) => {
  const errors: unknown[] = [];
  const reports: string[] = [];
  const f = await fx.openTestProject({
    prefix: "eevee-worker-notice-storage-fail-",
    projectId: "worker-notice-storage-fail",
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

  const { id } = await fx.routerCreateTicket(f.project, { title: "Storage fail" });
  const started = await fx.routerSendTicket(
    f.project,
    id,
    { kind: "start", title: "Queued" },
    "Wait in queue.",
  );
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
  await f.project.tickets.stop(id, { status: "stopped", allWorkers: true });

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
    (await deliveredReports(f.project)).map((part) => [part.run, part.status]),
    [[started.run, "stopped"]],
  );
});

test("closing a project while RouterFeed is waiting to retry shuts down promptly", async (t) => {
  const errors: unknown[] = [];
  const f = await fx.openTestProject({
    prefix: "eevee-worker-notice-close-",
    projectId: "worker-notice-close",
    config: { title: TITLE, limits: { maxActiveWorkers: 0 } },
    responses: fx.fauxResponses(responder()),
    project: { onError: (error) => errors.push(error) },
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await f.close();
  });

  const { id } = await fx.routerCreateTicket(f.project, { title: "Close during retry" });
  await fx.routerSendTicket(f.project, id, { kind: "start", title: "Queued" }, "Wait in queue.");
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

  await f.project.tickets.stop(id, { status: "stopped", allWorkers: true });
  await wait(() => errors.length >= 2, "exponential backoff active");
  await f.project.settled();

  const startedAt = Date.now();
  closed = true;
  await f.close();
  assert.ok(Date.now() - startedAt < 500, "project.close must not wait on retry backoff");
});
