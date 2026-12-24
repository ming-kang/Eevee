import assert from "node:assert/strict";
import { test } from "node:test";
import { startTicketDraft, ticketDraftEdit, ticketDraftOutdated } from "./ticket-draft.ts";

test("a draft saves against the text it started from, so a concurrent edit is a conflict", () => {
  const draft = { ...startTicketDraft("# Plan\n"), text: "# Plan\n\nMine\n" };
  const latest = "# Plan\n\nRouter's\n";
  assert.equal(ticketDraftOutdated(draft, "# Plan\n"), false);
  assert.equal(ticketDraftOutdated(draft, latest), true);
  assert.deepEqual(ticketDraftEdit(draft), { oldText: "# Plan\n", newText: "# Plan\n\nMine\n" });
  assert.deepEqual(ticketDraftEdit({ ...draft, base: latest }), {
    oldText: latest,
    newText: "# Plan\n\nMine\n",
  });
});

test("an unchanged draft has nothing to save", () => {
  assert.equal(ticketDraftEdit(startTicketDraft("# Plan\n")), undefined);
});
