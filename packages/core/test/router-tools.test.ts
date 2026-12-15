import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type InboxItem, validateWithSchema } from "@eevee/protocol";
import { createAskUserTool, normalizeAskUserArgs } from "../src/extensions/ask-user.ts";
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
    if (last?.role === "user" && messageText(last).includes("ping")) {
      return fauxAssistantMessage("pong");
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
      return fauxAssistantMessage("router-saw-report");
    }

    switch (step++) {
      case 0:
        return fauxAssistantMessage(
          [
            fauxToolCall("today", { action: "read" }),
            fauxToolCall("today", { action: "edit", text: "- [ ] Plan v1" }),
            fauxToolCall("ticket", { action: "update" }),
            fauxToolCall("ticket", {
              action: "update",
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
            fauxToolCall("today", { action: "edit", text: "Overwrite", expectedRevision: 0 }),
            fauxToolCall("today", {
              action: "edit",
              nodeId: noteId,
              text: "Plan v2",
              todo: "done",
              expectedRevision: revision,
            }),
            fauxToolCall("ticket", { action: "update", ticketId: createdTicketId, profile: "" }),
            fauxToolCall("ticket", { action: "send", ticketId: createdTicketId }),
            fauxToolCall("ticket", {
              action: "send",
              ticketId: createdTicketId,
              message: "ambiguous",
              target: { kind: "new", title: "Audit", assignment: "Audit", conversationId: 2 },
            }),
          ],
          { stopReason: "toolUse" },
        );
      case 2:
        return fauxAssistantMessage(
          [
            fauxToolCall("ticket", {
              action: "send",
              ticketId: createdTicketId,
              target: { kind: "new", title: "Audit", assignment: "Audit" },
              message: "worker-job",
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
    assert.equal(tickets[0]?.report?.text, "worker-complete");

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
    hasResult("ticket", true, "Choose exactly one target");
    hasResult("ticket", true, "message is required when action='send'.");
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
    hasResult("ticket", false, `Sent to Worker ${worker.conversationId}`);
    await project.tickets.send(
      createdTicketId,
      { kind: "continue", conversationId: worker.conversationId },
      "ping",
    );
    await waitFor(
      async () => (await project.tickets.get(createdTicketId)).report?.text === "pong",
      "resumed Ticket report",
    );
    const stopped = await project.tickets.update(createdTicketId, {
      status: "stopped",
      allWorkers: true,
    });
    assert.equal(stopped.status, "stopped");
  } finally {
    await fixture.close();
  }
});

test("normalizes flattened, stringified, and string-option question arguments before validation", () => {
  const input = {
    question: "Which checks?",
    questions: '[{"options":"[\\"Lint\\",\\"Tests\\"]","multiSelect":"true"}]',
  };
  const normalized = normalizeAskUserArgs(input);
  assert.deepEqual(normalized, {
    questions: [
      {
        question: "Which checks?",
        options: [{ label: "Lint" }, { label: "Tests" }],
        multiSelect: true,
      },
    ],
  });
  assert.equal(validateWithSchema(createAskUserTool().parameters, normalized).ok, true);
  assert.deepEqual(normalizeAskUserArgs({ question: "Which host?" }), {
    questions: [{ question: "Which host?" }],
  });
  assert.deepEqual(
    normalizeAskUserArgs({
      questions: [
        { question: "Pick one", options: ["Fast", { label: "Accurate", description: "Best" }] },
      ],
    }),
    {
      questions: [
        {
          question: "Pick one",
          options: [{ label: "Fast" }, { label: "Accurate", description: "Best" }],
        },
      ],
    },
  );
  assert.equal(
    validateWithSchema(createAskUserTool().parameters, normalizeAskUserArgs({ questions: "[" })).ok,
    false,
  );
});

test("infers review and failure without overriding an explicit kind", () => {
  assert.deepEqual(normalizeAskUserArgs({ summary: "Review this" }), {
    kind: "review",
    summary: "Review this",
  });
  assert.deepEqual(normalizeAskUserArgs({ message: "Something failed" }), {
    kind: "failure",
    message: "Something failed",
  });
  assert.deepEqual(
    normalizeAskUserArgs({ kind: "failure", summary: "Not a review", message: "Failed" }),
    {
      kind: "failure",
      summary: "Not a review",
      message: "Failed",
    },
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
