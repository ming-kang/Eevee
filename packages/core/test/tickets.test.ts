import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type SystemMessage,
} from "@earendil-works/pi-ai";
import { InboxDoc, SystemEntry } from "@earendil-works/pi-durable";
import { type ProjectState, parseNoticeData, TicketId, ticketTodoProgress } from "@eevee/protocol";
import { formatTicketBrief } from "../src/agent-input.ts";
import { localCalendarDate } from "../src/date-anchor.ts";
import { AgentScheduleDoc, NoticeEntry } from "../src/docs.ts";
import { admitNotice, formatEditedPaths, workerReplyNotice } from "../src/notice.ts";
import { withdrawRouterQuestion } from "../src/question-ops.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseTicket,
  routerCloseWorker,
  routerCreateTicket,
  routerEditTicket,
  routerSendTicket,
  startTicket,
  userCloseTicket,
  userDeleteTicket,
  waitFor,
  waitForTicketWorkerCleanup,
  workerOf,
} from "./project-fixture.ts";

const MODEL_ID = "faux-1";

test("Ticket pump admits FIFO up to its cap, batches replies, and keeps the project busy", async () => {
  const starts: string[] = [];
  const first = Promise.withResolvers<void>();
  const aReadyToFinish = Promise.withResolvers<void>();
  const later = Promise.withResolvers<void>();
  const router = Promise.withResolvers<void>();
  const notices: string[] = [];
  const responder: FauxResponseFactory = async (context) => {
    const message = lastNonSystem(context);
    const text = message === undefined ? "" : messageText(message);
    const replyNotices = context.messages
      .filter((m) => m.role === "user")
      .map(messageText)
      .filter((t) => t.startsWith("[Worker "));
    if (replyNotices.length > 0) {
      notices.push(replyNotices.join("\n"));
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
          item.role === "system" &&
          typeof item.sections?.date === "string" &&
          /\d{4}-\d{2}-\d{2}/.test(item.sections.date),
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
      "queued admissions and Worker reply notices",
    );
    assert.deepEqual([...starts.slice(2)].sort(), ["C", "D"]);
    const entryIds: number[] = [];
    for (const worker of [a, b, c, d]) {
      const conversation = await project.harness.conversation(
        workerConversationId(worker.workerId),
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
    assert.ok(notices.length >= 1);
    later.resolve();
    await waitFor(async () => {
      const all = await project.tickets.list();
      return all.every((ticket) =>
        ticket.workers.every((w) => w.activity === "idle" && w.closedAt === undefined),
      );
    }, "all four Workers idle after replies");
    assert.equal(await isProjectQuiet(project), false);
    router.resolve();
    await waitFor(() => isProjectQuiet(project), "confirmed idle");
    const entries = await project.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
    const batches = entries.items.filter((item) => item.kind === NoticeEntry.kind);
    assert.ok(batches.length >= 2);
    assert.ok(batches.every((item) => parseNoticeData(item.data)?.type === "worker_replies"));
    const allNoticeText = batches.map((item) => JSON.stringify(item.model)).join("\n");
    for (const label of ["Worker A done.", "Worker B done.", "Worker C done.", "Worker D done."])
      assert.ok(allNoticeText.includes(label), `missing ${label}`);
    assert.match(allNoticeText, /Edited \(edit\/write\): a\.txt, z\.txt/);
    assert.match(allNoticeText, /Reply link: \[eevee:w-\d+\/m-\d+\]/);
    assert.deepEqual(
      (await project.harness.snapshot(AgentScheduleDoc, BACKGROUND_CONTEXT))?.items,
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

test("date section updates only when local calendar day changes without user framing entries", async (t) => {
  const firstDay = new Date(2026, 11, 7, 12);
  const nextDay = new Date(2026, 11, 8, 12);
  t.mock.timers.enable({ apis: ["Date"], now: firstDay });
  const fixture = await openTestProject({
    prefix: "eevee-core-dates-",
    config: { title: "Date section" },
    responses: fauxResponses(() => fauxAssistantMessage("Acknowledged."), 10),
  });
  const project = fixture.project;
  const dateSections = async (id: typeof project.root.id) => {
    const conv = await project.harness.conversation(id, BACKGROUND_CONTEXT);
    assert.ok(conv);
    return (await conversationEntries(conv))
      .filter((entry) => SystemEntry.is(entry))
      .flatMap((entry) => entry.model ?? [])
      .filter(
        (message): message is SystemMessage =>
          message.role === "system" && message.sections?.date !== undefined,
      )
      .map((message) => message.sections?.date);
  };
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
    const dayOne = localCalendarDate(firstDay);
    const dayTwo = localCalendarDate(nextDay);
    const sections = await dateSections(project.root.id);
    assert.equal(sections.length, 2);
    assert.ok(sections[0]?.includes(dayOne.date));
    assert.ok(sections[1]?.includes(dayTwo.date));
    const entries = await project.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
    assert.ok(!entries.items.some((entry) => entry.kind === "eevee.date-anchor"));
    const users = entries.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user");
    assert.deepEqual(users.map(messageText), ["first", "second", "third"]);

    const ticket = await startTicket(project, { title: "Dates", prompt: "Check date entry" });
    const workerConvId = workerConversationId(ticket.workerId);
    await waitFor(
      async () => (await dateSections(workerConvId)).length === 1,
      "Worker date section",
    );
    const workerEntries = (
      await project.agents.entries(
        { kind: "worker", ticketId: ticket.id, workerId: ticket.workerId },
        { order: "ascending" },
        50,
      )
    ).items;
    assert.ok(!workerEntries.some((entry) => entry.kind === "eevee.date-anchor"));
    assert.equal(
      localCalendarDate(new Date("2026-12-06T16:05:00Z"), "Asia/Shanghai").date,
      "2026-12-07",
    );
  } finally {
    await fixture.close();
  }
});

test("closing a Ticket and Router-closing its Workers withdraw questions without removing queued notices", async () => {
  const releaseRouter = Promise.withResolvers<void>();
  const routerEntered = Promise.withResolvers<void>();
  const releaseWorker = Promise.withResolvers<void>();
  const workerEntered = Promise.withResolvers<void>();
  const responder: FauxResponseFactory = async (context, options) => {
    const last = lastNonSystem(context);
    if (last?.role === "user" && messageText(last) === "hold router") {
      routerEntered.resolve();
      await releaseRouter.promise;
    }
    if (last?.role === "user" && messageText(last).endsWith("hold worker")) {
      workerEntered.resolve();
      await new Promise<void>((resolve) => {
        const signal = options?.signal;
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
        releaseWorker.promise.then(resolve);
      });
      if (options?.signal?.aborted) return fauxAssistantMessage("", { stopReason: "aborted" });
    }
    return fauxAssistantMessage("Acknowledged.");
  };
  const fixture = await openTestProject({
    prefix: "eevee-core-stale-handoff-",
    config: { title: "Handoffs" },
    responses: fauxResponses(responder, 30),
  });
  const project = fixture.project;
  try {
    const followUp = await startTicket(project, { title: "Follow-up", prompt: "initial work" });
    const stop = await startTicket(project, { title: "Stop", prompt: "initial stop worker" });
    const keep = await startTicket(project, { title: "Keep", prompt: "unrelated worker" });
    await waitFor(() => isProjectQuiet(project), "initial replies delivered");
    const held = await routerSendTicket(
      project,
      stop.id,
      { kind: "start", profile: "Balanced", title: "Held" },
      "hold worker",
    );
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
    const report = (
      ticketId: TicketId,
      workerId: typeof followUp.workerId,
      title: string,
      answerEntryId: number,
      body: string,
    ) => ({
      ticketId,
      title,
      status: "replied" as const,
      workerId,
      answerEntryId,
      body,
      editedPaths: [],
    });
    const batchId = await project.harness.commit(
      async (tx) =>
        admitNotice(
          tx,
          project.root,
          await workerReplyNotice(tx, [
            report(followUp.id, followUp.workerId, "Follow-up", 9001, "earlier report"),
            report(keep.id, keep.workerId, "Keep", 9003, "keep this report"),
          ]),
        ),
      BACKGROUND_CONTEXT,
    );
    const stopId = await project.harness.commit(
      async (tx) =>
        admitNotice(
          tx,
          project.root,
          await workerReplyNotice(tx, [
            report(stop.id, held.workerId, "Stop", 9002, "stale stop report"),
          ]),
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
      { kind: "start", profile: "Balanced", title: "Follow-up" },
      "check the earlier result",
    );
    await assert.rejects(userCloseTicket(project, stop.id), { code: "ticket_busy" });
    await routerCloseWorker(project, stop.workerId);
    await routerCloseWorker(project, held.workerId);
    await waitForTicketWorkerCleanup(project, await project.tickets.get(stop.id));
    await routerCloseTicket(project, stop.id);

    const questionsAfter = await project.questions.list();
    assert.deepEqual(
      questions.map((question) => questionsAfter.find((item) => item.id === question.id)?.status),
      ["pending", "withdrawn", "pending"],
    );
    const remaining = await project.harness.snapshot(InboxDoc, project.root.id, BACKGROUND_CONTEXT);
    assert.ok(remaining);
    assert.ok(remaining.items.some((item) => item.id === batchId));
    assert.ok(
      remaining.items.some((item) => item.id === stopId),
      "queued notice not withdrawn on close",
    );
    releaseRouter.resolve();
    releaseWorker.resolve();
    await waitFor(() => isProjectQuiet(project), "Router handles surviving notices");

    const entries = await project.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
    const transcript = entries.items
      .filter((entry) => entry.kind === NoticeEntry.kind)
      .flatMap((entry) => entry.model ?? [])
      .map(messageText)
      .join("\n");
    assert.match(transcript, /keep this report/);
    assert.match(transcript, /earlier report/);

    const heldAfter = await workerOf(project, stop.id, held.workerId);
    assert.ok(heldAfter.closedAt !== undefined);
    assert.equal(heldAfter.activity, "closed");
    assert.equal((await project.tickets.result(stop.id, held.workerId)).text, undefined);
    assert.equal((await workerOf(project, stop.id, stop.workerId)).closedAt !== undefined, true);
    const questionsFinal = await project.questions.list();
    assert.equal(questionsFinal.find((item) => item.ticketId === followUp.id)?.answers, undefined);
  } finally {
    releaseRouter.resolve();
    releaseWorker.resolve();
    await fixture.close();
  }
});

test("edited path tail never exceeds one KiB, including UTF-8 paths and omitted count", () => {
  const tail = formatEditedPaths(["a", "猫".repeat(400), "z"]);
  assert.equal(tail, "Edited (edit/write): a (+2 more)");
});

test("formatTicketBrief escapes XML attributes and embeds Markdown verbatim", () => {
  const brief = formatTicketBrief({
    id: TicketId.from(3),
    content: '# A "quoted" <title> & more\n\nBody - [ ] item\n',
  });
  assert.equal(
    brief,
    '<ticket id="t-3" title="A &quot;quoted&quot; &lt;title&gt; &amp; more">\n# A "quoted" <title> & more\n\nBody - [ ] item\n</ticket>',
  );
});

test("Ticket Markdown lifecycle: open, brief, reply, close, Markdown checkbox edit, follow-up and delete", async () => {
  const readResults: string[] = [];
  const responder: FauxResponseFactory = (context) => {
    const latest = lastNonSystem(context);
    const text = latest ? messageText(latest) : "";
    if (latest?.role === "user" && text.includes("Verify baseline.csv")) {
      return fauxAssistantMessage([fauxToolCall("read", { path: "eevee:t-2" })], {
        stopReason: "toolUse",
      });
    }
    if (latest?.role === "toolResult" && latest.toolName === "read") {
      readResults.push(text);
      return fauxAssistantMessage("Initial ticket work done.");
    }
    if (text.includes("Check one more thing")) {
      return fauxAssistantMessage("Follow-up check complete.");
    }
    return fauxAssistantMessage("Router acknowledged.");
  };
  const fixture = await openTestProject({
    prefix: "eevee-core-tickets-",
    config: { title: "Thesis" },
    responses: fauxResponses(responder, 20),
  });
  const project = fixture.project;
  try {
    const outline = await routerCreateTicket(project, {
      content: "# Draft outline\n\nCollect citations from both directories\n",
    });
    assert.equal(outline.closedAt, undefined);
    assert.deepEqual(outline.workers, []);

    const sent = await routerSendTicket(
      project,
      outline.id,
      { kind: "start", profile: "Balanced", title: "Draft check" },
      "Check one more thing",
    );
    assert.ok(["queued", "running"].includes(sent.ticket.workers[0]?.activity ?? ""));
    await waitFor(
      async () => (await workerOf(project, outline.id, sent.workerId)).activity === "idle",
      "first reply",
    );
    assert.equal(
      (await project.tickets.result(outline.id, sent.workerId)).text,
      "Follow-up check complete.",
    );
    await project.tickets.closeWorker(outline.id, sent.workerId);
    await waitForTicketWorkerCleanup(project, await project.tickets.get(outline.id));
    const closedOutline = await userCloseTicket(project, outline.id);
    assert.ok(closedOutline.closedAt !== undefined);
    await assert.rejects(
      routerEditTicket(project, outline.id, { oldText: "Draft outline", newText: "x" }),
      {
        code: "invalid_request",
      },
    );

    const verify = await routerCreateTicket(project, {
      content: "# Verify chapter 3 data\n\n- [ ] Compare baseline.csv\n",
    });
    assert.equal(verify.id, TicketId.from(2));
    assert.deepEqual(ticketTodoProgress(verify.content), { total: 1, completed: 0 });
    await routerSendTicket(
      project,
      verify.id,
      { kind: "start", profile: "Balanced", title: "Verify data" },
      "Verify baseline.csv against table 3.2",
    );
    await waitFor(
      async () => (await project.tickets.get(verify.id)).workers[0]?.activity === "idle",
      "Worker reply",
    );
    assert.equal((await project.tickets.get(verify.id)).workers[0]?.closedAt, undefined);
    const verifyWorker = (await project.tickets.get(verify.id)).workers[0];
    assert.ok(verifyWorker);
    assert.equal("progress" in verifyWorker, false);
    assert.match(readResults[0] ?? "", /- \[ \] Compare baseline\.csv/);

    const checked = await routerEditTicket(project, verify.id, {
      oldText: "- [ ] Compare baseline.csv",
      newText: "- [x] Compare baseline.csv",
    });
    assert.deepEqual(ticketTodoProgress(checked.content), { total: 1, completed: 1 });

    const followUp = await routerSendTicket(
      project,
      verify.id,
      { kind: "start", profile: "Balanced", title: "Extra check" },
      "Check one more thing",
    );
    assert.notEqual(followUp.workerId, (await project.tickets.get(verify.id)).workers[0]?.id);
    await waitFor(
      async () =>
        (await project.tickets.result(verify.id, followUp.workerId)).text ===
        "Follow-up check complete.",
      "extra Worker reply",
    );
    assert.equal((await project.tickets.get(verify.id)).workers.length, 2);

    const firstVerifyWorker = (await project.tickets.get(verify.id)).workers[0];
    assert.ok(firstVerifyWorker);
    await routerCloseWorker(project, firstVerifyWorker.id);
    await waitForTicketWorkerCleanup(project, await project.tickets.get(outline.id));
    await userDeleteTicket(project, outline.id);
    assert.equal((await project.tickets.list()).length, 1);
    await waitFor(() => isProjectQuiet(project), "project quiet");
  } finally {
    await fixture.close();
  }
});

test("Workers keep their launch models across Ticket edits, profile changes and restart", async (t) => {
  const faux = fauxProvider({
    models: [
      { id: MODEL_ID, reasoning: true },
      { id: "faux-2", reasoning: true },
    ],
  });
  const quick = { provider: faux.provider.id, modelId: MODEL_ID, thinkingLevel: "low" } as const;
  const precise = { provider: faux.provider.id, modelId: "faux-2", thinkingLevel: "high" } as const;
  const next = { ...precise, thinkingLevel: "medium" } as const;
  const calls = new Map<string, { provider: string; modelId: string; thinkingLevel?: string }>();
  const fixture = await openTestProject({
    faux,
    config: { modelSlots: { router: quick, workers: { Quick: quick, Precise: precise } } },
    responses: fauxResponses((context, options, _, model) => {
      const last = lastNonSystem(context);
      if (last?.role === "user") {
        calls.set(messageText(last).split("\n").at(-1) ?? "", {
          provider: model.provider,
          modelId: model.id,
          thinkingLevel: options?.reasoning,
        });
      }
      return fauxAssistantMessage("Done");
    }),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  const { id } = await routerCreateTicket(project, { content: "# Draft\n" });
  const first = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Explore", profile: "Quick" },
    "Explore",
  );
  const second = await routerSendTicket(
    project,
    id,
    { kind: "start", title: "Review", profile: "Precise" },
    "Review",
  );
  await waitFor(() => isProjectQuiet(project), "initial assignments");
  await routerEditTicket(project, id, { oldText: "Draft", newText: "Updated" });
  fixture.config.update((config) => ({
    ...config,
    modelSlots: { router: quick, workers: { Quick: next } },
  }));
  await project.configApplied();
  const reopened = await fixture.restart();
  await routerSendTicket(reopened, id, { kind: "send", workerId: first.workerId }, "Explore again");
  await routerSendTicket(reopened, id, { kind: "send", workerId: second.workerId }, "Review again");
  await routerSendTicket(
    reopened,
    id,
    { kind: "start", title: "Check", profile: "Quick" },
    "Check",
  );
  await waitFor(() => isProjectQuiet(reopened), "follow-ups and new assignment");
  const ticket = await reopened.tickets.get(id);
  assert.equal(ticket.content, "# Updated\n");
  assert.deepEqual(
    ticket.workers.map(({ profile, model }) => ({ profile, model })),
    [
      { profile: "Quick", model: quick },
      { profile: "Precise", model: precise },
      { profile: "Quick", model: next },
    ],
  );
  assert.deepEqual(calls.get("Explore again"), quick);
  assert.deepEqual(calls.get("Review again"), precise);
  assert.deepEqual(calls.get("Check"), next);
});

test("Linked questions update the project feed without editing or closing the Ticket", async () => {
  const fixture = await openTestProject();
  const project = fixture.project;
  const seen: ProjectState[] = [];
  let unsubscribe = () => {};
  try {
    const ticket = await routerCreateTicket(project, {
      content: "# Ship the release notes\n\n- [ ] Collect merged PRs\n",
    });
    await project.settled();
    unsubscribe = project.subscribe((state) => seen.push(state));
    const before = await project.snapshot();
    const question = await project.questions.create({
      ticketId: ticket.id,
      items: [{ question: "Include drafts?" }],
    });
    await withdrawRouterQuestion(project.harness, question.id, BACKGROUND_CONTEXT);
    await project.settled();
    const after = await project.snapshot();
    await waitFor(() => seen.at(-1)?.seq === after.seq, "project state feed to catch up");
    assert.ok(seen.length > 0);
    assert.deepEqual(seen.at(-1), after);
    const [shown] = before.tickets;
    for (const row of after.tickets)
      assert.deepEqual({ ...row, updatedAt: shown?.updatedAt }, shown);
    assert.equal((await project.questions.get(question.id)).status, "withdrawn");
    const unchanged = await project.tickets.get(ticket.id);
    assert.equal(unchanged.closedAt, undefined);
    assert.deepEqual(unchanged.workers, []);
    assert.deepEqual(ticketTodoProgress(unchanged.content), { total: 1, completed: 0 });
    assert.equal((await project.tickets.list()).length, 1);
  } finally {
    unsubscribe();
    await fixture.close();
  }
});

test("reply notices carry reply body and link without open-todo or progress boilerplate", async () => {
  const fixture = await openTestProject({
    prefix: "eevee-ticket-replies-plain-",
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (text.startsWith("[Worker reply:")) return fauxAssistantMessage("ack");
      if (text.includes("second"))
        return fauxAssistantMessage("Needing credentials, so I cannot continue.");
      return fauxAssistantMessage("I need the API key to continue.");
    }, 20),
  });
  const project = fixture.project;
  try {
    const first = await startTicket(project, {
      title: "Need key",
      content: "# Need key\n\n- [ ] Get the key\n",
      prompt: "go first",
    });
    await waitFor(() => isProjectQuiet(project), "first reply");
    const second = await startTicket(project, {
      title: "Need creds",
      content: "# Need creds\n\n- [ ] Get credentials\n",
      prompt: "go second",
    });
    await waitFor(() => isProjectQuiet(project), "second reply");

    const notices = (await conversationEntries(project.root)).filter(
      (entry) => entry.kind === NoticeEntry.kind,
    );
    const data = notices.flatMap((entry) => {
      const parsed = parseNoticeData(entry.data);
      return parsed?.type === "worker_replies" ? parsed.replies : [];
    });
    assert.equal(data.length, 2);
    assert.ok(data.every((item) => item.status === "replied" && !("blocked" in item)));
    const texts = notices
      .map((entry) => entry.model?.map(messageText).join("\n") ?? "")
      .join("\n---\n");
    assert.match(texts, new RegExp(`\\[Worker reply: ${first.workerId} on ${first.id}\\]`));
    assert.match(texts, new RegExp(`\\[Worker reply: ${second.workerId} on ${second.id}\\]`));
    assert.ok(texts.includes("Reply link: [eevee:"));
    assert.ok(!texts.includes("Open to-dos"));
    assert.ok(!texts.includes("Progress:"));
    assert.equal(
      (await workerOf(project, first.id, first.workerId)).reply?.summary,
      "I need the API key to continue.",
    );
  } finally {
    await fixture.close();
  }
});
