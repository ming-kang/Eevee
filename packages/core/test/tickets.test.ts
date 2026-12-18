import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type ConversationId, InboxDoc, SystemEntry } from "@earendil-works/pi-durable";
import {
  applyProjectChange,
  type ProjectChange,
  parseNoticeData,
  type UpdateTicketRequest,
} from "@eevee/protocol";
import { localCalendarDate } from "../src/date-anchor.ts";
import { DATE_ANCHOR_ENTRY_KIND, NOTICE_ENTRY_KIND } from "../src/docs.ts";
import { admitNotice, ticketReportNotice } from "../src/notice.ts";
import { RouterOutboxDoc } from "../src/router-outbox.ts";
import { formatEditedPaths, formatOpenTodos } from "../src/worker-report.ts";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  reviewReport,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  startTicket,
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

test("only stopping a Ticket withdraws earlier questions and undelivered reports", async () => {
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
    if (last?.role === "user" && messageText(last).endsWith("hold worker")) {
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
    const followUp = await startTicket(project, { title: "Follow-up", prompt: "initial work" });
    const stop = await startTicket(project, { title: "Stop", prompt: "initial stop worker" });
    const keep = await startTicket(project, { title: "Keep", prompt: "unrelated worker" });
    await waitFor(() => isProjectQuiet(project), "initial reports delivered");
    await routerSendTicket(project, stop.id, { kind: "start", title: "Held" }, "hold worker");
    await workerEntered.promise;
    await project.router.send("hold router");
    await routerEntered.promise;
    const questions = await Promise.all(
      [followUp, stop, keep].map((ticket) =>
        project.questions.create({
          ticketId: ticket.id,
          items: [{ question: `Review ${ticket.id}?` }],
        }),
      ),
    );
    const report = (ticket: typeof followUp, answerEntryId: number, body: string) => ({
      run: 1,
      ticketId: ticket.id,
      title: ticket.title,
      status: "review" as const,
      conversationId: ticket.conversationId,
      answerEntryId,
      body,
      editedPaths: [],
    });
    const batchId = await project.harness.commit(
      (tx) =>
        admitNotice(
          tx,
          project.root,
          ticketReportNotice([
            report(followUp, 9001, "earlier report"),
            report(keep, 9003, "keep this report"),
          ]),
        ),
      BACKGROUND_CONTEXT,
    );
    const stopId = await project.harness.commit(
      (tx) =>
        admitNotice(
          tx,
          project.root,
          ticketReportNotice([report(stop, 9002, "stale stop report")]),
        ),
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

    await routerSendTicket(
      project,
      followUp.id,
      { kind: "start", title: "Follow-up" },
      "check the earlier result",
    );
    assert.equal(
      (
        await project.tickets.stop(stop.id, {
          status: "stopped",
          allWorkers: true,
        })
      ).status,
      "stopping",
    );

    const questionsAfter = await project.questions.list();
    assert.deepEqual(
      questions.map((question) => questionsAfter.find((item) => item.id === question.id)?.status),
      ["pending", "withdrawn", "pending"],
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
    const oldQuestion = questionsAfter.find((item) => item.ticketId === followUp.id);
    assert.equal(oldQuestion?.items[0]?.question, `Review ${followUp.id}?`);
    assert.equal(oldQuestion?.answers, undefined);
    const historical = await project.tickets.result(followUp.id, 1);
    assert.equal(historical.run, 1);
    assert.equal(historical.text, "Acknowledged.");
    const stopped = await project.tickets.result(stop.id, 2);
    assert.equal(stopped.outcome, "stopped");
    assert.equal(stopped.text, undefined);
    assert.match(reportTranscript, /earlier report/);
    assert.doesNotMatch(reportTranscript, /stale stop report/);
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

test("Ticket lifecycle: draft, send with brief, Worker progress, review, follow-up, done, and delete", async () => {
  const ticketToolResults: string[] = [];
  const responder: FauxResponseFactory = (context) => {
    const latest = lastNonSystem(context);
    const text = latest ? messageText(latest) : "";
    if (latest?.role === "user" && text.includes("Verify baseline.csv")) {
      return fauxAssistantMessage(
        [
          fauxToolCall("ticket", {
            action: "progress",
            text: "Checked primary and secondary folders.",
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
    config: { title: "Thesis" },
    responses: fauxResponses(responder, 10),
  });
  const project = fixture.project;
  try {
    const outline = await routerCreateTicket(project, {
      title: "Draft outline",
      body: "Collect citations from both directories",
    });
    assert.equal(outline.status, "draft");
    assert.deepEqual(outline.workers, []);
    assert.equal((await project.tickets.list()).length, 1);

    const { ticket: sent } = await routerSendTicket(
      project,
      outline.id,
      { kind: "start", title: outline.title },
      "Check one more thing",
    );
    assert.equal(sent.status, "running");
    assert.ok(sent.workers[0]);
    await waitFor(
      async () => (await project.tickets.get(outline.id)).status === "review",
      "first Ticket report",
    );
    await reviewReport(project, outline.id, 1);
    const reviewed = await project.tickets.get(outline.id);
    assert.equal((await project.tickets.result(outline.id, 1)).text, "Follow-up check complete.");
    const updated = await routerUpdateTicket(project, outline.id, {
      status: "done",
      expectedRevision: reviewed.revision,
      acceptance: { runs: [1] },
    });
    assert.equal(updated.status, "done");

    const verify = await routerCreateTicket(project, {
      title: "Verify chapter 3 data",
      todos: [{ text: "Compare baseline.csv" }],
    });
    assert.equal(verify.todos[0]?.id, "t1");
    await routerSendTicket(
      project,
      verify.id,
      { kind: "start", title: verify.title },
      "Verify baseline.csv against table 3.2",
    );
    await waitFor(
      async () => (await project.tickets.get(verify.id)).status === "review",
      "Worker progress and report",
    );
    const finished = await project.tickets.get(verify.id);
    assert.equal(finished.workers[0]?.progress, "Checked primary and secondary folders.");
    assert.equal(finished.todos[0]?.done, false);
    assert.equal((await project.tickets.result(verify.id, 1)).text, "Initial ticket work done.");
    assert.ok(finished.workers[0]);
    assert.equal(ticketToolResults.length, 2);
    const checked = await routerUpdateTicket(project, verify.id, { check: ["t1"] });
    assert.equal(checked.specVersion, 1);
    assert.equal(checked.todos[0]?.done, true);

    const { ticket: followUp } = await routerSendTicket(
      project,
      verify.id,
      { kind: "start", title: "Extra check" },
      "Check one more thing",
    );
    assert.equal(followUp.status, "running");
    assert.notEqual(followUp.workers.at(-1)?.conversationId, finished.workers[0].conversationId);
    await waitFor(
      async () => (await project.tickets.get(verify.id)).status === "review",
      "follow-up Ticket report",
    );
    assert.equal((await project.tickets.result(verify.id, 2)).text, "Follow-up check complete.");

    await assert.rejects(
      routerUpdateTicket(project, verify.id, { expectedRevision: 1, title: "Stale" }),
    );

    const deletedId = await project.tickets.delete(outline.id);
    assert.equal(deletedId, outline.id);
    assert.equal((await project.tickets.list()).length, 1);

    await waitFor(() => isProjectQuiet(project), "project to settle");
  } finally {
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
    const draft = await routerCreateTicket(project, { title: "Draft", profile: "quick" });
    assert.equal(draft.profile, "quick");
    assert.equal((await project.tickets.list())[0]?.profile, "quick");
    assert.equal(
      (await routerUpdateTicket(project, draft.id, { profile: " precise " })).profile,
      "precise",
    );

    const { ticket: started } = await routerSendTicket(
      project,
      draft.id,
      { kind: "start", title: draft.title },
      "Start",
    );
    assert.equal(started.workers[0]?.profile, "precise");
    assert.equal(started.workers[0]?.model?.modelId, "faux-2");

    const quick = await startTicket(project, { title: "Quick", prompt: "Start", profile: "quick" });
    assert.equal(quick.worker.profile, "quick");
    assert.equal(quick.worker.model?.modelId, MODEL_ID);

    const clear = await routerCreateTicket(project, { title: "Clear", profile: "quick" });
    assert.equal(
      (await routerUpdateTicket(project, clear.id, { profile: null })).profile,
      undefined,
    );
    await routerUpdateTicket(project, clear.id, { profile: "quick" });
    await routerUpdateTicket(project, clear.id, { profile: "" });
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
  const seen: ProjectChange[] = [];
  let unsubscribe = () => {};
  try {
    const ticket = await routerCreateTicket(project, {
      title: "Ship the release notes",
      todos: [{ text: "Collect merged PRs" }],
    });
    await project.settled();
    unsubscribe = project.subscribeEvents({ change: (change) => seen.push(change) });
    const before = await project.snapshot(BACKGROUND_CONTEXT);
    const beforeEventCount = (await project.tickets.events(ticket.id)).events.length;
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
    await project.settled();
    const after = await project.snapshot(BACKGROUND_CONTEXT);
    await waitFor(
      () => (seen.at(-1)?.seq ?? before.seq) >= after.seq,
      "project change feed to catch up",
    );
    const changes = seen.filter((change) => change.seq > before.seq && change.seq <= after.seq);
    let expectedSeq = before.seq;
    for (const change of changes) {
      assert.equal(change.previousSeq, expectedSeq);
      expectedSeq = change.seq;
    }
    assert.equal(expectedSeq, after.seq);
    assert.ok(changes.some((change) => change.today.length > 0));
    assert.ok(changes.some((change) => change.timelines.includes(ticket.id)));
    assert.ok(changes.every((change) => change.tickets.length === 0));
    const folded = changes.reduce(applyProjectChange, before);
    assert.deepEqual(folded, after);
    const ticketEvents = (await project.tickets.events(ticket.id)).events.slice(beforeEventCount);
    const types = ticketEvents.map((event) => event.type);
    assert.ok(types.includes("ticket.mentioned"));
    for (const type of ["ticket.created", "ticket.status", "run.started"] as const) {
      assert.ok(!types.includes(type), type);
    }
    const unchanged = await project.tickets.get(ticket.id);
    assert.equal(unchanged.status, "draft");
    assert.deepEqual(unchanged.workers, []);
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
              action: "progress",
              text: text.includes("second") ? "Needing credentials" : "Waiting for API key",
            }),
            fauxToolCall("ticket", { action: "outcome", value: "blocked" }),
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
    const first = await routerCreateTicket(project, {
      title: "Need key",
      todos: [{ text: "Get the key" }],
    });
    await routerSendTicket(project, first.id, { kind: "start", title: first.title }, "go");
    await waitFor(
      async () => (await project.tickets.get(first.id)).status === "blocked",
      "first blocked",
    );
    const second = await routerCreateTicket(project, {
      title: "Need key, second",
      todos: [{ text: "Get credentials" }],
    });
    await routerSendTicket(project, second.id, { kind: "start", title: second.title }, "go");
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

test("the Owner handle only stops, deletes and reads Tickets; Router work owns the rest", async (t) => {
  const fixture = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("Done."), 10),
  });
  t.after(() => fixture.close());
  const project = fixture.project;
  const owner = project.tickets as unknown as Record<string, unknown>;
  for (const name of ["create", "update", "send", "compact", "submitted"]) {
    assert.equal(owner[name], undefined, name);
  }
  assert.equal(typeof project.tickets.stop, "function");
  assert.equal(typeof project.tickets.delete, "function");
  assert.equal(typeof project.tickets.get, "function");
  assert.equal(typeof project.router.work.create, "function");
  assert.equal(typeof project.router.work.update, "function");
  assert.equal(typeof project.router.work.send, "function");

  const finished = await routerCreateTicket(project, { title: "Close without evidence" });
  await routerSendTicket(project, finished.id, { kind: "start", title: finished.title }, "Work.");
  await waitFor(
    async () => (await project.tickets.get(finished.id)).status === "review",
    "Worker report",
  );
  await assert.rejects(
    routerUpdateTicket(project, finished.id, {
      status: "done",
      expectedRevision: (await project.tickets.get(finished.id)).revision,
    } as UpdateTicketRequest),
    { code: "invalid_message" },
  );
  assert.equal((await project.tickets.get(finished.id)).status, "review");

  fixture.config.update((current) => ({
    ...current,
    limits: { ...current.limits, maxActiveWorkers: 0 },
  }));
  await project.configApplied();
  const queued = await routerCreateTicket(project, { title: "Stop from the Owner handle" });
  const receipt = await routerSendTicket(
    project,
    queued.id,
    { kind: "start", title: queued.title },
    "Work.",
  );
  const stopped = await project.tickets.stop(queued.id, {
    status: "stopped",
    conversationId: receipt.conversationId,
    run: receipt.run,
  });
  assert.equal(stopped.status, "stopped");
  assert.equal((await project.tickets.result(queued.id, receipt.run)).outcome, "stopped");
  assert.equal(await project.tickets.delete(queued.id), queued.id);
});
