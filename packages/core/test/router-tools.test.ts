import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { parseNoticeData, TicketId, validateWithSchema, WorkerId } from "@eevee/protocol";
import { createAskUserTool } from "../src/extensions/ask-user.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCreateTicket,
  routerSendTicket,
  routerUpdateTicket,
  systemEntries,
  waitFor,
} from "./project-fixture.ts";

test("Router ticket, worker and report tools validate parameters and execute end-to-end", async () => {
  let createdTicketId = TicketId.from(1);
  const responder: FauxResponseFactory = (context) => {
    const last = lastNonSystem(context);
    const text = last ? messageText(last) : "";
    if (last?.role === "user" && text.startsWith("[Worker "))
      return fauxAssistantMessage([fauxToolCall("end_turn", {})], { stopReason: "toolUse" });
    if (last?.role === "user" && text.startsWith("Invoke ")) {
      const calls = JSON.parse(text.slice(7)) as {
        name: string;
        args: Parameters<typeof fauxToolCall>[1];
      }[];
      return fauxAssistantMessage(
        calls.map((item) => fauxToolCall(item.name, item.args)),
        { stopReason: "toolUse" },
      );
    }
    if (last?.role === "user" && text.endsWith("worker-job"))
      return fauxAssistantMessage("worker-complete");
    if (last?.role === "user" && text.endsWith("second-pass"))
      return fauxAssistantMessage("worker-complete-second");
    return fauxAssistantMessage("Acknowledged.");
  };
  const fixture = await openTestProject({
    prefix: "eevee-core-router-tools-",
    config: { title: "Tools" },
    responses: fauxResponses(responder, 200),
  });
  const project = fixture.project;
  const readToolResults = async () =>
    (await project.root.entries({ order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT)).items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "toolResult")
      .map((message) => ({
        name: message.toolName,
        isError: message.isError,
        text: messageText(message),
      }));
  const invoke = async (calls: { name: string; args: Record<string, unknown> }[]) => {
    await waitFor(() => isProjectQuiet(project), "quiet before batch");
    const before = (await readToolResults()).length;
    await project.router.send(`Invoke ${JSON.stringify(calls)}`);
    await waitFor(
      async () => (await readToolResults()).length >= before + calls.length,
      "batch results",
    );
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    await waitFor(() => isProjectQuiet(project), "quiet after batch");
    return (await readToolResults()).slice(before, before + calls.length);
  };
  const pick = <T extends { name: string; isError?: boolean; text: string }>(
    results: readonly T[],
    name: string,
    isError: boolean,
    text: string | RegExp,
  ) => {
    const found = results.find(
      (result) =>
        result.name === name &&
        result.isError === isError &&
        (typeof text === "string" ? result.text.includes(text) : text.test(result.text)),
    );
    assert.ok(found, `Missing ${name} (${isError}) ${String(text)} in ${JSON.stringify(results)}`);
    return found;
  };
  try {
    const created = await invoke([
      {
        name: "ticket",
        args: { action: "create", title: "Audit", profile: "Quick", body: "Private ticket body" },
      },
    ]);
    createdTicketId = TicketId.parse(/t-\d+/.exec(created[0]?.text ?? "")?.[0]);

    const invalid = await invoke([
      { name: "ticket", args: { action: "create" } },
      { name: "ticket", args: { action: "edit", ticketId: createdTicketId } },
      { name: "ticket", args: { action: "edit", title: "Implicit create" } },
      { name: "worker", args: { action: "send", ticketId: createdTicketId } },
      {
        name: "worker",
        args: {
          action: "start",
          profile: "Balanced",
          ticketId: createdTicketId,
          title: "Audit",
          prompt: "ambiguous",
          workerId: "w-2",
          message: "ambiguous",
        },
      },
      { name: "ticket", args: { action: "edit", ticketId: createdTicketId, profile: "" } },
      {
        name: "report",
        args: { action: "approve", ticketId: createdTicketId, workerId: "w-1", description: "x" },
      },
      {
        name: "report",
        args: { action: "reject", ticketId: createdTicketId, workerId: "w-1", description: "x" },
      },
      {
        name: "report",
        args: { action: "save", reply: "w-1:1", description: "x", ticketId: createdTicketId },
      },
      { name: "report", args: { action: "save", reply: "w-1:1" } },
    ]);
    assert.equal(invalid.length, 10);
    pick(invalid, "ticket", true, "title is required to create a Ticket.");
    pick(invalid, "ticket", true, "Specify a field to edit.");
    pick(invalid, "ticket", true, /edit requires ticketId/);
    pick(invalid, "worker", true, "send requires only workerId and message.");
    pick(invalid, "worker", true, "start requires ticketId, title, and prompt");
    pick(invalid, "ticket", false, `Updated ${createdTicketId}`);
    assert.equal(invalid.filter((result) => result.name === "report" && result.isError).length, 4);
    assert.equal(
      invalid.filter((result) => result.text.includes("save takes only reply")).length,
      2,
    );

    const lookup = await invoke([
      { name: "ticket", args: { action: "list" } },
      { name: "ticket", args: { action: "read", ticketId: TicketId.from(999) } },
      { name: "ticket", args: { action: "read", ticketId: createdTicketId } },
      {
        name: "worker",
        args: {
          action: "start",
          profile: "Balanced",
          ticketId: createdTicketId,
          title: "Audit",
          prompt: "worker-job",
        },
      },
    ]);
    const list = pick(lookup, "ticket", false, `- ${createdTicketId} | [`);
    assert.ok(list.text.includes("] Audit") && !list.text.includes("Private ticket body"));
    pick(lookup, "ticket", true, `Recent tickets: ${createdTicketId}`);
    pick(lookup, "ticket", false, "Private ticket body");
    const start = pick(lookup, "worker", false, "Started Worker");
    const workerId = WorkerId.parse(/Started Worker (w-\d+)/.exec(start.text)?.[1]);
    assert.ok(workerId, start.text);

    const tickets = await project.tickets.list();
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0]?.profile, undefined);
    assert.equal(tickets[0]?.status, "review");
    assert.equal(tickets[0]?.workers.length, 1);
    assert.equal(tickets[0]?.workers[0]?.status, "review");
    const pendingResult = await project.tickets.result(createdTicketId, workerId);
    assert.equal(pendingResult.text, "worker-complete");
    assert.equal(pendingResult.description, undefined);

    const preSave = await invoke([
      { name: "worker", args: { action: "read", workerId } },
      { name: "report", args: { action: "list", ticketId: createdTicketId } },
      { name: "report", args: { action: "read", ticketId: createdTicketId, workerId } },
      {
        name: "report",
        args: { action: "describe", ticketId: createdTicketId, workerId, description: "Premature" },
      },
      {
        name: "report",
        args: { action: "save", reply: `${workerId}:999999`, description: "Wrong entry" },
      },
    ]);
    const workerRead = pick(preSave, "worker", false, `Reply ${workerId}:`);
    const firstRef = /Reply (w-\d+:\d+):/.exec(workerRead.text)?.[1];
    assert.equal(firstRef, `${workerId}:${pendingResult.entryRef?.entryId}`);
    assert.ok(pick(preSave, "report", false, "No reports.").text === "No reports.");
    pick(preSave, "report", true, "Report unavailable.");
    pick(preSave, "report", true, "No saved report");
    pick(preSave, "report", true, "Reply unavailable or superseded");

    const followUp = await invoke([
      { name: "worker", args: { action: "send", workerId, message: "second-pass" } },
    ]);
    pick(followUp, "worker", false, `Sent to Worker ${workerId}`);
    const secondResult = await project.tickets.result(createdTicketId, workerId);
    assert.equal(secondResult.text, "worker-complete-second");
    assert.ok(
      secondResult.entryRef && secondResult.entryRef.entryId !== pendingResult.entryRef?.entryId,
    );
    assert.equal((await project.tickets.get(createdTicketId)).workers.length, 1);
    const secondRef = `${workerId}:${secondResult.entryRef.entryId}`;
    const staleSave = await invoke([
      { name: "report", args: { action: "save", reply: firstRef, description: "Stale" } },
    ]);
    assert.equal(staleSave[0]?.isError, true);
    assert.match(staleSave[0]?.text ?? "", /Reply unavailable or superseded/);

    const postSave = await invoke([
      {
        name: "report",
        args: { action: "save", reply: secondRef, description: "Verified second pass." },
      },
      { name: "worker", args: { action: "send", workerId, message: "one more pass" } },
      { name: "report", args: { action: "list", ticketId: createdTicketId } },
      { name: "report", args: { action: "read", ticketId: createdTicketId, workerId } },
      {
        name: "report",
        args: {
          action: "describe",
          ticketId: createdTicketId,
          workerId,
          description: "Second pass verified",
        },
      },
    ]);
    assert.ok(postSave.every((result) => !result.isError));
    pick(postSave, "report", false, `Saved eevee:${workerId}/report. Assignment ended.`);
    pick(postSave, "worker", false, `with everything ${workerId} knew`);
    const indexList = pick(
      postSave,
      "report",
      false,
      `eevee:${workerId}/report Verified second pass.`,
    );
    assert.ok(!indexList.text.includes("worker-complete-second"));
    const reportRead = pick(postSave, "report", false, "worker-complete-second");
    assert.ok(reportRead.text.includes("(review)"));

    const reportedTicket = await project.tickets.get(createdTicketId);
    assert.equal(reportedTicket.workers.length, 2);
    assert.equal(reportedTicket.workers[1]?.continues, workerId);
    assert.equal(reportedTicket.workers[0]?.status, "reported");
    assert.equal(reportedTicket.workers[0]?.replySummary, "Second pass verified");
    const reportedResult = await project.tickets.result(createdTicketId, workerId);
    assert.equal(reportedResult.text, "worker-complete-second");
    assert.equal(reportedResult.description, "Second pass verified");
    assert.equal(reportedResult.outcome, "review");
  } finally {
    await fixture.close();
  }
});

test("ask_user requires structured questions and labelled options", () => {
  const schema = createAskUserTool().parameters;
  for (const args of [
    {},
    { kind: "review", summary: "Review this" },
    { question: "Which checks?" },
    { questions: '[{"question":"Port?"}]' },
    { questions: [{ question: "Port?", options: ["3000"] }] },
  ])
    assert.equal(validateWithSchema(schema, args).ok, false);
  assert.equal(
    validateWithSchema(schema, {
      questions: [
        {
          question: "Which checks?",
          options: [{ label: "Lint" }, { label: "Tests" }],
          multiSelect: true,
        },
      ],
    }).ok,
    true,
  );
});

test("end_turn finishes silent coordination without inventing an assistant reply or blocking future prompts", async (t) => {
  let calls = 0;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      calls++;
      const last = lastNonSystem(ctx);
      if (calls === 1)
        return fauxAssistantMessage([fauxToolCall("end_turn", {})], { stopReason: "toolUse" });
      return fauxAssistantMessage(last?.role === "user" ? "Ready." : "Unwanted acknowledgement.");
    }),
  });
  t.after(() => f.close());
  await f.project.router.send("Wait quietly.");
  await f.project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(calls, 1);
  await f.project.router.send("Continue.");
  await f.project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(calls, 2);
  const entries = await f.project.router.entries({ order: "ascending" }, 100);
  assert.match(JSON.stringify(entries.items), /Ready\./);
  assert.doesNotMatch(JSON.stringify(entries.items), /Unwanted acknowledgement/);
});

test("the Router can withdraw a question using only the id it read from ask_user", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user")
        return fauxAssistantMessage(
          [fauxToolCall("ask_user", { questions: [{ question: "Which dataset?" }] })],
          { stopReason: "toolUse" },
        );
      if (last?.role === "toolResult" && last.toolName === "ask_user") {
        const questionId = messageText(last).match(/\bq-\d+\b/)?.[0];
        if (questionId)
          return fauxAssistantMessage([fauxToolCall("withdraw_question", { questionId })], {
            stopReason: "toolUse",
          });
      }
      return fauxAssistantMessage("Done.");
    }),
  });
  t.after(() => f.close());
  await f.project.router.send("Ask, then withdraw it.");
  await f.project.root.waitForIdle(BACKGROUND_CONTEXT);
  const [question] = await f.project.questions.list();
  assert.equal(question?.status, "withdrawn");
});

test("ask_user rejects mixed requests and withdraw_question removes a stale question without a notice", async (t) => {
  const errors: boolean[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user")
        return fauxAssistantMessage(
          [
            fauxToolCall("ask_user", { kind: "review", summary: "Review", message: "Failure" }),
            fauxToolCall("ask_user", {
              questions: [{ question: "Port?", options: [{ label: "3000" }], recommended: "8080" }],
            }),
            fauxToolCall("ask_user", {
              questions: [{ question: "Port?", options: [{ label: "8080" }] }],
            }),
            fauxToolCall("withdraw_question", { questionId: "q-99" }),
            fauxToolCall("withdraw_question", { questionId: "q-1" }),
          ],
          { stopReason: "toolUse" },
        );
      for (const m of ctx.messages) if (m.role === "toolResult") errors.push(!!m.isError);
      return fauxAssistantMessage("Continuing.");
    }),
  });
  t.after(() => f.close());
  await f.project.router.send("Ask then withdraw.");
  await f.project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.deepEqual(errors, [true, true, false, true, false]);
  const questions = await f.project.questions.list();
  assert.equal(questions.length, 1);
  assert.equal(questions[0]?.id, "q-1");
  assert.equal(questions[0]?.status, "withdrawn");
  assert.equal(questions[0]?.answers, undefined);
  assert.deepEqual(questions[0]?.items, [{ question: "Port?", options: [{ label: "8080" }] }]);
  const entries = await f.project.router.entries({ order: "ascending" }, 100);
  assert.equal(
    entries.items.filter((entry) => parseNoticeData(entry.data)?.type === "question_answered")
      .length,
    0,
  );
});

test("ticket tool returns actionable parameter recovery hints", async (t) => {
  const results: Array<{ isError: boolean; text: string }> = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user") {
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", {
              action: "accept",
              ticketId: "t-1",
              body: "Mixed",
              reportWorkers: ["w-1"],
            }),
            fauxToolCall("ticket", { action: "accept", conclusion: "Done." }),
            fauxToolCall("ticket", { action: "read", delivery: "eevee:t-1" }),
            fauxToolCall("ticket", {
              action: "read",
              ticketId: "t-2",
              delivery: "eevee:t-1/delivery/3",
            }),
            fauxToolCall("ticket", { action: "list", ticketId: "t-1" }),
          ],
          { stopReason: "toolUse" },
        );
      }
      for (const m of ctx.messages) {
        if (m.role === "toolResult" && m.toolName === "ticket") {
          results.push({ isError: !!m.isError, text: messageText(m) });
        }
      }
      return fauxAssistantMessage("Checked.");
    }),
  });
  t.after(() => f.close());
  await f.project.router.send("Test invalid ticket calls.");
  await f.project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(results.length, 5);
  assert.ok(results.every((entry) => entry.isError));
  assert.match(
    results[0]?.text ?? "",
    /Supply ticketId with reportWorkers, artifacts, or conclusion only/,
  );
  assert.match(results[1]?.text ?? "", /accept requires ticketId.*conclusion or saved reports/);
  assert.match(results[2]?.text ?? "", /delivery takes a link such as/);
  assert.match(results[3]?.text ?? "", /belongs to another Ticket/);
  assert.match(results[4]?.text ?? "", /list takes no parameters other than action/);
});

test("reopening a Ticket can revise its requirements in the same call", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role !== "user") return fauxAssistantMessage("Reopened.");
      return fauxAssistantMessage(
        [
          fauxToolCall("ticket", {
            action: "reopen",
            ticketId: "t-1",
            title: "Poster, second edition",
            body: "Use the new date.",
            todos: [{ text: "Check the date" }],
          }),
        ],
        { stopReason: "toolUse" },
      );
    }),
  });
  t.after(() => f.close());
  const { tickets, router, root } = f.project;
  const { id } = await routerCreateTicket(f.project, {
    title: "Poster",
    body: "Use the old date.",
  });
  await routerUpdateTicket(f.project, id, {
    status: "done",
    acceptance: { reportWorkers: [], conclusion: "Delivered." },
  });
  await router.send("The date changed.");
  await root.waitForIdle(BACKGROUND_CONTEXT);
  const ticket = await tickets.get(id);
  assert.equal(ticket.status, "draft");
  assert.equal(ticket.title, "Poster, second edition");
  assert.equal(ticket.body, "Use the new date.");
  assert.deepEqual(
    ticket.todos.map((todo) => todo.text),
    ["Check the date"],
  );
  assert.equal(ticket.specVersion, 2);
  const events = (await tickets.events(id)).events.map((event) => event.type);
  assert.deepEqual(events.slice(-2), ["ticket.status", "ticket.edited"]);
});

test("the Router starts Workers only from profiles with a model, and sees changes mid-conversation", async () => {
  const fixture = await openTestProject({
    config: { modelProfiles: { profiles: [] } },
    responses: Array.from({ length: 6 }, () => fauxAssistantMessage("ok")),
  });
  try {
    const { project, config, faux } = fixture;
    const model = { provider: faux.provider.id, modelId: "faux-1" };
    const section = async () => {
      await project.router.send("next");
      await project.root.waitForIdle(BACKGROUND_CONTEXT);
      const shown = (await systemEntries(project.root)).flatMap(({ model }) =>
        (model ?? []).map((message) =>
          message.role === "system" ? message.sections?.["model-profiles"] : undefined,
        ),
      );
      return shown.findLast((text) => text !== undefined) ?? "";
    };
    const { id } = await project.router.work.create({ title: "Work" });
    const start = (profile?: string) =>
      routerSendTicket(
        project,
        id,
        { kind: "start", title: "Work", ...(profile && { profile }) },
        "Go",
      );

    assert.match(await section(), /No Worker profile has a model/);
    await assert.rejects(start("Quick"), { code: "model_unconfigured" });

    config.update((current) => ({
      ...current,
      modelProfiles: { profiles: [{ id: "Quick", description: "Small tasks", model }] },
    }));
    await project.configApplied();
    const updated = await section();
    assert.match(updated, /- Quick: Small tasks/);
    assert.doesNotMatch(updated, /No Worker profile|Balanced/);
    await assert.rejects(start(), /Choose a Worker profile\. Available profiles: Quick\./);
    await assert.rejects(start(`${model.provider}/${model.modelId}`), /Unknown model profile/);
    const { ticket } = await start("quick");
    assert.equal(ticket.workers[0]?.profile, "Quick");
    assert.deepEqual(ticket.workers[0]?.model, model);
  } finally {
    await fixture.close();
  }
});
