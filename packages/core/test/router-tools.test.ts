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
  waitFor,
} from "./project-fixture.ts";

test("Router notes and ticket tools validate parameters and execute end-to-end", async () => {
  let step = 0;
  let createdTicketId = TicketId.from(1);
  let noteId = "";
  let revision = -1;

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
      if (message.toolName === "notes") {
        noteId = /^Added eevee:(n-\d+)/.exec(text)?.[1] ?? noteId;
        const added = /^Added eevee:n-\d+ \(revision (\d+)\)/.exec(text)?.[1];
        if (added !== undefined) revision = Number(added);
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
            fauxToolCall("notes", { action: "list" }),
            fauxToolCall("notes", { action: "add", text: "Plan v1", todo: "todo" }),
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
            fauxToolCall("notes", {
              action: "edit",
              id: noteId,
              text: "Plan v2",
              todo: "done",
              expectedRevision: revision,
            }),
            fauxToolCall("ticket", { action: "edit", ticketId: createdTicketId, profile: "" }),
            fauxToolCall("ticket", { action: "edit", title: "Legacy implicit create" }),
            fauxToolCall("worker", { action: "send", ticketId: createdTicketId }),
            fauxToolCall("worker", {
              action: "start",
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
            fauxToolCall("notes", { action: "search", query: "plan" }),
            fauxToolCall("notes", { action: "search", todo: "none" }),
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

    const { notes } = await project.notes.outline(null);
    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.id, noteId);
    assert.equal(notes[0]?.text, "Plan v2");
    assert.equal(notes[0]?.todo, "done");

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
    hasResult("notes", true, "todo can be 'todo' or 'done' when searching.");
    hasResult("notes", false, `eevee:${noteId} [x] Plan v2`);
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

test("Notes keeps Markdown intact, lists previews and edits only identified notes", async (t) => {
  let next: Parameters<typeof fauxToolCall>[1] = {};
  const results: { error: boolean; text: string }[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user")
        return fauxAssistantMessage([fauxToolCall("notes", next)], { stopReason: "toolUse" });
      if (last?.role === "toolResult")
        results.push({ error: !!last.isError, text: messageText(last) });
      return fauxAssistantMessage("Noted.");
    }, 80),
  });
  t.after(() => f.close());
  const p = f.project;
  const act = async (args: typeof next, error = false) => {
    next = args;
    await p.router.send("Use Notes.");
    await p.root.waitForIdle(BACKGROUND_CONTEXT);
    const actual = results.pop();
    assert.ok(actual);
    assert.equal(actual.error, error, `${JSON.stringify(args)}: ${actual.text}`);
    return actual.text;
  };
  const markdown = "Plan\n  - [ ] Ship\n  - [ ] Verify";
  assert.doesNotMatch(await act({ action: "add", in: "root", text: markdown }), /Plan/);
  const { notes } = await p.notes.outline(null);
  const [plan] = notes;
  assert.ok(plan);
  assert.equal(notes.length, 1);
  assert.equal(plan.in, null);
  assert.equal(plan.text, markdown);
  assert.equal(plan.todo, undefined);
  await act({ action: "add", in: plan.id, text: "First child" });
  await act({ action: "add", in: plan.id, text: "Second child", todo: "todo" });
  const page = await p.notes.outline(null);
  const [, ship, verify] = page.notes;
  assert.ok(ship && verify);
  const direct = await act({ action: "list" });
  assert.match(direct, /Plan - \[ \] Ship - \[ \] Verify \(2 children\)/);
  assert.doesNotMatch(direct, /First child/);
  assert.ok((await act({ action: "list", depth: 1 })).includes(`  - eevee:${ship.id} First child`));
  const second = await act({ action: "list", in: plan.id, cursor: 1 });
  assert.match(second, /\[ \] Second child/);
  assert.doesNotMatch(second, /First child/);
  const invalid: (typeof next)[] = [
    { action: "list", depth: 6 },
    { action: "list", query: "Plan" },
    { action: "search", in: "root" },
    { action: "search", cursor: -1 },
    { action: "edit", text: "Ambiguous" },
    { action: "edit", id: plan.id },
    { action: "edit", id: plan.id, after: "n-01" },
    { action: "add", id: plan.id, text: "Overwrite" },
    { action: "remove" },
    { action: "remove", id: ship.id, text: "Something else" },
    { action: "remove", id: plan.id, expectedRevision: 0 },
  ];
  for (const args of invalid) await act(args, true);
  assert.deepEqual(await p.notes.outline(null), page);
  await act({ action: "edit", id: verify.id, after: "first", todo: "none" });
  const reordered = await p.notes.outline(null);
  assert.equal(reordered.notes[1]?.id, verify.id);
  assert.equal(reordered.notes[1]?.todo, undefined);
  await act({ action: "remove", id: plan.id, expectedRevision: reordered.revision });
  assert.deepEqual(
    (await p.notes.outline(null)).notes.map((n) => n.in),
    [null, null],
  );
  await act({ action: "edit", id: ship.id, in: verify.id });
  const day = "2026-06-30";
  await act({ action: "edit", id: verify.id, in: day });
  assert.deepEqual((await p.notes.outline(null)).notes, []);
  const all = await act({ action: "list" });
  assert.match(all, /Second child \(in 2026-06-30, 1 child\)/);
  assert.doesNotMatch(all, /First child/);
  assert.doesNotMatch(await act({ action: "list", in: "root" }), /Second child/);
  assert.match(await act({ action: "list", in: day }), /Second child \(1 child\)/);
  await act({ action: "remove", id: verify.id, recursive: true });
  assert.deepEqual((await p.notes.outline(day)).notes, []);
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
