import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { parseNoticeData, TicketId, validateWithSchema } from "@eevee/protocol";
import { createAskUserTool } from "../src/extensions/ask-user.ts";
import {
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  systemEntries,
  waitFor,
} from "./project-fixture.ts";

test("Router ticket, worker and report tools validate parameters and execute end-to-end", async () => {
  let step = 0;
  let createdTicketId = TicketId.from(1);

  const responder: FauxResponseFactory = (context) => {
    const last = lastNonSystem(context);
    if (last?.role === "user" && messageText(last).includes("worker-job")) {
      return fauxAssistantMessage("worker-complete");
    }
    for (const message of context.messages) {
      if (message.role !== "toolResult" || message.isError) continue;
      const text = messageText(message);
      if (message.toolName === "ticket") {
        const created = /^Created draft (t-\d+) \|/.exec(text)?.[1];
        if (created !== undefined) createdTicketId = TicketId.parse(created);
      }
    }
    if (last?.role === "user" && messageText(last).includes("worker-complete")) {
      const worker = /Started Worker (w-\d+)/.exec(
        context.messages
          .filter((message) => message.role === "toolResult" && message.toolName === "worker")
          .map(messageText)
          .join("\n"),
      )?.[1];
      return fauxAssistantMessage(
        [
          fauxToolCall("worker", {
            action: "send",
            workerId: worker ?? "",
            message: "too late",
          }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (
      last?.role === "toolResult" &&
      last.toolName === "worker" &&
      messageText(last).includes("message was not sent")
    ) {
      const worker = /Worker (w-\d+) already submitted/.exec(messageText(last))?.[1];
      return fauxAssistantMessage(
        [
          fauxToolCall("report", {
            action: "reject",
            ticketId: createdTicketId,
            workerId: worker ?? "",
            description: "Still needs Safari verification",
          }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (
      last?.role === "toolResult" &&
      last.toolName === "report" &&
      messageText(last).includes("as rejected")
    ) {
      return fauxAssistantMessage("router-saw-report");
    }

    switch (step++) {
      case 0:
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", { action: "create" }),
            fauxToolCall("ticket", {
              action: "create",
              title: "Audit",
              profile: "Quick",
              body: "Private ticket body",
            }),
          ],
          { stopReason: "toolUse" },
        );
      case 1:
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", { action: "edit", ticketId: createdTicketId, profile: "" }),
            fauxToolCall("ticket", { action: "edit", title: "Implicit create" }),
            fauxToolCall("worker", { action: "send", ticketId: createdTicketId }),
            fauxToolCall("worker", {
              action: "start",
              profile: "Balanced",
              ticketId: createdTicketId,
              title: "Audit",
              prompt: "ambiguous",
              workerId: "w-2",
              message: "ambiguous",
            }),
          ],
          { stopReason: "toolUse" },
        );
      case 2:
        return fauxAssistantMessage(
          [
            fauxToolCall("worker", {
              action: "start",
              profile: "Balanced",
              ticketId: createdTicketId,
              title: "Audit",
              prompt: "worker-job",
            }),
          ],
          { stopReason: "toolUse" },
        );
      case 3:
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", { action: "list" }),
            fauxToolCall("ticket", { action: "read", ticketId: TicketId.from(999) }),
            fauxToolCall("ticket", { action: "read", ticketId: createdTicketId }),
          ],
          { stopReason: "toolUse" },
        );
      default:
        return fauxAssistantMessage("all-done");
    }
  };
  const fixture = await openTestProject({
    prefix: "eevee-core-router-tools-",
    config: { title: "Tools" },
    responses: fauxResponses(responder, 20),
  });
  const project = fixture.project;
  try {
    await project.router.send("exercise router tools");
    await waitFor(
      async () => (await project.tickets.list()).some((ticket) => ticket.status === "review"),
      "Ticket report",
    );
    await project.root.waitForIdle(BACKGROUND_CONTEXT);

    const page = await project.root.entries(
      { order: "ascending" },
      200,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const toolResults = page.items.flatMap((entry) =>
      (entry.model ?? [])
        .filter((message) => message.role === "toolResult")
        .map((message) => ({
          name: message.toolName,
          isError: message.isError,
          text: messageText(message),
        })),
    );

    const tickets = await project.tickets.list();
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0]?.id, createdTicketId);
    assert.equal(tickets[0]?.title, "Audit");
    assert.equal(tickets[0]?.profile, undefined);
    assert.equal(tickets[0]?.status, "review");
    const worker = tickets[0]?.workers[0];
    assert.ok(worker);
    assert.equal(
      (await project.tickets.result(createdTicketId, worker.id)).text,
      "worker-complete",
    );

    const hasResult = (name: string, isError: boolean, text: string) =>
      assert.ok(
        toolResults.some(
          (entry) =>
            entry.name === name &&
            (isError ? entry.isError : !entry.isError) &&
            entry.text.includes(text),
        ),
        text,
      );
    hasResult("ticket", true, "title is required to create a Ticket.");
    hasResult("ticket", true, "edit requires ticketId");
    hasResult("worker", true, "send requires only workerId and message.");
    assert.ok(
      toolResults.some(
        (entry) =>
          entry.name === "ticket" &&
          !entry.isError &&
          entry.text.startsWith(`- ${createdTicketId} | [`) &&
          entry.text.includes("] Audit") &&
          !entry.text.includes("Private ticket body"),
      ),
    );
    hasResult("ticket", true, `Recent tickets: ${createdTicketId}`);
    hasResult("ticket", false, "Private ticket body");

    assert.equal(tickets[0]?.workers.length, 1);
    hasResult("worker", false, `Started Worker ${worker.id}`);
    hasResult("worker", false, `already submitted eevee:${worker.id}/report`);
    hasResult("worker", false, "message was not sent");
    hasResult("report", false, "as rejected");
    const reviewed = await project.tickets.result(createdTicketId, worker.id);
    assert.equal(reviewed.accepted, false);
    assert.equal(reviewed.description, "Still needs Safari verification");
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
              revision: 2,
              reportWorkers: ["w-1"],
            }),
            fauxToolCall("ticket", { action: "accept", ticketId: "t-1" }),
            fauxToolCall("ticket", { action: "reopen", ticketId: "t-1" }),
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
  assert.equal(results.length, 4);
  assert.ok(results.every((entry) => entry.isError));
  assert.match(results[0]?.text ?? "", /revision selects an earlier delivery.*expectedRevision/);
  assert.match(results[1]?.text ?? "", /expectedRevision.*reportWorkers/);
  assert.match(results[2]?.text ?? "", /reopen requires ticketId and expectedRevision/);
  assert.match(results[3]?.text ?? "", /list takes no parameters other than action/);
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
