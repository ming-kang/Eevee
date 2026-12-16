import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as ai from "@earendil-works/pi-ai";
import { type ConversationId, createRegistry, Harness, InboxDoc } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { extractContentText, parseNoticeData, type TicketReportNoticeData } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, TicketsDoc, WorkerRunDoc } from "../src/docs.ts";
import { RouterOutboxDoc } from "../src/events.ts";
import { openProject, type ProjectHandle, sendTicket, WorkerLauncher } from "../src/index.ts";
import { createTicketInTx } from "../src/ticket-ops.ts";
import { finishWorkerRunInTx, formatEditedPaths } from "../src/worker-report.ts";
import * as fx from "./project-fixture.ts";

const CTX = BACKGROUND_CONTEXT;
const TITLE = "Batch";
const BLOCKED = "Waiting for credentials.";
const PROGRESS = "Missing API key";
const DELIVERED = "Shipped fix B.";
const A3_TEXT = "A3 done.";
const WRITE = { path: "a3.ts", content: "a3" } as const;
const FOLLOW_UP = "Follow up.";
const TICKET = { title: TITLE, todos: [{ text: "Key" }, { text: "Fix" }] };
const say = ai.fauxAssistantMessage;
const call = ai.fauxToolCall;
const { lastNonSystem: lastOf, messageText: textOf, waitFor: wait } = fx;

async function createFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "eevee-worker-notice-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const faux = ai.fauxProvider({ models: [{ id: "faux-1" }] });
  const models = ai.createModels();
  models.setProvider(faux.provider);
  const model = { provider: faux.provider.id, modelId: "faux-1" };
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const modelSlots = { router: model, worker: model };
  const config = fx.createProjectConfigCell({ title: TITLE, workspaces: [dir], modelSlots });
  const open = (id: string) =>
    openProject(storage, { projectId: id, config, models: () => models });
  return { faux, models, config, storage, open };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;
type Seeded = { id: string; a: number; b: number; entryA: number; entryB: number; c?: number };
type Run = 1 | 2 | 3;
type Buffered = { h: Harness; s: Seeded; launcher: WorkerLauncher };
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

async function withBuffered<T>(f: Fixture, run: (ctx: Buffered) => Promise<T>): Promise<T> {
  const h = await Harness.open(f.storage, { models: f.models, registry: createRegistry() }, CTX);
  try {
    await h.root(CTX);
    const models = () => f.models;
    const config = () => f.config.current();
    const launcher = new WorkerLauncher({ models, registry: createRegistry(), config });
    const ticket = await h.commit((tx) => createTicketInTx(tx, TICKET), CTX);
    const send = (title: string, prompt: string) =>
      sendTicket(h, launcher, ticket.id, { kind: "start", title }, prompt, CTX, { by: "user" });
    await send("Check", "A.");
    await send("Fix", "B.");
    return await run({ h, s: await seed(h, ticket.id), launcher });
  } finally {
    await h.close(CTX);
  }
}

const RUNS = {
  1: { outcome: "blocked", text: BLOCKED, edited: ["src/a.ts"] },
  2: { outcome: "review", text: DELIVERED, edited: ["src/b.ts"] },
  3: { outcome: "review", text: A3_TEXT, edited: [WRITE.path] },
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
  runs: readonly Run[],
  parts: TicketReportNoticeData[],
) {
  const ticket = await project.tickets.get(seed.id);
  assert.deepEqual(parts.map((p) => p.run).sort(), [...runs]);
  for (const run of runs) {
    const report = parts.find((p) => p.run === run);
    assert.ok(report);
    const text = report.body;
    const expected = RUNS[run];
    const result = await project.tickets.result(seed.id, run);
    const conversationId = run === 1 ? seed.a : run === 2 ? seed.b : seed.c;
    assert.ok(conversationId !== undefined);
    assert.equal(result.conversationId, conversationId);
    assert.equal(result.outcome, expected.outcome);
    assert.equal(result.text, expected.text);
    assert.deepEqual(result.editedPaths, expected.edited);
    assert.equal(result.entryRef?.conversationId, conversationId);
    if (run !== 3) assert.equal(result.entryRef?.entryId, run === 1 ? seed.entryA : seed.entryB);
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

async function expectDelivery(project: ProjectHandle, seed: Seeded, followUp = false) {
  await wait(() => fx.isProjectQuiet(project), "recovered reports");
  const entries = (await project.router.entries({ order: "ascending" }, 100)).items.filter(
    (e) => e.kind === NOTICE_ENTRY_KIND,
  );
  const parts = entries.flatMap((e) =>
    noticeParts(e.data, e.model?.find((m) => m.role === "user")?.content),
  );
  await expectReports(project, seed, followUp ? [1, 2, 3] : [1, 2], parts);
  assert.deepEqual(await outbox(project.harness), []);
  const report = await project.tickets.result(seed.id, followUp ? 3 : 2);
  if (followUp) {
    const prior = await project.tickets.result(seed.id, 1);
    assert.equal(prior.text, BLOCKED);
    assert.deepEqual(prior.entryRef, { conversationId: seed.a, entryId: seed.entryA });
    assert.equal(report.text, A3_TEXT);
  } else {
    assert.equal(entries.length, 1);
    assert.equal(report.text, DELIVERED);
    assert.equal(report.entryRef?.entryId, seed.entryB);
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
    if (last?.role === "user" && text.endsWith(FOLLOW_UP))
      return say([call("write", WRITE)], { stopReason: "toolUse" });
    if (last?.role === "toolResult" && context.messages.some((m) => textOf(m).endsWith(FOLLOW_UP)))
      return say(A3_TEXT);
    return say(text.startsWith("Ticket tk-") ? "Noted." : "Ack.");
  };
}

test("reopening recovers one report per Ticket, Worker and run from one buffered batch", async (t) => {
  const f = await createFixture(t);
  f.faux.setResponses(fx.fauxResponses(responder(), 8));
  const s = await withBuffered(f, async ({ h, s }) => {
    assert.deepEqual(await outbox(h), [`${s.a}:1:blocked`, `${s.b}:2:review`]);
    return s;
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const p = await f.open("worker-notice-recovery");
    try {
      await expectDelivery(p, s);
    } finally {
      await p.close();
    }
  }
});

test("a fresh A preserves queued reports until an explicit stop withdraws them", async (t) => {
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
  const { id } = await p.tickets.create(TICKET);
  await p.tickets.send(id, { kind: "start", title: "Check" }, "A.");
  await p.tickets.send(id, { kind: "start", title: "Fix" }, "B.");
  const s = await seed(p.harness, id);
  await wait(async () => (await queuedBatch(p)).length === 2, "batch");
  await expectReports(p, s, [1, 2], await queuedBatch(p));
  const a3 = await p.tickets.send(id, { kind: "start", title: "Recheck" }, FOLLOW_UP);
  assert.equal(a3.run, 3);
  assert.notEqual(a3.conversationId, s.a);
  await expectReports(p, s, [1, 2], await queuedBatch(p));
  assert.equal((await p.tickets.get(id)).workers.at(-1)?.status, "running");
  await p.tickets.update(id, { status: "stopped", allWorkers: true });
  assert.deepEqual(await queuedBatch(p), []);
  assert.deepEqual(await outbox(p.harness), [`${a3.conversationId}:3:stopped`]);
  release.resolve();
  f.config.update(({ limits, ...c }) => ({ ...c, limits: { ...limits, maxActiveWorkers: 2 } }));
  await p.configApplied();
  await wait(() => fx.isProjectQuiet(p), "explicit stop");
  assert.equal((await p.tickets.result(id, 1)).text, BLOCKED);
  assert.equal((await p.tickets.result(id, 2)).text, DELIVERED);
  assert.equal((await p.tickets.result(id, 3)).outcome, "stopped");
  const notices = (await p.router.entries({ order: "ascending" }, 100)).items.filter(
    (entry) => entry.kind === NOTICE_ENTRY_KIND,
  );
  const parts = notices.flatMap((entry) =>
    noticeParts(entry.data, entry.model?.find((message) => message.role === "user")?.content),
  );
  assert.deepEqual(
    parts.map((part) => [part.run, part.status]),
    [[3, "stopped"]],
  );
  assert.deepEqual(await outbox(p.harness), []);
});

test("starting a fresh A before delivery preserves both outbox reports and A1 history", async (t) => {
  const f = await createFixture(t);
  const s = await withBuffered(f, async ({ h, s, launcher }) => {
    const target = { kind: "start" as const, title: "Recheck" };
    const opts = { by: "user" as const };
    const a3 = await sendTicket(h, launcher, s.id, target, FOLLOW_UP, CTX, opts);
    assert.equal(a3.run, 3);
    assert.notEqual(a3.conversationId, s.a);
    assert.deepEqual(await outbox(h), [`${s.a}:1:blocked`, `${s.b}:2:review`]);
    return { ...s, c: a3.conversationId };
  });
  f.faux.setResponses(fx.fauxResponses(responder(), 20));
  const p = await f.open("worker-notice-early");
  try {
    await expectDelivery(p, s, true);
  } finally {
    await p.close();
  }
});
