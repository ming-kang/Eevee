import assert from "node:assert/strict";
import test from "node:test";
import type { Annotation } from "@eevee/protocol";
import { quoteKey } from "../composer/back-layer-model.ts";
import { emptyDraft } from "../composer/draft-model.ts";
import { type DraftStore, openDraft } from "../composer/draft-store.ts";
import { addDraftNote, removeDraftAnnotation, replaceDraftFeedback } from "./draft-notes.ts";

function spyFocus(store: DraftStore) {
  const focuses: boolean[] = [];
  const original = store.focus;
  store.focus = (value: boolean) => {
    focuses.push(value);
    original(value);
  };
  return focuses;
}

const base: Annotation = {
  source: { kind: "file", workspace: "ws-28", path: "notes/043.txt", start: 4 },
  excerpt: "我们那时候不戴表",
};

test("committing an inline note adds excerpt+feedback to the current draft without focusing composer", () => {
  const store = openDraft({ load: () => ({ draft: emptyDraft() }), save: async () => {} });
  store.change((d) => ({ ...d, text: "打了一半的问题" }));
  const focuses = spyFocus(store);
  assert.ok(addDraftNote(store, base, "  说的是不带个人的表  "));
  const draft = store.snapshot().draft;
  assert.equal(draft.text, "打了一半的问题");
  assert.equal(draft.annotations.length, 1);
  assert.equal(draft.annotations[0]?.excerpt, "我们那时候不戴表");
  assert.equal(draft.annotations[0]?.feedback, "说的是不带个人的表");
  assert.deepEqual(focuses, []);

  assert.ok(addDraftNote(store, base, "第二句批注"));
  assert.equal(store.snapshot().draft.annotations.length, 2);
  assert.equal(store.snapshot().draft.annotations[0]?.feedback, "说的是不带个人的表");
});

test("note writes and edits are rejected during restore, queue edits, submission, sending or outbox", () => {
  const annotated: Annotation = { ...base, feedback: "first" };
  const blockedStores: DraftStore[] = [
    openDraft({ load: () => new Promise(() => {}), save: async () => {} }),
    openDraft({
      load: () => ({
        draft: { ...emptyDraft(), returned: { id: 1, mode: "steer", previous: emptyDraft() } },
      }),
      save: async () => {},
    }),
    openDraft({
      load: () => ({
        draft: {
          ...emptyDraft(),
          annotations: [annotated],
          submission: { requestId: "req", mode: "steer" },
        },
      }),
      save: async () => {},
    }),
    openDraft({
      load: () => ({
        draft: { ...emptyDraft(), text: "sending" },
        outbox: {
          ...emptyDraft(),
          text: "sending",
          submission: { requestId: "r1", mode: "steer" },
        },
      }),
      save: async () => {},
    }),
  ];
  assert.equal(blockedStores[0]?.snapshot().loading, true);

  const sendingStore = openDraft({
    load: () => ({ draft: { ...emptyDraft(), text: "on wire", annotations: [annotated] } }),
    save: async () => {},
  });
  void sendingStore.send(() => new Promise(() => {}), "steer");
  assert.equal(sendingStore.snapshot().sending, true);
  blockedStores.push(sendingStore);

  for (const store of blockedStores) {
    const before = store.snapshot().draft;
    assert.equal(addDraftNote(store, base, "blocked"), undefined);
    assert.equal(replaceDraftFeedback(store, annotated, "changed"), false);
    removeDraftAnnotation(store, annotated);
    assert.equal(store.snapshot().draft, before);
  }
});

test("replaceDraftFeedback and removeDraftAnnotation touch only the target annotation", () => {
  const store = openDraft({
    load: () => ({
      draft: {
        ...emptyDraft(),
        annotations: [
          { ...base, feedback: "甲" },
          { ...base, feedback: "甲" },
        ],
      },
    }),
    save: async () => {},
  });
  const first = store.snapshot().draft.annotations[0];
  assert.ok(first);
  const focuses = spyFocus(store);

  assert.equal(replaceDraftFeedback(store, first, "乙"), true);
  assert.equal(store.snapshot().draft.annotations[0]?.feedback, "乙");
  assert.equal(store.snapshot().draft.annotations[1]?.feedback, "甲");

  const currentSecond = store.snapshot().draft.annotations[1];
  assert.ok(currentSecond);
  assert.equal(replaceDraftFeedback(store, currentSecond, "   "), true);
  assert.equal(store.snapshot().draft.annotations[1]?.feedback, undefined);
  assert.equal(store.snapshot().draft.annotations.length, 2);

  const currentFirst = store.snapshot().draft.annotations[0];
  assert.ok(currentFirst);
  removeDraftAnnotation(store, currentFirst);
  assert.equal(store.snapshot().draft.annotations.length, 1);
  assert.deepEqual(focuses, []);

  removeDraftAnnotation(store, currentFirst);
  assert.equal(
    store.snapshot().draft.annotations.length,
    1,
    "detached reference must not remove another annotation even if deep-equal",
  );
});

test("addDraftNote returns the stored item and replaceDraftFeedback preserves its quoteKey", () => {
  const store = openDraft({ load: () => ({ draft: emptyDraft() }), save: async () => {} });
  const added = addDraftNote(store, base, "第一版");
  assert.ok(added);
  assert.equal(store.snapshot().draft.annotations[0], added);
  const key = quoteKey(added);
  assert.equal(replaceDraftFeedback(store, added, "第二版"), true);
  const updated = store.snapshot().draft.annotations[0];
  assert.ok(updated);
  assert.equal(updated.feedback, "第二版");
  assert.equal(quoteKey(updated), key, "editing feedback must keep the same quoteKey");
});
