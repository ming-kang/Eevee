import assert from "node:assert/strict";
import test from "node:test";
import { inboxNoticeOf, parseInboxNotice } from "./inbox-notice.ts";

test("reads question answers from the Inbox notice", () => {
  assert.deepEqual(
    parseInboxNotice(
      "User answered inbox item inb-1 (t3):\n1. Which layout?\n   Answer: Sections, Cheat sheet\n2. Add an example?\nIt helps.\n   Answer: ",
    ),
    {
      status: "answered",
      kind: "question",
      pairs: [
        { question: "Which layout?", answer: "Sections, Cheat sheet" },
        { question: "Add an example?\nIt helps.", answer: "" },
      ],
    },
  );
});

test("reads review responses and dismissals", () => {
  assert.deepEqual(
    parseInboxNotice(
      "User responded to review inbox item inb-2:\nSummary: Merged env overrides.\nResponse: Ship it",
    ),
    { status: "answered", kind: "review", subject: "Merged env overrides.", response: "Ship it" },
  );
  assert.deepEqual(parseInboxNotice("User dismissed failure inbox item inb-3 (t1)."), {
    status: "dismissed",
    kind: "failure",
  });
});

test("leaves other notices alone", () => {
  assert.equal(parseInboxNotice("Ticket t1 [done]: finished"), undefined);
  assert.equal(parseInboxNotice("User answered inbox item inb-1:\nno numbered answers"), undefined);
});

test("builds the card from structured notice data", () => {
  assert.deepEqual(
    inboxNoticeOf({
      type: "inbox_answered",
      inboxId: "inb-1",
      kind: "question",
      questions: ["Which layout?", "Example?"],
      answers: ["Sections"],
    }),
    {
      status: "answered",
      kind: "question",
      pairs: [
        { question: "Which layout?", answer: "Sections" },
        { question: "Example?", answer: "" },
      ],
    },
  );
  assert.deepEqual(
    inboxNoticeOf({
      type: "inbox_answered",
      kind: "failure",
      subject: "Tests failed",
      response: "Retry",
    }),
    { status: "answered", kind: "failure", subject: "Tests failed", response: "Retry" },
  );
  assert.deepEqual(inboxNoticeOf({ type: "inbox_dismissed", inboxId: "inb-2", kind: "review" }), {
    status: "dismissed",
    kind: "review",
  });
  assert.equal(
    inboxNoticeOf({ type: "inbox_answered", kind: "question", answers: ["a"] }),
    undefined,
  );
  assert.equal(inboxNoticeOf({ type: "ticket_report", kind: "question" }), undefined);
});
