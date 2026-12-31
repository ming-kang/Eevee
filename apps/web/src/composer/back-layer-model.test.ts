import { strict as assert } from "node:assert";
import test from "node:test";
import { draftGroups, editQuote, quoteKey, removeQuote } from "./back-layer-model.ts";
import { emptyDraft } from "./draft-model.ts";

test("stop and withdrawal take precedence over an older inbox snapshot without counting drafts twice", () => {
  const items = [1, 2, 3].map((id) => ({ id, mode: "steer" as const, text: String(id) }));
  const drafts = [
    { id: 1, text: "one" },
    { id: 2, text: "two" },
  ];
  const snapshot = draftGroups(items, drafts);
  assert.deepEqual(snapshot.queued, items.slice(2));
  assert.deepEqual(snapshot.saved, drafts);
  assert.deepEqual(draftGroups(items, drafts, 2).saved, drafts.slice(0, 1));
  assert.deepEqual(draftGroups(items, drafts, 1, 2).queued, items.slice(2));
});

test("editing and removing one of two equal excerpts preserves the other note; undo never crosses a send", () => {
  const first = { excerpt: "同一句", feedback: "原批注" };
  const second = { excerpt: "同一句" };
  const draft = { ...emptyDraft(), annotations: [first, second] };
  const edited = editQuote(draft, second, "新批注");
  assert.deepEqual(edited.annotations, [first, { ...second, feedback: "新批注" }]);
  const changed = edited.annotations[1];
  assert.ok(changed);
  assert.notEqual(quoteKey(changed), quoteKey(first));
  assert.equal(quoteKey(changed), quoteKey(second));
  assert.deepEqual(editQuote(edited, changed, "").annotations, draft.annotations);
  assert.equal(editQuote(edited, second, "过时的修改"), edited);
  const { next, undo } = removeQuote(edited, first);
  assert.deepEqual(next.annotations, edited.annotations.slice(1));
  assert.deepEqual(undo({ ...next, text: "继续写" }), { ...edited, text: "继续写" });
  const other = emptyDraft();
  assert.equal(undo(other), other);
});
