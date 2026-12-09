import assert from "node:assert/strict";
import { test } from "node:test";
import { insertMention, mentionGroups } from "./composer-mentions.ts";

test("suggestions use readable note and ticket titles instead of internal IDs", () => {
  const [notes, tickets] = mentionGroups(
    "deploy",
    [{ id: "note-12", title: "Deploy checklist" }],
    [{ id: "tk-34", title: "Deploy to staging", status: "open" }],
    [],
  );
  assert.equal(notes.items[0]?.token, '@"Deploy checklist"');
  assert.equal(tickets.items[0]?.token, '@"Deploy to staging"');
});

test("file mention insertion removes its query without inserting a duplicate of the chip", () => {
  assert.deepEqual(insertMention("@REA", { start: 0, end: 4 }, { kind: "file", token: "" }), {
    text: "",
    cursor: 0,
  });
  assert.deepEqual(
    insertMention("See @REA", { start: 4, end: 8 }, { kind: "note", token: '@"Read me"' }),
    { text: 'See @"Read me" ', cursor: 15 },
  );
});
