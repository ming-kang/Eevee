import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type InboxItem, validateWithSchema } from "@eevee/protocol";
import { createAskUserTool } from "../src/extensions/ask-user.ts";
import {
  formatInboxAnsweredNotice,
  formatInboxCreated,
  formatInboxDismissedNotice,
} from "../src/inbox-ops.ts";
import {
  fauxResponses,
  lastNonSystem,
  messageText,
  openTestProject,
  waitFor,
} from "./project-fixture.ts";

test("Router today and ticket tools validate parameters and execute end-to-end", async () => {
  let step = 0;
  let createdTicketId = "";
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
        createdTicketId = /^Created draft (tk-\w+) \|/.exec(text)?.[1] ?? createdTicketId;
      }
      if (message.toolName === "today") {
        noteId = /^Added (n-\w+)/.exec(text)?.[1] ?? noteId;
        const added = /^Added n-\w+ on \S+ \(revision (\d+)\)/.exec(text)?.[1];
        if (added !== undefined) revision = Number(added);
      }
    }
    if (last?.role === "user" && messageText(last).includes("worker-complete")) {
      const worker = /^Started Worker (\d+)/m.exec(
        context.messages
          .filter((message) => message.role === "toolResult" && message.toolName === "worker")
          .map(messageText)
          .join("\n"),
      )?.[1];
      return fauxAssistantMessage(
        [
          fauxToolCall("worker", {
            action: "send",
            id: Number(worker),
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
      return fauxAssistantMessage(
        [
          fauxToolCall("report", {
            action: "reject",
            ticketId: createdTicketId,
            reportId: "R-00001",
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
            fauxToolCall("today", { action: "read" }),
            fauxToolCall("today", { action: "add", text: "- [ ] Plan v1" }),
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
            fauxToolCall("today", {
              action: "edit",
              nodeId: noteId,
              text: "Overwrite",
              expectedRevision: 0,
            }),
            fauxToolCall("today", {
              action: "edit",
              nodeId: noteId,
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
              id: 2,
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
            fauxToolCall("today", { action: "search", query: "plan" }),
            fauxToolCall("today", { action: "search", todo: "none" }),
            fauxToolCall("ticket", { action: "list" }),
            fauxToolCall("ticket", { action: "read", ticketId: "bad-id" }),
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

    const today = await project.today.get();
    assert.equal(today.nodes.length, 1);
    assert.equal(today.nodes[0]?.id, noteId);
    assert.equal(today.nodes[0]?.text, "Plan v2");
    assert.equal(today.nodes[0]?.todo, "done");

    const tickets = await project.tickets.list();
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0]?.id, createdTicketId);
    assert.equal(tickets[0]?.title, "Audit");
    assert.equal(tickets[0]?.profile, undefined);
    assert.equal(tickets[0]?.status, "review");
    assert.equal((await project.tickets.result(createdTicketId, 1)).text, "worker-complete");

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
    hasResult("today", false, "Today ");
    hasResult("ticket", true, "title is required to create a Ticket.");
    hasResult("ticket", true, "Invalid or mixed Ticket parameters");
    hasResult("worker", true, "Do not mix parameters.");
    hasResult("today", true, "todo can be 'todo' or 'done' when searching.");
    hasResult("today", true, "changed since revision 0");
    hasResult("today", false, `[x] Plan v2 {${noteId}}`);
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

    const worker = tickets[0]?.workers[0];
    assert.ok(worker);
    assert.equal(tickets[0]?.workers.length, 1);
    hasResult("worker", false, `Started Worker ${worker.conversationId}`);
    hasResult("worker", false, "already submitted R-00001");
    hasResult("worker", false, "message was not sent");
    hasResult("report", false, "as rejected");
    const reviewed = await project.tickets.result(createdTicketId, worker.n);
    assert.equal(reviewed.accepted, false);
    assert.equal(reviewed.description, "Still needs Safari verification");
    const stopped = await project.tickets.update(createdTicketId, {
      status: "stopped",
      allWorkers: true,
    });
    assert.equal(stopped.status, "stopped");
  } finally {
    await fixture.close();
  }
});

test("Today adds outlines and only edits or removes identified nodes", async (t) => {
  const results: boolean[] = [];
  let next: Parameters<typeof fauxToolCall>[1] = {};
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user")
        return fauxAssistantMessage([fauxToolCall("today", next)], { stopReason: "toolUse" });
      if (last?.role === "toolResult") results.push(!!last.isError);
      return fauxAssistantMessage("Noted.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const act = async (args: typeof next, error = false) => {
    next = args;
    await p.router.send("Update my outline.");
    await p.root.waitForIdle(BACKGROUND_CONTEXT);
    assert.equal(results.pop(), error, JSON.stringify(args));
    return p.today.get();
  };
  const page = await act({ action: "add", text: "Plan\n  - [ ] Ship\n  - [ ] Verify" });
  const [plan, ship, verify] = page.nodes;
  assert.ok(plan && ship && verify);
  assert.equal(ship.parentId, plan.id);
  assert.equal(verify.todo, "todo");
  const invalid: (typeof next)[] = [
    { action: "edit", text: "Ambiguous" },
    { action: "edit", nodeId: plan.id },
    { action: "add", nodeId: plan.id, text: "Overwrite" },
    { action: "remove" },
    { action: "remove", nodeId: ship.id, text: "Something else" },
    { action: "read", recursive: true },
    { action: "remove", nodeId: plan.id, expectedRevision: 0 },
  ];
  for (const args of invalid) assert.deepEqual(await act(args, true), page);
  const reordered = await act({ action: "edit", nodeId: verify.id, after: "", todo: "done" });
  assert.equal(reordered.nodes[1]?.id, verify.id);
  assert.equal(reordered.nodes[1]?.todo, "done");
  const lifted = await act({
    action: "remove",
    nodeId: plan.id,
    expectedRevision: reordered.revision,
  });
  assert.deepEqual(
    lifted.nodes.map((n) => n.parentId),
    [undefined, undefined],
  );
  await act({ action: "edit", nodeId: ship.id, parentId: verify.id });
  const removed = await act({ action: "remove", nodeId: verify.id, recursive: true });
  assert.deepEqual(removed.nodes, []);
});

test("ask_user requires a kind, structured questions and labelled options", () => {
  const schema = createAskUserTool().parameters;
  for (const args of [
    { summary: "Review this" },
    { message: "Failure" },
    { kind: "question", question: "Which checks?" },
    { kind: "question", questions: '[{"question":"Port?"}]' },
    { kind: "question", questions: [{ question: "Port?", options: ["3000"] }] },
    { kind: "review", summary: "Work", reportRun: 1 },
  ])
    assert.equal(validateWithSchema(schema, args).ok, false);
  assert.equal(
    validateWithSchema(schema, {
      kind: "question",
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

test("ask_user rejects mixed requests and posts one non-blocking failure", async (t) => {
  const errors: boolean[] = [];
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user")
        return fauxAssistantMessage(
          [
            fauxToolCall("ask_user", { kind: "review", summary: "Review", message: "Failure" }),
            fauxToolCall("ask_user", { kind: "review", summary: "Review", reportId: "R-00001" }),
            fauxToolCall("ask_user", {
              kind: "question",
              questions: [{ question: "Port?", options: [{ label: "3000" }], recommended: "8080" }],
            }),
            fauxToolCall("ask_user", {
              kind: "failure",
              message: "Build stopped",
              detail: "No disk space",
            }),
          ],
          { stopReason: "toolUse" },
        );
      for (const m of ctx.messages) if (m.role === "toolResult") errors.push(!!m.isError);
      return fauxAssistantMessage("Continuing.");
    }),
  });
  t.after(() => f.close());
  await f.project.router.send("Report the failure.");
  await f.project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.deepEqual(errors, [true, true, true, false]);
  assert.deepEqual(
    (await f.project.inbox.list()).map((i) => i.payload),
    [{ kind: "failure", message: "Build stopped", detail: "No disk space" }],
  );
});

test("Inbox notices read as sentences and leave out internal Inbox ids", () => {
  const base = { id: "inb-7", status: "answered", createdAt: 1, updatedAt: 2 } as const;
  const question: InboxItem = {
    ...base,
    kind: "question",
    ticketId: "tk-1",
    payload: {
      kind: "question",
      items: [{ question: "Which layout?" }, { question: "Add an example?" }],
      answers: ["Sections", "Yes"],
    },
  };
  assert.equal(
    formatInboxAnsweredNotice(question),
    "The user answered your questions about Ticket tk-1:\n1. Which layout?\n   Answer: Sections\n2. Add an example?\n   Answer: Yes",
  );
  const review: InboxItem = {
    ...base,
    kind: "review",
    payload: { kind: "review", summary: "Merged.", response: "Ship it" },
  };
  assert.equal(
    formatInboxAnsweredNotice(review),
    "The user replied to your review request:\nSummary: Merged.\nResponse: Ship it",
  );
  assert.equal(
    formatInboxDismissedNotice({ ...review, status: "dismissed" }),
    "The user dismissed your review request without answering:\nSummary: Merged.",
  );
  assert.equal(
    formatInboxDismissedNotice({ ...question, status: "dismissed" }),
    "The user dismissed your questions about Ticket tk-1 without answering:\n1. Which layout?\n2. Add an example?",
  );
  assert.equal(
    formatInboxDismissedNotice({
      ...base,
      status: "dismissed",
      kind: "failure",
      payload: { kind: "failure", message: "Build broke" },
    }),
    "The user dismissed your failure report without answering:\nFailure: Build broke",
  );
  assert.equal(
    formatInboxCreated({ ...question, status: "pending" }),
    "Your question about Ticket tk-1 is visible to the user. Do not repeat it or announce its delivery. The response will arrive automatically.",
  );
  for (const text of [formatInboxAnsweredNotice(question), formatInboxCreated(question)])
    assert.equal(text.includes("inb-7"), false);
});
