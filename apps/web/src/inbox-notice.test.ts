import assert from "node:assert/strict";
import test from "node:test";
import { parseInboxNotice } from "./inbox-notice.ts";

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
