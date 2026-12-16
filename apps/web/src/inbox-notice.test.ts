import assert from "node:assert/strict";
import { test } from "node:test";
import { type InboxItem, parseNoticeData } from "@eevee/protocol";
import { inboxNoticeOf, resolvedNotice } from "./inbox-notice.ts";

const detail = "first line\n  second <line> & details\nthird line";

function failure(status: "answered" | "dismissed"): InboxItem {
  return {
    id: "inb-7",
    kind: "failure",
    status,
    payload: {
      kind: "failure",
      message: "Build failed",
      detail,
      ...(status === "answered" ? { response: "Acknowledged" } : {}),
    },
    createdAt: 100,
    updatedAt: 200,
  };
}

test("acknowledged failures preserve their verbatim detail", () => {
  assert.deepEqual(resolvedNotice(failure("answered")), {
    status: "answered",
    kind: "failure",
    subject: "Build failed",
    response: "Acknowledged",
    detail,
  });
});

test("dismissed failures preserve their verbatim detail", () => {
  assert.deepEqual(resolvedNotice(failure("dismissed")), {
    status: "dismissed",
    kind: "failure",
    subject: "Build failed",
    detail,
  });
});

test("resolved questions keep their answer pairs and dismissed subject", () => {
  const question: InboxItem = {
    id: "inb-9",
    kind: "question",
    status: "answered",
    payload: {
      kind: "question",
      items: [{ question: "Which layout?" }, { question: "Add tests?" }],
      answers: ["Sections"],
    },
    createdAt: 100,
    updatedAt: 200,
  };
  assert.deepEqual(resolvedNotice(question), {
    status: "answered",
    kind: "question",
    pairs: [
      { question: "Which layout?", answer: "Sections" },
      { question: "Add tests?", answer: "" },
    ],
  });
  assert.deepEqual(resolvedNotice({ ...question, status: "dismissed" }), {
    status: "dismissed",
    kind: "question",
    subject: "Which layout?\nAdd tests?",
  });
});

test("resolved reviews and structured replies keep their shape", () => {
  const review: InboxItem = {
    id: "inb-8",
    kind: "review",
    status: "answered",
    payload: { kind: "review", summary: "Ready to ship", response: "Approved" },
    createdAt: 100,
    updatedAt: 200,
  };
  assert.deepEqual(resolvedNotice(review), {
    status: "answered",
    kind: "review",
    subject: "Ready to ship",
    response: "Approved",
  });
  assert.deepEqual(
    inboxNoticeOf({
      type: "inbox_answered",
      inboxId: "inb-7",
      kind: "failure",
      subject: "Build failed",
      response: "Acknowledged",
    }),
    {
      status: "answered",
      kind: "failure",
      subject: "Build failed",
      response: "Acknowledged",
    },
  );
});

test("inboxNoticeOf reads complete structured notices and keeps dismissed subjects", () => {
  assert.deepEqual(
    inboxNoticeOf({
      type: "inbox_answered",
      inboxId: "inb-1",
      kind: "question",
      questions: ["Q?"],
      answers: ["A"],
    }),
    { status: "answered", kind: "question", pairs: [{ question: "Q?", answer: "A" }] },
  );
  assert.deepEqual(
    inboxNoticeOf({
      type: "inbox_answered",
      inboxId: "inb-2",
      kind: "review",
      subject: "Ship it",
      response: "Approved",
    }),
    { status: "answered", kind: "review", subject: "Ship it", response: "Approved" },
  );
  assert.deepEqual(
    inboxNoticeOf({
      type: "inbox_dismissed",
      inboxId: "inb-3",
      kind: "question",
      questions: ["Keep docs?", "Add tests?"],
    }),
    { status: "dismissed", kind: "question", subject: "Keep docs?\nAdd tests?" },
  );
  assert.deepEqual(
    inboxNoticeOf({
      type: "inbox_dismissed",
      inboxId: "inb-4",
      kind: "failure",
      subject: "Broke",
    }),
    { status: "dismissed", kind: "failure", subject: "Broke" },
  );
  assert.equal(
    parseNoticeData({
      type: "inbox_answered",
      kind: "question",
      questions: ["Q?"],
      answers: ["A"],
    }),
    undefined,
  );
  assert.equal(
    parseNoticeData({ type: "inbox_answered", inboxId: "inb-5", kind: "question", answers: ["A"] }),
    undefined,
  );
  assert.equal(
    parseNoticeData({ type: "ticket_message", ticketId: "t", conversationId: 1, run: 1 }),
    undefined,
  );
});
