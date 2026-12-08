import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
  type SystemMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationId,
  createRegistry,
  Harness,
  InboxDoc,
  SystemEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { parseNoticeData } from "@eevee/protocol";
import { localCalendarDate } from "../src/date-anchor.ts";
import {
  DATE_ANCHOR_ENTRY_KIND,
  NOTICE_ENTRY_KIND,
  ROUTER_MESSAGE_ENTRY_KIND,
  WorkerReportsDoc,
} from "../src/docs.ts";
import { openProject } from "../src/index.ts";
import { admitNotice } from "../src/notice.ts";
import { routerOpening } from "../src/project-runtime.ts";
import { QuiescenceLatch } from "../src/quiescence-latch.ts";
import { updateWorkerTicketProgress } from "../src/ticket-ops.ts";
import { formatEditedPaths } from "../src/worker-report.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

function lastNonSystem(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
  return "";
}

test("Worker pump admits FIFO up to its cap, batches completion, and keeps the project busy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-worker-pump-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const starts: string[] = [];
  const first = Promise.withResolvers<void>();
  const aReadyToFinish = Promise.withResolvers<void>();
  const later = Promise.withResolvers<void>();
  const router = Promise.withResolvers<void>();
  const notices: string[] = [];
  const responder: FauxResponseFactory = async (context) => {
    const message = lastNonSystem(context);
    const text = message === undefined ? "" : messageText(message);
    if (text.startsWith("Worker worker-")) {
      notices.push(text);
      await router.promise;
      return fauxAssistantMessage("Acknowledged.");
    }
    if (message?.role === "toolResult") {
      aReadyToFinish.resolve();
      return fauxAssistantMessage("Worker A done.");
    }
    const id = text.match(/^Run ([A-D])$/)?.[1];
    if (id === undefined) return fauxAssistantMessage("Unexpected input.");
    assert.ok(
      context.messages.some(
        (item) =>
          item.role === "user" && /^Today: \d{4}-\d{2}-\d{2} \([^)]+\)$/.test(messageText(item)),
      ),
    );
    starts.push(id);
    await (id === "A" || id === "B" ? first.promise : later.promise);
    if (id === "B") await aReadyToFinish.promise;
    return id === "A"
      ? fauxAssistantMessage(
          [
            fauxToolCall("write", { path: "z.txt", content: "z" }),
            fauxToolCall("write", { path: "a.txt", content: "a" }),
          ],
          { stopReason: "toolUse" },
        )
      : fauxAssistantMessage(`Worker ${id} done.`);
  };
  faux.setResponses(Array.from({ length: 20 }, () => responder));
  const config = createProjectConfigCell({
    title: "Worker batching",
    workspaces: [dir],
    limits: { maxActiveWorkers: 2 },
    modelSlots: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
  });
  const storage = new MemoryStorage();
  const project = await openProject(storage, { projectId: "batch", config, models: () => models });
  const quiescence: boolean[] = [];
  const unsubscribe = project.subscribeState((state) => quiescence.push(state.quiescent === true));
  try {
    const a = await project.workers.dispatch({ prompt: "Run A" });
    const b = await project.workers.dispatch({ prompt: "Run B" });
    const c = await project.workers.dispatch({ prompt: "Run C" });
    const d = await project.workers.dispatch({ prompt: "Run D" });
    await waitFor(() => starts.length >= 2, "first two Workers");
    assert.deepEqual([...starts].sort(), ["A", "B"]);
    const inbox = await project.inbox.create({ kind: "failure", message: "Pending failure." });
    const opening = await routerOpening(project.harness, BACKGROUND_CONTEXT);
    assert.match(opening, new RegExp(`Active Workers:.*${a.id}.*${c.id}`));
    assert.match(opening, new RegExp(`Pending Inbox:.*${inbox.id}`));
    quiescence.length = 0;
    first.resolve();
    await waitFor(
      () => starts.length >= 4 && notices.length >= 1,
      "queued admissions and a batched notice",
    );
    assert.deepEqual([...starts.slice(2)].sort(), ["C", "D"]);
    const entryIds: number[] = [];
    for (const worker of [a, b, c, d]) {
      const conversation = await project.harness.conversation(
        worker.conversationId as ConversationId,
        BACKGROUND_CONTEXT,
      );
      const page = await conversation?.entries(
        { order: "ascending" },
        100,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const input = page?.items.find((entry) =>
        entry.model?.some((message) => message.role === "user"),
      );
      assert.ok(input);
      entryIds.push(input.id);
    }
    assert.deepEqual(
      entryIds,
      [...entryIds].sort((left, right) => left - right),
    );
    assert.equal(notices.length, 1);
    assert.ok(notices[0]?.includes(a.id) && notices[0].includes(b.id));
    assert.match(notices[0] ?? "", /Edited \(edit\/write\): a\.txt, z\.txt/);
    later.resolve();
    await waitFor(
      async () => (await project.workers.list()).every((worker) => worker.status === "finished"),
      "last two Workers finish",
    );
    assert.equal((await project.state()).quiescent, false);
    assert.ok(!quiescence.includes(true));
    router.resolve();
    await waitFor(async () => (await project.state()).quiescent === true, "confirmed idle");
    const entries = await project.router.entries({ order: "ascending" }, 100);
    const batches = entries.items.filter((item) => item.kind === NOTICE_ENTRY_KIND);
    assert.equal(batches.length, 2);
    assert.ok(batches.every((item) => parseNoticeData(item.data)?.type === "worker_reports"));
    assert.deepEqual(
      (await project.harness.snapshot(WorkerReportsDoc, BACKGROUND_CONTEXT))?.pending,
      [],
    );
  } finally {
    first.resolve();
    aReadyToFinish.resolve();
    later.resolve();
    router.resolve();
    unsubscribe();
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Router anchors only the first user message of each local calendar day", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-dates-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("Acknowledged.")));
  const config = createProjectConfigCell({
    title: "Date anchors",
    workspaces: [dir],
    modelSlots: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
  });
  const firstDay = new Date(2026, 11, 7, 12);
  const nextDay = new Date(2026, 11, 8, 12);
  t.mock.timers.enable({ apis: ["Date"], now: firstDay });
  const project = await openProject(new MemoryStorage(), {
    projectId: "dates",
    config,
    models: () => models,
  });
  try {
    for (const [message, now] of [
      ["first", firstDay],
      ["second", firstDay],
      ["third", nextDay],
    ] as const) {
      t.mock.timers.setTime(now.getTime());
      await project.router.send(message);
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(async () => (await project.state()).quiescent === true, "Router reply");
    }
    const entries = await project.router.entries({ order: "ascending" }, 100);
    const { timeZone } = localCalendarDate(firstDay);
    const anchors = entries.items.filter((entry) => entry.kind === DATE_ANCHOR_ENTRY_KIND);
    assert.deepEqual(
      anchors.map((entry) => entry.data),
      [
        { date: "2026-12-07", weekday: "Mon", timeZone },
        { date: "2026-12-08", weekday: "Tue", timeZone },
      ],
    );
    const users = entries.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user");
    assert.deepEqual(users.map(messageText), [
      `[Date: 2026-12-07 Mon, ${timeZone}]`,
      "first",
      "second",
      `[Date: 2026-12-08 Tue, ${timeZone}]`,
      "third",
    ]);
    const worker = await project.workers.dispatch({ prompt: "Check date entry" });
    await waitFor(
      async () =>
        (await project.workers.entries(worker.id, { order: "ascending" }, 20)).items.some(
          (entry) => entry.kind === ROUTER_MESSAGE_ENTRY_KIND,
        ),
      "worker router message entry",
    );
    const workerEntries = await project.workers.entries(worker.id, { order: "ascending" }, 20);
    assert.ok(workerEntries.items.some((entry) => entry.kind === DATE_ANCHOR_ENTRY_KIND));
    assert.ok(workerEntries.items.some((entry) => entry.kind === ROUTER_MESSAGE_ENTRY_KIND));
    assert.ok(
      !entries.items
        .filter((entry) => SystemEntry.is(entry))
        .some((entry) => JSON.stringify(entry.model).includes("[Date:")),
    );
    assert.equal(
      localCalendarDate(new Date("2026-12-06T16:05:00Z"), "Asia/Shanghai").date,
      "2026-12-07",
    );
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("opening a project recovers undelivered Worker reports exactly once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-report-recovery-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage("Recovered notice acknowledged.")]);
  const storage = new MemoryStorage();
  storage.close = () => Promise.resolve();
  const config = createProjectConfigCell({
    title: "Recovery",
    workspaces: [dir],
    modelSlots: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
  });
  try {
    const previous = await Harness.open(
      storage,
      { models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    try {
      await previous.commit(async (tx) => {
        const reports = await tx.doc(WorkerReportsDoc);
        reports.pending.push({
          workerId: "worker-2",
          conversationId: 2,
          answerEntryId: 10,
          finishedAt: Date.now(),
          content: "Recovered report.",
        });
      }, BACKGROUND_CONTEXT);
    } finally {
      await previous.close(BACKGROUND_CONTEXT);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const project = await openProject(storage, {
        projectId: "report-recovery",
        config,
        models: () => models,
      });
      try {
        await waitFor(
          async () => (await project.state()).quiescent === true,
          "report recovery and idle",
        );
        const entries = await project.router.entries({ order: "ascending" }, 100);
        const recovered = entries.items.filter((item) => item.kind === NOTICE_ENTRY_KIND);
        assert.equal(recovered.length, 1);
        assert.equal(parseNoticeData(recovered[0]?.data)?.type, "worker_report");
      } finally {
        await project.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pending reports and a microtask activity change prevent quiescence", async () => {
  const latch = new QuiescenceLatch();
  const idle = {
    routerActive: false,
    workersActive: false,
    pumpActive: false,
    reportsPending: false,
  };
  assert.equal(await latch.update({ ...idle, reportsPending: true }), false);
  const candidate = latch.update(idle);
  queueMicrotask(() => latch.invalidate());
  assert.equal(await candidate, false);
  assert.equal(await latch.update(idle), true);
  assert.equal(await latch.update({ ...idle, pumpActive: true }), false);
});

test("messaging and stopping invalidate linked Inbox items and undelivered reports", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-stale-handoff-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const releaseRouter = Promise.withResolvers<void>();
  const routerEntered = Promise.withResolvers<void>();
  const releaseWorker = Promise.withResolvers<void>();
  const workerEntered = Promise.withResolvers<void>();
  const responder: FauxResponseFactory = async (context) => {
    const last = lastNonSystem(context);
    if (last?.role === "user" && messageText(last) === "hold router") {
      routerEntered.resolve();
      await releaseRouter.promise;
    }
    if (last?.role === "user" && messageText(last) === "hold worker") {
      workerEntered.resolve();
      await releaseWorker.promise;
    }
    return fauxAssistantMessage("Acknowledged.");
  };
  faux.setResponses(Array.from({ length: 30 }, () => responder));
  const project = await openProject(new MemoryStorage(), {
    projectId: "stale-handoffs",
    config: createProjectConfigCell({
      title: "Handoffs",
      workspaces: [dir],
      modelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    }),
    models: () => models,
  });
  try {
    const resume = await project.workers.dispatch({ prompt: "initial resume worker" });
    const stop = await project.workers.dispatch({ prompt: "initial stop worker" });
    const keep = await project.workers.dispatch({ prompt: "unrelated worker" });
    await waitFor(
      async () => (await project.state()).quiescent === true,
      "initial reports delivered",
    );
    await project.workers.message(stop.id, "hold worker");
    await workerEntered.promise;
    await project.router.send("hold router");
    await routerEntered.promise;
    const reviews = await Promise.all(
      [resume, stop, keep].map((worker) =>
        project.inbox.create({
          kind: "review",
          workerId: worker.id,
          summary: `Review ${worker.id}`,
        }),
      ),
    );
    const reportData = (workerId: string, conversationId: number, answerEntryId: number) => ({
      type: "worker_report" as const,
      workerId,
      conversationId,
      answerEntryId,
    });
    const resumedData = reportData(resume.id, resume.conversationId, 9001);
    const stoppedData = reportData(stop.id, stop.conversationId, 9002);
    const keptData = reportData(keep.id, keep.conversationId, 9003);
    const batchId = await project.harness.commit(
      (tx) =>
        admitNotice(tx, project.root, {
          data: { type: "worker_reports", reports: [resumedData, keptData] },
          content: `Worker ${resume.id} finished:\n\nstale resume report\n\n---\n\nWorker ${keep.id} finished:\n\nkeep this report`,
        }),
      BACKGROUND_CONTEXT,
    );
    const stopId = await project.harness.commit(
      (tx) => admitNotice(tx, project.root, { data: stoppedData, content: "stale stop report" }),
      BACKGROUND_CONTEXT,
    );
    const initialInbox = await project.harness.snapshot(
      InboxDoc,
      project.root.id,
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(
      initialInbox?.items.map((item) => item.id),
      [batchId, stopId],
    );

    await project.workers.message(resume.id, "resume with new work");
    assert.equal((await project.workers.stop(stop.id)).status, "stopping");

    const inbox = await project.inbox.list();
    assert.deepEqual(
      reviews.map((review) => inbox.find((item) => item.id === review.id)?.status),
      ["dismissed", "dismissed", "pending"],
    );
    const remaining = await project.harness.snapshot(InboxDoc, project.root.id, BACKGROUND_CONTEXT);
    assert.ok(remaining);
    assert.ok(remaining.items.some((item) => item.id === batchId));
    assert.ok(!remaining.items.some((item) => item.id === stopId));
    releaseRouter.resolve();
    releaseWorker.resolve();
    await waitFor(
      async () => (await project.state()).quiescent === true,
      "Router handles surviving report",
    );
    const entries = await project.router.entries({ order: "ascending" }, 100);
    const reportTranscript = entries.items
      .filter((entry) => entry.kind === NOTICE_ENTRY_KIND)
      .flatMap((entry) => entry.model ?? [])
      .map(messageText)
      .join("\n");
    assert.match(reportTranscript, /keep this report/);
    assert.doesNotMatch(reportTranscript, /stale (resume|stop) report/);
  } finally {
    releaseRouter.resolve();
    releaseWorker.resolve();
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("edited path tail never exceeds one KiB, including UTF-8 paths and omitted count", () => {
  const tail = formatEditedPaths(["a", "猫".repeat(400), "z"]);
  assert.equal(tail, "Edited (edit/write): a (+2 more)");
  assert.ok(Buffer.byteLength(tail) <= 1024);
});

async function waitFor(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function systemText(conversation: Conversation): Promise<string> {
  const page = await conversation.entries(
    { order: "ascending" },
    200,
    undefined,
    BACKGROUND_CONTEXT,
  );
  const entry = page.items.find((item) => SystemEntry.is(item));
  const msg = entry?.model?.[0] as SystemMessage | undefined;
  return msg?.sections?.project ?? "";
}

test("Ticket board CRUD, auto-bind on dispatch, Worker workspace injection, ticket_progress, and worker.message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-core-tickets-"));
  const primary = join(dir, "primary");
  const secondary = join(dir, "secondary");
  await mkdir(primary, { recursive: true });
  await mkdir(secondary, { recursive: true });

  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = new MemoryStorage();

  const responder: FauxResponseFactory = (context) => {
    const latest = lastNonSystem(context);
    const text = latest ? messageText(latest) : "";
    if (latest?.role === "user" && text.includes("Verify baseline.csv")) {
      return fauxAssistantMessage(
        [fauxToolCall("ticket_progress", { progress: "Checked primary and secondary folders." })],
        { stopReason: "toolUse" },
      );
    }
    if (latest?.role === "toolResult" && latest.toolName === "ticket_progress") {
      return fauxAssistantMessage("Initial ticket work done.");
    }
    if (latest?.role === "user" && text.includes("Check one more thing")) {
      return fauxAssistantMessage("Follow-up check complete.");
    }
    return fauxAssistantMessage("Router acknowledged.");
  };
  faux.setResponses(Array.from({ length: 10 }, () => responder));

  const config = createProjectConfigCell({
    title: "Thesis",
    workspaces: [primary, secondary],
    modelSlots: {
      router: { provider: faux.provider.id, modelId: MODEL_ID },
      worker: { provider: faux.provider.id, modelId: MODEL_ID },
    },
  });

  const project = await openProject(storage, {
    projectId: "thesis",
    config,
    models: () => models,
  });

  try {
    const manual = await project.tickets.create({
      title: "Draft outline",
      body: "Collect citations from both directories",
    });
    assert.equal(manual.status, "open");
    assert.equal((await project.tickets.list()).length, 1);

    const bound = await project.workers.dispatch({
      ticketId: manual.id,
      prompt: "Check one more thing",
    });
    const boundConversation = await project.harness.conversation(
      bound.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(boundConversation);
    await waitFor(
      async () => (await project.workers.get(bound.id)).status === "finished",
      "existing Ticket work",
    );
    const boundEntries = await boundConversation.entries(
      { order: "ascending" },
      100,
      undefined,
      BACKGROUND_CONTEXT,
    );
    assert.ok(
      boundEntries.items.some((entry) =>
        entry.model?.some(
          (message) =>
            message.role === "user" &&
            messageText(message) ===
              `<ticket id="${manual.id}" title="Draft outline">\nCollect citations from both directories\n</ticket>\n\nCheck one more thing`,
        ),
      ),
    );
    const review = await project.inbox.create({
      kind: "review",
      workerId: bound.id,
      summary: "Review the check",
    });
    assert.equal(review.payload.kind, "review");
    assert.ok(review.payload.answerRef);
    assert.deepEqual(review.payload.answerRef, (await project.workers.get(bound.id)).reportRef);

    const updated = await project.tickets.update(manual.id, { status: "done" });
    assert.equal(updated.status, "done");

    const worker = await project.workers.dispatch({
      description: "Verify chapter 3 data",
      prompt: "Verify baseline.csv against table 3.2",
    });
    assert.ok(worker.ticketId, "dispatch without ticketId should auto-create a Ticket");
    const linkedTicketId = worker.ticketId;

    await waitFor(
      async () => (await project.workers.get(worker.id)).status === "finished",
      "initial worker finish",
    );

    const finishedTicket = await project.tickets.get(linkedTicketId);
    assert.equal(finishedTicket.workerId, worker.id);
    assert.equal(finishedTicket.progress, "Checked primary and secondary folders.");

    const workerConv = await project.harness.conversation(
      worker.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConv);
    const projectSection = await systemText(workerConv);
    assert.ok(projectSection.includes(primary));
    assert.ok(projectSection.includes(secondary));

    const woken = await project.workers.message(worker.id, "Check one more thing");
    assert.equal(woken.status, "running");

    await waitFor(
      async () => (await project.workers.get(worker.id)).report === "Follow-up check complete.",
      "follow-up worker report",
    );

    const rebound = await project.workers.dispatch({
      ticketId: manual.id,
      prompt: "Check one more thing",
    });
    assert.equal(bound.assignmentGeneration, 1);
    assert.equal(rebound.assignmentGeneration, 2);
    await updateWorkerTicketProgress(
      project.harness,
      rebound.id,
      "Current progress",
      BACKGROUND_CONTEXT,
    );
    await assert.rejects(
      updateWorkerTicketProgress(project.harness, bound.id, "Stale progress", BACKGROUND_CONTEXT),
      { code: "stale_assignment" },
    );
    const reassigned = await project.tickets.get(manual.id);
    assert.equal(reassigned.assignmentGeneration, 2);
    assert.equal(reassigned.workerId, rebound.id);
    assert.equal(reassigned.progress, "Current progress");

    const deletedId = await project.tickets.delete(manual.id);
    assert.equal(deletedId, manual.id);
    assert.equal((await project.tickets.list()).length, 1);
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Ticket draft profiles persist, clear, and default Worker dispatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-ticket-profiles-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }, { id: "faux-2" }] });
  faux.setResponses([fauxAssistantMessage("Done"), fauxAssistantMessage("Done")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const project = await openProject(new MemoryStorage(), {
    projectId: "profiles",
    config: createProjectConfigCell({
      workspaces: [dir],
      modelProfiles: {
        profiles: [
          {
            id: "quick",
            description: "Fast",
            model: { provider: faux.provider.id, modelId: MODEL_ID },
          },
          {
            id: "precise",
            description: "Careful",
            model: { provider: faux.provider.id, modelId: "faux-2" },
          },
        ],
      },
    }),
    models: () => models,
  });
  try {
    const draft = await project.tickets.create({ title: "Draft", profile: "quick" });
    assert.equal(draft.profile, "quick");
    assert.equal((await project.tickets.list())[0]?.profile, "quick");
    assert.equal(
      (await project.tickets.update(draft.id, { profile: " precise " })).profile,
      "precise",
    );

    const inherited = await project.workers.dispatch({ ticketId: draft.id, prompt: "Start" });
    assert.equal(inherited.profile, "precise");
    assert.equal(inherited.model?.modelId, "faux-2");
    assert.equal((await project.tickets.get(draft.id)).profile, "precise");

    const other = await project.tickets.create({ title: "Other", profile: "precise" });
    const overridden = await project.workers.dispatch({
      ticketId: other.id,
      prompt: "Start",
      profile: "quick",
    });
    assert.equal(overridden.profile, "quick");
    assert.equal(overridden.model?.modelId, MODEL_ID);

    const clear = await project.tickets.create({ title: "Clear", profile: "quick" });
    assert.equal((await project.tickets.update(clear.id, { profile: null })).profile, undefined);
    await project.tickets.update(clear.id, { profile: "quick" });
    await project.tickets.update(clear.id, { profile: "" });
    assert.equal((await project.tickets.get(clear.id)).profile, undefined);
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true });
  }
});
