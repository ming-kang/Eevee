import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  parseNoticeData,
  TicketId,
  validateWithSchema,
  WORKER_PROFILE_DESCRIPTIONS,
  WorkerId,
  type WorkerProfile,
} from "@eevee/protocol";
import { createAskUserTool } from "../src/extensions/ask-user.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerCloseTicket,
  routerCreateTicket,
  routerSendTicket,
  systemEntries,
  waitFor,
} from "./project-fixture.ts";

test("Router ticket and worker tools validate parameters and execute end-to-end", async () => {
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
        details: message.details,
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
    const workerTool = (await project.root.agent(BACKGROUND_CONTEXT)).tools.find(
      (tool) => tool.name === "worker",
    );
    assert.ok(workerTool);
    assert.match(
      workerTool.description,
      /^Start a Worker or continue with someone who knows the work\. Workers assigned to the same Ticket in one turn normally report back together\./,
    );
    const workerSchema = JSON.stringify(workerTool.parameters);
    assert.match(workerSchema, /"enum":\["start","send","close"\]/);
    assert.doesNotMatch(workerSchema, /trace|turns|offset/);
    assert.doesNotMatch(JSON.stringify(workerTool.structuredOutputSchema), /trace/);

    const created = await invoke([
      {
        name: "ticket",
        args: { action: "open", content: "# Audit\n\nPrivate ticket body\n" },
      },
    ]);
    createdTicketId = TicketId.parse(/t-\d+/.exec(created[0]?.text ?? "")?.[0]);

    const invalid = await invoke([
      { name: "ticket", args: { action: "open", content: "# Invalid", profile: "Balanced" } },
      {
        name: "worker",
        args: { action: "start", ticketId: createdTicketId, title: "Missing", prompt: "Work" },
      },
      {
        name: "worker",
        args: { action: "send", workerId: "w-2", message: "More", profile: "Balanced" },
      },
      { name: "worker", args: { action: "close", workerId: "w-2", profile: "Balanced" } },
      { name: "worker", args: { action: "trace", workerId: "w-2" } },
      { name: "worker", args: { action: "close", workerId: "w-2", turns: 1 } },
      { name: "ticket", args: { action: "open", ticketId: createdTicketId, content: "# Both" } },
      { name: "ticket", args: { action: "edit", ticketId: createdTicketId, revision: 1 } },
      {
        name: "ticket",
        args: {
          action: "edit",
          ticketId: createdTicketId,
          revision: 1,
          oldText: "a",
          newText: "x",
        },
      },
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
      { name: "worker", args: { action: "stop", workerId: "w-1" } },
      { name: "ticket", args: { action: "accept", ticketId: createdTicketId } },
      { name: "ticket", args: { action: "read", ticketId: createdTicketId } },
      { name: "worker", args: { action: "read", workerId: "w-1" } },
      { name: "report", args: { action: "save", reply: "w-1:1" } },
      {
        name: "worker",
        args: {
          action: "start",
          ticketId: createdTicketId,
          title: "Audit",
          prompt: "x",
          profile: "Balanced",
          history: "ticket",
        },
      },
    ]);
    assert.equal(invalid.length, 17);
    assert.ok(invalid.every((result) => result.isError));
    pick(invalid, "ticket", true, "open rejects content together with ticketId");
    pick(invalid, "ticket", true, 'expected one of ["open","edit","close","list"]');
    pick(invalid, "worker", true, 'expected one of ["start","send","close"]');
    pick(invalid, "ticket", true, /edit requires ticketId, revision, and a non-empty edits array/);
    pick(invalid, "ticket", true, /edits/);
    pick(invalid, "worker", true, "send requires only workerId and message.");
    pick(invalid, "worker", true, "start requires ticketId, title, prompt, and profile");
    pick(invalid, "worker", true, "close requires workerId with optional stopTasks");
    pick(invalid, "worker", true, "close requires workerId");
    assert.deepEqual((await project.tickets.get(createdTicketId)).workers, []);
    assert.equal(invalid.filter((result) => result.name === "report").length, 1);

    const lookup = await invoke([
      { name: "ticket", args: { action: "list" } },
      { name: "open", args: { ref: "eevee:t-999" } },
      { name: "open", args: { ref: `eevee:${createdTicketId}` } },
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
    const list = pick(lookup, "ticket", false, `t-1 [open]`);
    assert.ok(list.text.includes("Audit") && !list.text.includes("Private ticket body"));
    assert.match(list.text, /revision 1/);
    assert.deepEqual(list.details, {
      kind: "tickets",
      tickets: [{ ticketId: createdTicketId, title: "Audit", closed: false }],
    });
    pick(lookup, "open", true, /t-999/);
    const ticketView = pick(lookup, "open", false, "Private ticket body");
    assert.match(ticketView.text, /Open Workers: \d+/);
    const start = pick(lookup, "worker", false, "Assigned Worker");
    const workerId = WorkerId.parse(/Assigned Worker (w-\d+)/.exec(start.text)?.[1]);
    assert.equal(start.text, `Assigned Worker ${workerId} to ${createdTicketId}.`);

    await waitFor(() => isProjectQuiet(project), "Worker reply settles");
    const tickets = await project.tickets.list();
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0]?.workers[0]?.profile, "Balanced");
    assert.doesNotMatch(list.text, /profile/i);
    assert.equal(tickets[0]?.closedAt, undefined);
    assert.equal(tickets[0]?.workers.length, 1);
    const pending = tickets[0]?.workers[0];
    assert.equal(pending?.activity, "idle");
    assert.equal(pending?.closedAt, undefined);
    assert.ok(pending?.reply?.entryId);
    assert.equal((await project.tickets.result(createdTicketId, workerId)).text, "worker-complete");

    const workerRead = pick(
      await invoke([{ name: "open", args: { ref: `eevee:${workerId}` } }]),
      "open",
      false,
      "Latest reply:",
    );
    assert.match(workerRead.text, new RegExp(`Worker ${workerId} \\[idle\\]`));
    assert.match(workerRead.text, new RegExp(`eevee:${workerId}/m-${pending?.reply?.entryId}`));
    assert.equal(workerRead.text.split("worker-complete").length, 2);
    assert.equal(workerRead.text.split(`eevee:${workerId}/m-${pending.reply.entryId}`).length, 2);

    const followUp = await invoke([
      { name: "worker", args: { action: "send", workerId, message: "second-pass" } },
    ]);
    pick(followUp, "worker", false, `Sent to Worker ${workerId}`);
    await waitFor(() => isProjectQuiet(project), "follow-up settles");
    const { text } = await project.tickets.result(createdTicketId, workerId);
    assert.equal(text, "worker-complete-second");
    const { workers } = await project.tickets.get(createdTicketId);
    assert.equal(workers.length, 1);
    const secondEntry = workers[0]?.reply?.entryId;
    assert.ok(secondEntry && secondEntry !== pending.reply?.entryId);
    assert.equal(workers[0]?.closedAt, undefined);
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
  const entries = await f.project.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
  assert.match(JSON.stringify(entries.items), /Ready\./);
  assert.doesNotMatch(JSON.stringify(entries.items), /Unwanted acknowledgement/);
});

test("the Router can withdraw a question using only the id it read from ask_user", async (t) => {
  const receipts: string[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user")
        return fauxAssistantMessage(
          [fauxToolCall("ask_user", { questions: [{ question: "Which dataset?" }] })],
          { stopReason: "toolUse" },
        );
      if (last?.role === "toolResult") receipts.push(messageText(last));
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
  assert.deepEqual(receipts, [
    `Question ${question.id} · pending.`,
    `Question ${question.id} · withdrawn.`,
  ]);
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
  const entries = await f.project.agents.entries({ kind: "router" }, { order: "ascending" }, 100);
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
              action: "open",
              ticketId: "t-1",
              content: "Mixed",
            }),
            fauxToolCall("ticket", { action: "open" }),
            fauxToolCall("ticket", { action: "edit", ticketId: "t-1", revision: 1 }),
            fauxToolCall("ticket", { action: "close", ticketId: "t-1", reason: "extra" }),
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
  assert.match(results[0]?.text ?? "", /open rejects content together with ticketId/);
  assert.match(results[1]?.text ?? "", /open requires non-empty content/);
  assert.match(results[2]?.text ?? "", /edit requires ticketId/);
  assert.match(results[3]?.text ?? "", /reason: unknown field/);
  assert.match(results[4]?.text ?? "", /list takes only action/);
});

test("reopening a closed Ticket with open and editing it preserves unique Markdown replacement", async (t) => {
  let step = 0;
  let revision = 1;
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "toolResult" && last.toolName === "ticket") {
        const found = /revision (\d+)/.exec(messageText(last))?.[1];
        if (found) revision = Number(found);
        return fauxAssistantMessage("Done.");
      }
      if (last?.role !== "user") return fauxAssistantMessage("Done.");
      step++;
      if (step === 1)
        return fauxAssistantMessage(
          [fauxToolCall("ticket", { action: "open", ticketId: "t-1", revision })],
          { stopReason: "toolUse" },
        );
      if (step === 2)
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", {
              action: "edit",
              ticketId: "t-1",
              revision,
              edits: [{ oldText: "old date", newText: "new date" }],
            }),
          ],
          { stopReason: "toolUse" },
        );
      return fauxAssistantMessage("Done.");
    }),
  });
  t.after(() => f.close());
  const { tickets, router, root } = f.project;
  const { id } = await routerCreateTicket(f.project, {
    content: "# Poster\n\nUse the old date.\n",
  });
  await routerCloseTicket(f.project, id);
  revision = (await tickets.get(id)).revision;
  await router.send("Reopen the poster.");
  await root.waitForIdle(BACKGROUND_CONTEXT);
  await router.send("Revise the date.");
  await root.waitForIdle(BACKGROUND_CONTEXT);

  const ticket = await tickets.get(id);
  assert.equal(ticket.closedAt, undefined);
  assert.match(ticket.content, /Use the new date\./);
  assert.doesNotMatch(ticket.content, /old date/);
  assert.equal(ticket.content.includes("Use the new date."), true);
});

test("the Router starts Workers only from profiles with a model, and sees changes mid-conversation", async () => {
  const fixture = await openTestProject({
    config: { modelSlots: { router: { provider: "faux", modelId: "faux-1" } } },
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
    const { id } = await project.router.work.create({ content: "# Work\n" });
    const start = (profile: WorkerProfile) =>
      routerSendTicket(project, id, { kind: "start", title: "Work", profile }, "Go");

    assert.match(await section(), /No Worker profile has a model/);
    await assert.rejects(start("Quick"), { code: "model_unconfigured" });

    config.update((current) => ({
      ...current,
      modelSlots: { ...current.modelSlots, workers: { Quick: model } },
    }));
    await project.configApplied();
    const updated = await section();
    assert.ok(updated.includes(`- Quick: ${WORKER_PROFILE_DESCRIPTIONS.Quick}`));
    assert.doesNotMatch(updated, /No Worker profile|Balanced|Precise|Ticket/);
    assert.match(updated, /set `profile` on every `worker start`/);
    await assert.rejects(start("Precise"), /Available profiles: Quick\./);
    assert.deepEqual((await project.tickets.get(id)).workers, []);
    const { ticket } = await start("Quick");
    assert.equal(ticket.workers[0]?.profile, "Quick");
    assert.deepEqual(ticket.workers[0]?.model, model);
  } finally {
    await fixture.close();
  }
});
