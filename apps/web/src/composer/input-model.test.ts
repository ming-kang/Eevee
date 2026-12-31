import assert from "node:assert/strict";
import test from "node:test";
import { insertCompletion, triggerAt } from "./completion-model.ts";
import { emptyDraft } from "./draft-model.ts";
import { openDraft } from "./draft-store.ts";
import {
  applyTextEdit,
  blocksCompaction,
  enterAction,
  meter,
  rememberSelection,
  restoreSelection,
  tokenSize,
} from "./input-model.ts";

const enter = { shiftKey: false, metaKey: false, altKey: false, ctrlKey: false };

test("Ctrl/Cmd+Shift+Enter is normal newline without followUp branch and other keys keep semantics", () => {
  assert.equal(enterAction({ ...enter, shiftKey: true, ctrlKey: true }, false), "newline");
  assert.equal(enterAction({ ...enter, shiftKey: true, metaKey: true }, false), "newline");
  assert.equal(enterAction({ ...enter, shiftKey: true, ctrlKey: true }, true), "newline");
  assert.equal(enterAction({ ...enter, shiftKey: true }, false), "newline");
  assert.equal(enterAction(enter, false), "send");
  assert.equal(enterAction(enter, true), "newline");
  assert.equal(enterAction({ ...enter, ctrlKey: true }, true), "send");
  assert.equal(enterAction({ ...enter, altKey: true }, false), "newline");
});

test("tokenSize formats context limit compactly and meter keeps exact usage", () => {
  assert.equal(tokenSize(400_000), "400k");
  assert.equal(tokenSize(128_000), "128k");
  assert.equal(tokenSize(999), "999");
  assert.equal(tokenSize(1_500_000), "1.5M");
  assert.deepEqual(meter(180_000, { provider: "mock", id: "m1", contextWindow: 400_000 }), {
    used: 180_000,
    limit: 400_000,
    percent: 45,
  });
});

test("restoring an in-memory draft preserves its range and scroll without focusing another project or inheriting an unrelated selection", () => {
  const draft = { ...emptyDraft(), text: "这一行\n第二行" };
  const area = {
    value: draft.text,
    selectionStart: 1,
    selectionEnd: 4,
    selectionDirection: "backward",
    scrollTop: 125,
    setSelectionRange(start: number, end: number, direction: string) {
      Object.assign(this, {
        selectionStart: start,
        selectionEnd: end,
        selectionDirection: direction,
      });
    },
  };
  const node = area as HTMLTextAreaElement;
  rememberSelection(draft, node);
  Object.assign(area, {
    selectionStart: 0,
    selectionEnd: 0,
    selectionDirection: "none",
    scrollTop: 0,
  });
  restoreSelection({ ...draft }, node);
  assert.equal(area.selectionEnd, 0);
  restoreSelection(draft, node);
  assert.deepEqual(
    [area.selectionStart, area.selectionEnd, area.selectionDirection, area.scrollTop],
    [1, 4, "backward", 125],
  );
});

test("mid-sentence completion restores the caret on focus before the next keystroke", () => {
  const draft = { ...emptyDraft(), text: "Read @doc now" };
  const store = openDraft({ load: () => ({ draft }), save: async () => {} });
  const token = triggerAt(draft.text, "Read @doc".length);
  assert.ok(token);
  const edit = insertCompletion(draft.text, token, {
    kind: "file",
    label: "a.md",
    insert: "@work/a.md",
    hint: "",
  });
  applyTextEdit(store, edit);
  const state = store.snapshot();
  assert.equal(state.focus, true);
  let cursor = state.draft.text.length;
  const area = {
    value: state.draft.text,
    focus() {},
    setSelectionRange(start: number, end: number) {
      assert.equal(start, end);
      cursor = start;
    },
  } as HTMLTextAreaElement;
  restoreSelection(state.draft, area, state.focus);
  assert.equal(
    `${area.value.slice(0, cursor)}it ${area.value.slice(cursor)}`,
    "Read @work/a.md it now",
  );
  store.flush();
});

test("a compact request cannot silently bypass workspace file mentions", () => {
  const draft = emptyDraft();
  assert.ok(blocksCompaction({ ...draft, text: "/compact @ws-1/初访/043.txt" }));
  assert.ok(blocksCompaction({ ...draft, text: "/compact @work/043.txt" }));
  assert.equal(blocksCompaction({ ...draft, text: "/compact 保留口述史记录" }), false);
});
