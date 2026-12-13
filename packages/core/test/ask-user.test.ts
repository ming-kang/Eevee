import assert from "node:assert/strict";
import { test } from "node:test";
import { type InboxItem, validateWithSchema } from "@eevee/protocol";
import { createAskUserTool, normalizeAskUserArgs } from "../src/extensions/ask-user.ts";
import {
  formatInboxAnsweredNotice,
  formatInboxCreated,
  formatInboxDismissedNotice,
} from "../src/inbox-ops.ts";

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
    "Added your question about Ticket tk-1 to the Inbox. You do not need to wait; the user's response will arrive automatically.",
  );
  for (const text of [formatInboxAnsweredNotice(question), formatInboxCreated(question)])
    assert.equal(text.includes("inb-7"), false);
});
