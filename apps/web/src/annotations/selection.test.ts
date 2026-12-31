import assert from "node:assert/strict";
import test from "node:test";
import { type Annotation, ProjectId } from "@eevee/protocol";
import { emptyDraft } from "../composer/draft-model.ts";
import { sourceRoute } from "../lib/annotation-route.ts";
import { createCopyGuard, createSelection, historyAnnotation, mayFollowUp } from "./selection.ts";

const project = ProjectId.parse("p-43e621adb6");
const other = ProjectId.parse("p-79a6cd5180");
const item: Annotation = {
  source: { kind: "file", workspace: "ws-28", path: "spec.pdf", page: 7 },
  excerpt: "First selection",
};
const noop = () => {};

test("selection adjustments replace the preview without touching the composer", () => {
  const preview = createSelection();
  const first = Symbol(),
    later = Symbol();
  const state = { draft: emptyDraft(), sending: false };
  preview.offer(project, first, item, noop, state);
  preview.offer(project, later, { ...item, excerpt: "Adjusted" }, noop, state);
  preview.release(first);
  assert.equal(preview.snapshot()?.item.excerpt, "Adjusted");
  assert.deepEqual(state.draft, emptyDraft());
  preview.release(later);
  assert.equal(preview.snapshot(), undefined);
});

test("a click into the composer survives loss of the DOM range and is consumed once, in its project", () => {
  const preview = createSelection();
  const owner = Symbol();
  preview.offer(project, owner, item, noop, { draft: emptyDraft(), sending: false });
  preview.enter();
  preview.release(owner);
  assert.equal(preview.take(other), undefined);
  const selected = preview.take(project);
  assert.ok(selected);
  assert.equal(sourceRoute(project, selected.item)?.page, 7);
  assert.equal(preview.take(project), undefined);
});

test("skip duplicates, queue edits, unconfirmed sends and invalid selections", () => {
  const preview = createSelection();
  const state = { draft: emptyDraft(), sending: false };
  for (const blocked of [
    { ...state, loading: true },
    { ...state, sending: true },
    { ...state, outbox: emptyDraft() },
    { ...state, draft: { ...emptyDraft(), annotations: [item] } },
    {
      ...state,
      draft: { ...emptyDraft(), submission: { mode: "steer" as const, requestId: "pending" } },
    },
    {
      ...state,
      draft: {
        ...emptyDraft(),
        returned: { mode: "steer" as const, id: 12, previous: emptyDraft() },
      },
    },
  ]) {
    preview.offer(project, Symbol(), item, noop, blocked);
    assert.equal(preview.snapshot(), undefined);
  }
  preview.offer(project, Symbol(), { ...item, excerpt: " " }, noop, state);
  assert.equal(preview.snapshot(), undefined);
});

test("only an empty draft admits an implicit follow-up", () => {
  assert.equal(mayFollowUp(emptyDraft()), true);
  for (const draft of [
    { ...emptyDraft(), text: "text" },
    { ...emptyDraft(), text: "\n" },
    { ...emptyDraft(), annotations: [item] },
    { ...emptyDraft(), pastes: [{ localId: "id", name: "paste", text: "large paste" }] },
    {
      ...emptyDraft(),
      attachments: [{ localId: "1", name: "photo", size: 1, status: "uploading" as const }],
    },
  ])
    assert.equal(mayFollowUp(draft), false);
});

test("history tool calls and results keep their distinct entry ids and model indices", () => {
  const shared = { conversationId: "12", toolCallId: "tool:one" };
  const call = historyAnnotation(
    { ...shared, entryId: "51", toolPart: "arguments", toolModelIndex: "0" },
    "argument",
  );
  const result = historyAnnotation(
    { ...shared, entryId: "53", toolPart: "output", toolModelIndex: "2" },
    "output",
  );
  assert.ok(call && result);
  assert.deepEqual(call.source, { kind: "message", conversationId: 12, key: "tool:51:0:tool:one" });
  assert.deepEqual(result.source, {
    kind: "message",
    conversationId: 12,
    key: "tool:53:2:tool:one",
  });
  assert.equal(sourceRoute(project, call)?.entry, "51");
  assert.equal(sourceRoute(project, result)?.entry, "53");
  assert.equal(
    historyAnnotation({ ...shared, entryId: "51", toolPart: "result" }, "incomplete"),
    undefined,
  );
});

test("copy guard tracks range boundaries so a fresh Range wrapper after copy does not reopen preview", () => {
  const textNode = { id: "t1" };
  const endNode = { id: "t2" };
  const guard = createCopyGuard();
  const original = {
    startContainer: textNode,
    startOffset: 2,
    endContainer: endNode,
    endOffset: 6,
  };
  assert.equal(guard.has(original), false);
  guard.remember(original);
  const wrapper = { startContainer: textNode, startOffset: 2, endContainer: endNode, endOffset: 6 };
  assert.equal(guard.has(wrapper), true);
  assert.equal(guard.has({ ...wrapper, startOffset: 3 }), false);
  guard.reset();
  assert.equal(guard.has(original), false);
});

test("offering the same source and excerpt already in draft with different feedback is skipped", () => {
  const preview = createSelection();
  const draft = { ...emptyDraft(), annotations: [{ ...item, feedback: "已有批注" }] };
  preview.offer(project, Symbol(), { ...item }, noop, { draft, sending: false });
  assert.equal(preview.snapshot(), undefined);
});
