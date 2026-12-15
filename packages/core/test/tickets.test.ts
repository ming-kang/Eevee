import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  type ConversationId,
  createRegistry,
  Harness,
  InboxDoc,
  SystemEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  applyEvent,
  type EeveeEvent,
  parseNoticeData,
  stateWithoutRouter,
  ticketReportHeading,
} from "@eevee/protocol";
import { localCalendarDate } from "../src/date-anchor.ts";
import {
  DATE_ANCHOR_ENTRY_KIND,
  NOTICE_ENTRY_KIND,
  type StoredTicket,
  TicketsDoc,
} from "../src/docs.ts";
import { RouterOutboxDoc } from "../src/events.ts";
import { openProject } from "../src/index.ts";
import { admitNotice, ticketReportContent } from "../src/notice.ts";
import { createTicketInTx } from "../src/ticket-ops.ts";
import { finishWorkerRunInTx, formatEditedPaths, formatOpenTodos } from "../src/worker-report.ts";
import {
  conversationEntries,
  createProjectConfigCell,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  systemText,
  waitFor,
} from "./project-fixture.ts";

const MODEL_ID = "faux-1";

test("Ticket pump admits FIFO up to its cap, batches reports, and keeps the project busy", async () => {
  const starts: string[] = [];
  const first = Promise.withResolvers<void>();
  const aReadyToFinish = Promise.withResolvers<void>();
  const later = Promise.withResolvers<void>();
  const router = Promise.withResolvers<void>();
  const notices: string[] = [];
  const responder: FauxResponseFactory = async (context) => {
    const message = lastNonSystem(context);
    const text = message === undefined ? "" : messageText(message);
    if (text.startsWith("Ticket tk-")) {
      notices.push(text);
      await router.promise;
      return fauxAssistantMessage("Acknowledged.");
    }
    if (message?.role === "toolResult") {
      aReadyToFinish.resolve();
      return fauxAssistantMessage("Worker A done.");
    }
    const id = text.match(/\nRun ([A-D])$/)?.[1];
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
  const fixture = await openTestProject({
    prefix: "eevee-core-worker-pump-",
    projectId: "batch",
    config: { title: "Worker batching", limits: { maxActiveWorkers: 2 } },
    responses: fauxResponses(responder, 20),
  });
  const project = fixture.project;
  try {
    const a = await startTicket(project, { title: "A", prompt: "Run A" });
    const b = await startTicket(project, { title: "B", prompt: "Run B" });
    const c = await startTicket(project, { title: "C", prompt: "Run C" });
    const d = await startTicket(project, { title: "D", prompt: "Run D" });
    await waitFor(() => starts.length >= 2, "first two Workers");
    assert.deepEqual([...starts].sort(), ["A", "B"]);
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
      async () => (await project.tickets.list()).every((ticket) => ticket.status === "review"),
      "last two Tickets reach review",
    );
    assert.equal(await isProjectQuiet(project), false);
    router.resolve();
    await waitFor(() => isProjectQuiet(project), "confirmed idle");
    const entries = await project.router.entries({ order: "ascending" }, 100);
    const batches = entries.items.filter((item) => item.kind === NOTICE_ENTRY_KIND);
    assert.equal(batches.length, 2);
    assert.ok(batches.every((item) => parseNoticeData(item.data)?.type === "ticket_reports"));
    assert.deepEqual(
      (await project.harness.snapshot(RouterOutboxDoc, BACKGROUND_CONTEXT))?.pending,
      [],
    );
  } finally {
    first.resolve();
    aReadyToFinish.resolve();
    later.resolve();
    router.resolve();
    await fixture.close();
  }
});

test("Router anchors only the first user message of each local calendar day", async (t) => {
  const firstDay = new Date(2026, 11, 7, 12);
  const nextDay = new Date(2026, 11, 8, 12);
  t.mock.timers.enable({ apis: ["Date"], now: firstDay });
  const fixture = await openTestProject({
    prefix: "eevee-core-dates-",
    projectId: "dates",
    config: { title: "Date anchors" },
    responses: fauxResponses(() => fauxAssistantMessage("Acknowledged."), 5),
  });
  const project = fixture.project;
  try {
    for (const [message, now] of [
      ["first", firstDay],
      ["second", firstDay],
      ["third", nextDay],
    ] as const) {
      t.mock.timers.setTime(now.getTime());
      await project.router.send(message);
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      await waitFor(() => isProjectQuiet(project), "Router reply");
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
    const ticket = await startTicket(project, { title: "Dates", prompt: "Check date entry" });
    await waitFor(
      async () =>
        (
          await project.tickets.entries(
            ticket.id,
            ticket.conversationId,
            { order: "ascending" },
            20,
          )
        ).items.some((entry) => entry.kind === DATE_ANCHOR_ENTRY_KIND),
      "Ticket date anchor entry",
    );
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
    await fixture.close();
  }
});

test("opening a project recovers undelivered Ticket reports exactly once", async () => {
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
        const created = await createTicketInTx(tx, { title: "Recovered" });
        const doc = await tx.doc(TicketsDoc);
        const ticket = doc.tickets.find((item) => item.id === created.id) as StoredTicket;
        const worker = await tx.createConversation({ ownership: { kind: "ownerless" } });
        const text = "Recovered report.";
        const entry = await tx.appendEntry(worker.id, {
          kind: "test.reply",
          model: [fauxAssistantMessage(text)],
        });
        ticket.status = "running";
        ticket.workers.push({
          status: "running",
          title: ticket.title,
          assignment: ticket.title,
          history: "ticket",
          n: 1,
          conversationId: worker.id,
          cwd: dir,
          startedAt: 1,
          updatedAt: 1,
        });
        const active = ticket.workers[0];
        assert.ok(active);
        await finishWorkerRunInTx(
          tx,
          ticket,
          active,
          { editedPaths: ["src/a.ts"], specVersionRead: 1 },
          { outcome: "reply", entryId: entry.id, text, truncated: false },
        );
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
        await waitFor(() => isProjectQuiet(project), "report recovery and idle");
        const entries = await project.router.entries({ order: "ascending" }, 100);
        const recovered = entries.items.filter((item) => item.kind === NOTICE_ENTRY_KIND);
        assert.equal(recovered.length, 1);
        const data = parseNoticeData(recovered[0]?.data);
        assert.equal(data?.type, "ticket_report");
        assert.equal(data?.type === "ticket_report" && data.title, "Recovered");
        assert.equal(data?.type === "ticket_report" && data.run, 1);
        assert.match(JSON.stringify(recovered[0]?.model), /Recovered report\./);
        assert.deepEqual(data?.type === "ticket_report" && data.editedPaths, ["src/a.ts"]);
      } finally {
        await project.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sending and stopping Tickets invalidate linked Inbox items and undelivered reports", async () => {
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
  const fixture = await openTestProject({
    prefix: "eevee-core-stale-handoff-",
    projectId: "stale-handoffs",
    config: { title: "Handoffs" },
    responses: fauxResponses(responder, 30),
  });
  const project = fixture.project;
  try {
    const resume = await startTicket(project, { title: "Resume", prompt: "initial resume worker" });
    const stop = await startTicket(project, { title: "Stop", prompt: "initial stop worker" });
    const keep = await startTicket(project, { title: "Keep", prompt: "unrelated worker" });
    await waitFor(() => isProjectQuiet(project), "initial reports delivered");
    await project.tickets.send(
      stop.id,
      { kind: "continue", conversationId: stop.conversationId },
      "hold worker",
    );
    await workerEntered.promise;
    await project.router.send("hold router");
    await routerEntered.promise;
    const reviews = await Promise.all(
      [resume, stop, keep].map((ticket) =>
        project.inbox.create({
          kind: "review",
          ticketId: ticket.id,
          summary: `Review ${ticket.id}`,
        }),
      ),
    );
    const reportData = (ticketId: string, conversationId: number, answerEntryId: number) => ({
      type: "ticket_report" as const,
      run: 1,
      ticketId,
      status: "review" as const,
      conversationId,
      answerEntryId,
    });
    const heading = (ticket: typeof resume) =>
      ticketReportHeading({
        ticketId: ticket.id,
        conversationId: ticket.conversationId,
        run: 1,
        status: "review",
      });
    const resumedData = reportData(resume.id, resume.conversationId, 9001);
    const stoppedData = reportData(stop.id, stop.conversationId, 9002);
    const keptData = reportData(keep.id, keep.conversationId, 9003);
    const batchId = await project.harness.commit(
      (tx) =>
        admitNotice(tx, project.root, {
          data: { type: "ticket_reports", reports: [resumedData, keptData] },
          content: ticketReportContent([
            `${heading(resume)}\n\nstale resume report`,
            `${heading(keep)}\n\nkeep this report`,
          ]),
        }),
      BACKGROUND_CONTEXT,
    );
    const stopId = await project.harness.commit(
      (tx) =>
        admitNotice(tx, project.root, {
          data: stoppedData,
          content: `${heading(stop)}\n\nstale stop report`,
        }),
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

    await project.tickets.send(
      resume.id,
      { kind: "continue", conversationId: resume.conversationId },
      "resume with new work",
    );
    assert.equal(
      (
        await project.tickets.update(stop.id, {
          status: "stopped",
          allWorkers: true,
        })
      ).status,
      "stopping",
    );

    const inbox = await project.inbox.list();
    assert.deepEqual(
      reviews.map((review) => inbox.find((item) => item.id === review.id)?.status),
      ["pending", "dismissed", "pending"],
    );
    const remaining = await project.harness.snapshot(InboxDoc, project.root.id, BACKGROUND_CONTEXT);
    assert.ok(remaining);
    assert.ok(remaining.items.some((item) => item.id === batchId));
    assert.ok(!remaining.items.some((item) => item.id === stopId));
    releaseRouter.resolve();
    releaseWorker.resolve();
    await waitFor(() => isProjectQuiet(project), "Router handles surviving report");
    const entries = await project.router.entries({ order: "ascending" }, 100);
    const reportTranscript = entries.items
      .filter((entry) => entry.kind === NOTICE_ENTRY_KIND)
      .flatMap((entry) => entry.model ?? [])
      .map(messageText)
      .join("\n");
    assert.match(reportTranscript, /keep this report/);
    const oldReview = inbox.find((item) => item.ticketId === resume.id);
    assert.ok(oldReview?.payload.kind === "review");
    assert.equal(oldReview.payload.reportRun, undefined);
    const historical = await project.tickets.result(resume.id, 1);
    assert.equal(historical.run, 1);
    assert.equal(historical.text, "Acknowledged.");
    const stopped = await project.tickets.result(stop.id, 2);
    assert.equal(stopped.outcome, "stopped");
    assert.equal(stopped.text, undefined);
    assert.doesNotMatch(reportTranscript, /stale (resume|stop) report/);
  } finally {
    releaseRouter.resolve();
    releaseWorker.resolve();
    await fixture.close();
  }
});

test("edited path tail never exceeds one KiB, including UTF-8 paths and omitted count", () => {
  const tail = formatEditedPaths(["a", "猫".repeat(400), "z"]);
  assert.equal(tail, "Edited (edit/write): a (+2 more)");
  assert.ok(Buffer.byteLength(tail) <= 1024);
});

test("Ticket lifecycle: draft, send with brief, Worker progress, review, resume, done, and delete", async () => {
  let primary = "";
  let secondary = "";
  const ticketToolResults: string[] = [];
  const responder: FauxResponseFactory = (context) => {
    const latest = lastNonSystem(context);
    const text = latest ? messageText(latest) : "";
    if (latest?.role === "user" && text.includes("Verify baseline.csv")) {
      return fauxAssistantMessage(
        [
          fauxToolCall("ticket", {
            action: "update",
            progress: "Checked primary and secondary folders.",
          }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (latest?.role === "toolResult" && latest.toolName === "ticket") {
      ticketToolResults.push(JSON.stringify(latest));
      if (ticketToolResults.length === 1) {
        return fauxAssistantMessage([fauxToolCall("ticket", { action: "read" })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage("Initial ticket work done.");
    }
    if (latest?.role === "user" && text.includes("Check one more thing")) {
      return fauxAssistantMessage("Follow-up check complete.");
    }
    return fauxAssistantMessage("Router acknowledged.");
  };
  const fixture = await openTestProject({
    prefix: "eevee-core-tickets-",
    projectId: "thesis",
    setup: async (dir) => {
      primary = join(dir, "primary");
      secondary = join(dir, "secondary");
      await mkdir(primary, { recursive: true });
      await mkdir(secondary, { recursive: true });
    },
    config: (dir) => ({
      title: "Thesis",
      workspaces: [join(dir, "primary"), join(dir, "secondary")],
    }),
    responses: fauxResponses(responder, 10),
  });
  const project = fixture.project;
  const seen: EeveeEvent[] = [];
  const unsubscribe = project.subscribeEvents({ event: (event) => seen.push(event) });
  try {
    const manual = await project.tickets.create({
      title: "Draft outline",
      body: "Collect citations from both directories",
    });
    assert.equal(manual.status, "draft");
    assert.equal(manual.run, undefined);
    assert.equal((await project.tickets.list()).length, 1);

    const { ticket: sent } = await project.tickets.send(
      manual.id,
      { kind: "new", title: manual.title, assignment: manual.title },
      "Check one more thing",
    );
    assert.equal(sent.status, "running");
    assert.ok(sent.run);
    const boundConversation = await project.harness.conversation(
      sent.run.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(boundConversation);
    await waitFor(
      async () => (await project.tickets.get(manual.id)).status === "review",
      "first Ticket report",
    );
    const reviewed = await project.tickets.get(manual.id);
    assert.equal(reviewed.report?.text, "Follow-up check complete.");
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
              '<ticket title="Draft outline">\nCollect citations from both directories\n</ticket>\n\nCheck one more thing',
        ),
      ),
    );

    const updated = await project.tickets.update(manual.id, {
      status: "done",
      expectedRevision: reviewed.revision,
      acceptance: { runs: [1] },
    });
    assert.equal(updated.status, "done");

    const verify = await project.tickets.create({
      title: "Verify chapter 3 data",
      todos: [{ text: "Compare baseline.csv" }],
    });
    assert.equal(verify.todos[0]?.id, "t1");
    await project.tickets.send(
      verify.id,
      { kind: "new", title: verify.title, assignment: verify.title },
      "Verify baseline.csv against table 3.2",
    );
    await waitFor(
      async () => (await project.tickets.get(verify.id)).status === "review",
      "Worker progress and report",
    );
    const finished = await project.tickets.get(verify.id);
    assert.equal(finished.workers[0]?.progress, "Checked primary and secondary folders.");
    assert.equal(finished.todos[0]?.done, false);
    assert.equal(finished.report?.text, "Initial ticket work done.");
    assert.ok(finished.run);
    assert.equal(ticketToolResults.length, 2);
    for (const result of ticketToolResults) assert.ok(!result.includes(verify.id));
    assert.ok(ticketToolResults[0]?.includes("Updated. Open to-dos: t1."));
    assert.ok(ticketToolResults[1]?.includes("Progress: Checked primary and secondary folders."));
    assert.ok(ticketToolResults[1]?.includes("- [ ] t1 Compare baseline.csv"));
    const checked = await project.tickets.update(verify.id, { check: ["t1"] });
    assert.equal(checked.specVersion, 1);
    assert.equal(checked.todos[0]?.done, true);

    const workerConv = await project.harness.conversation(
      finished.run.conversationId as ConversationId,
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConv);
    const projectSection = await systemText(workerConv);
    assert.ok(projectSection.includes(primary));
    assert.ok(projectSection.includes(secondary));

    const { ticket: woken } = await project.tickets.send(
      verify.id,
      { kind: "continue", conversationId: finished.run.conversationId },
      "Check one more thing",
    );
    assert.equal(woken.status, "running");
    assert.equal(woken.run?.conversationId, finished.run.conversationId);
    await waitFor(
      async () =>
        (await project.tickets.get(verify.id)).report?.text === "Follow-up check complete.",
      "resumed Ticket report",
    );

    await assert.rejects(
      project.tickets.update(verify.id, { expectedRevision: 1, title: "Stale" }),
    );

    const deletedId = await project.tickets.delete(manual.id);
    assert.equal(deletedId, manual.id);
    assert.equal((await project.tickets.list()).length, 1);

    await waitFor(() => isProjectQuiet(project), "project to settle");
    assert.ok(seen.length > 0);
    assert.ok(seen.some((event) => event.type === "task.started" || event.type === "progress.set"));
  } finally {
    unsubscribe();
    await fixture.close();
  }
});

test("Ticket profiles persist, clear, and choose the Worker model when the run starts", async () => {
  const faux = fauxProvider({ models: [{ id: MODEL_ID }, { id: "faux-2" }] });
  const fixture = await openTestProject({
    faux,
    prefix: "eevee-ticket-profiles-",
    projectId: "profiles",
    config: {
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
    },
    responses: [fauxAssistantMessage("Done"), fauxAssistantMessage("Done")],
  });
  const project = fixture.project;
  try {
    const draft = await project.tickets.create({ title: "Draft", profile: "quick" });
    assert.equal(draft.profile, "quick");
    assert.equal((await project.tickets.list())[0]?.profile, "quick");
    assert.equal(
      (await project.tickets.update(draft.id, { profile: " precise " })).profile,
      "precise",
    );

    const { ticket: started } = await project.tickets.send(
      draft.id,
      { kind: "new", title: draft.title, assignment: draft.title },
      "Start",
    );
    assert.equal(started.run?.profile, "precise");
    assert.equal(started.run?.model?.modelId, "faux-2");
    assert.equal((await project.tickets.get(draft.id)).profile, "precise");

    const quick = await startTicket(project, { title: "Quick", prompt: "Start", profile: "quick" });
    assert.equal(quick.run.profile, "quick");
    assert.equal(quick.run.model?.modelId, MODEL_ID);

    const clear = await project.tickets.create({ title: "Clear", profile: "quick" });
    assert.equal((await project.tickets.update(clear.id, { profile: null })).profile, undefined);
    await project.tickets.update(clear.id, { profile: "quick" });
    await project.tickets.update(clear.id, { profile: "" });
    assert.equal((await project.tickets.get(clear.id)).profile, undefined);
  } finally {
    await fixture.close();
  }
});

test("Today lines mention existing Tickets without creating or starting them", async () => {
  const fixture = await openTestProject({
    prefix: "eevee-today-mention-",
    projectId: "today-mention",
    config: { title: "Mention" },
  });
  const project = fixture.project;
  const seen: EeveeEvent[] = [];
  const unsubscribe = project.subscribeEvents({ event: (event) => seen.push(event) });
  try {
    const ticket = await project.tickets.create({
      title: "Ship the release notes",
      todos: [{ text: "Collect merged PRs" }],
    });
    const before = await project.snapshot(BACKGROUND_CONTEXT);
    const added = await project.today.edit(undefined, { text: `Release @${ticket.id}` });
    const lineId = added.nodes[0]?.id;
    assert.ok(lineId);
    const withChild = await project.today.edit(undefined, {
      parentId: lineId,
      text: "Collect merged PRs",
      todo: "done",
    });
    assert.deepEqual(
      withChild.nodes.map((node) => [node.text, node.todo, node.parentId]),
      [
        [`Release @${ticket.id}`, undefined, undefined],
        ["Collect merged PRs", "done", lineId],
      ],
    );
    const after = await project.snapshot(BACKGROUND_CONTEXT);
    await waitFor(async () => (seen.at(-1)?.seq ?? 0) >= after.seq, "event feed to catch up");
    const types = seen.filter((event) => event.seq > before.seq).map((event) => event.type);
    assert.ok(types.includes("today.changed"));
    assert.ok(types.includes("ticket.mentioned"));
    for (const type of ["ticket.created", "ticket.status", "run.started"] as const) {
      assert.ok(!types.includes(type), type);
    }
    const folded = seen.filter((event) => event.seq > before.seq).reduce(applyEvent, before);
    assert.deepEqual(stateWithoutRouter(folded), stateWithoutRouter(after));
    const unchanged = await project.tickets.get(ticket.id);
    assert.equal(unchanged.status, "draft");
    assert.equal(unchanged.run, undefined);
    assert.deepEqual(
      unchanged.todos.map((todo) => todo.done),
      [false],
    );
    assert.equal((await project.tickets.list()).length, 1);
  } finally {
    unsubscribe();
    await fixture.close();
  }
});

test("blocked reports name open to-dos and the progress blocker exactly once", async () => {
  let workerReplies = 0;
  const fixture = await openTestProject({
    prefix: "eevee-ticket-blocked-",
    projectId: "ticket-blocked",
    responses: fauxResponses((context) => {
      const last = lastNonSystem(context);
      const text = last ? messageText(last) : "";
      if (text.includes("<ticket ")) {
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", {
              action: "update",
              progress: text.includes("second") ? "Needing credentials" : "Waiting for API key",
              outcome: "blocked",
            }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "ticket") {
        workerReplies += 1;
        return fauxAssistantMessage(
          workerReplies === 1
            ? "I need the API key to continue."
            : "Needing credentials, so I cannot continue.",
        );
      }
      return fauxAssistantMessage("ack");
    }, 16),
  });
  const project = fixture.project;
  try {
    const first = await project.tickets.create({
      title: "Need key",
      todos: [{ text: "Get the key" }],
    });
    await project.tickets.send(
      first.id,
      { kind: "new", title: first.title, assignment: first.title },
      "go",
    );
    await waitFor(
      async () => (await project.tickets.get(first.id)).status === "blocked",
      "first blocked",
    );
    const second = await project.tickets.create({
      title: "Need key, second",
      todos: [{ text: "Get credentials" }],
    });
    await project.tickets.send(
      second.id,
      { kind: "new", title: second.title, assignment: second.title },
      "go",
    );
    await waitFor(
      async () => (await project.tickets.get(second.id)).status === "blocked",
      "second blocked",
    );
    await waitFor(() => isProjectQuiet(project), "project quiet");
    const notices = (await conversationEntries(project.root))
      .flatMap((entry) => (entry.kind === NOTICE_ENTRY_KIND ? (entry.model ?? []) : []))
      .map(messageText);
    const firstNotice = notices.find((text) => text.includes(`Ticket ${first.id}`));
    assert.ok(firstNotice);
    const blocked = await project.tickets.result(first.id, 1);
    assert.equal(blocked.outcome, "blocked");
    assert.equal(blocked.text, "I need the API key to continue.");
    assert.ok(firstNotice.includes("Open to-dos (1/1)"));
    assert.equal(firstNotice.split("Waiting for API key").length - 1, 1);
    assert.ok(firstNotice.includes("Progress: Waiting for API key"));
    const secondNotice = notices.find((text) => text.includes(`Ticket ${second.id}`));
    assert.ok(secondNotice);
    assert.equal(secondNotice.split("Needing credentials").length - 1, 1);
    assert.ok(!secondNotice.includes("Progress:"));
  } finally {
    await fixture.close();
  }
});

test("formatOpenTodos counts open work and caps the named to-dos", () => {
  const todo = (n: number) => ({ id: `t${n}`, text: `task ${n}`, done: false });
  assert.equal(formatOpenTodos([]), "");
  assert.equal(formatOpenTodos([{ id: "t1", text: "done thing", done: true }]), "");
  assert.equal(
    formatOpenTodos([todo(1), { id: "t9", text: "done", done: true }, todo(3)]),
    "Open to-dos (2/3): t1 task 1; t3 task 3",
  );
  assert.equal(
    formatOpenTodos([todo(1), todo(2), todo(3), todo(4), todo(5)]),
    "Open to-dos (5/5): t1 task 1; t2 task 2; t3 task 3; +2 more",
  );
});

test("today edit applies the supplied to-do state to top-level added lines only", async () => {
  const fixture = await openTestProject({
    prefix: "eevee-today-todo-",
    projectId: "today-todo",
    config: { title: "To-do edit" },
  });
  const project = fixture.project;
  try {
    const page = await project.today.edit(undefined, {
      text: "  one\r\n    nested\r\n  - [x] kept\r\n  - plain bullet\r\n  - [ ] explicit",
      todo: "todo",
    });
    assert.deepEqual(
      page.nodes.map((node) => [node.text, node.todo]),
      [
        ["one", "todo"],
        ["nested", undefined],
        ["kept", "done"],
        ["plain bullet", "todo"],
        ["explicit", "todo"],
      ],
    );
    assert.equal(page.nodes[1]?.parentId, page.nodes[0]?.id);
    const text = "Keep the line break\n- inside this note";
    const withBreak = await project.today.edit(undefined, { text, singleNode: true });
    assert.equal(withBreak.nodes.length, page.nodes.length + 1);
    assert.equal(withBreak.nodes.at(-1)?.text, text);
  } finally {
    await fixture.close();
  }
});
