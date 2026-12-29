import assert from "node:assert/strict";
import test from "node:test";
import type { QuestionItem } from "@eevee/protocol";
import { answersComplete, emptyDraft, selectOption, serializeAnswers } from "./answers.ts";

const single: QuestionItem = { question: "Pick one", options: [{ label: "A" }, { label: "B" }] };
const multiple: QuestionItem = { ...single, multiSelect: true };

test("one answer per question: single choice, own replacement, and free text", () => {
  const custom = { ...emptyDraft(), includeCustom: true, custom: "  neither  " };
  const first = selectOption(custom, single, "A");
  const next = selectOption(first, single, "B");
  assert.deepEqual(
    serializeAnswers(
      [single, single, { question: "Why?" }],
      [next, custom, { ...emptyDraft(), custom: "  details\n " }],
    ),
    ["B", "neither", "details"],
  );
});

test("multiple choice uses selection order, comma-separated other text and a dash before notes", () => {
  let draft = selectOption(emptyDraft(), multiple, "B");
  draft = selectOption(draft, multiple, "A");
  draft = { ...draft, includeCustom: true, custom: "  C ", note: " note " };
  assert.deepEqual(serializeAnswers([multiple], [draft]), ["B, A, C — note"]);
  assert.deepEqual(serializeAnswers([multiple], [selectOption(draft, multiple, "B")]), [
    "A, C — note",
  ]);
  assert.deepEqual(serializeAnswers([single], [{ ...draft, selected: ["obsolete"] }]), ["C"]);
});

test("selecting Other requires its own text even alongside checked choices", () => {
  const draft = { ...emptyDraft(), selected: ["A"], includeCustom: true, custom: "  " };
  assert.equal(answersComplete(serializeAnswers([multiple], [draft])), false);
});

test("missing answers, notes alone and whitespace do not enable submit", () => {
  const answers = serializeAnswers(
    [single, multiple, single],
    [
      { ...emptyDraft(), note: "not an answer" },
      { ...emptyDraft(), custom: " \n\t", includeCustom: true },
    ],
  );
  assert.deepEqual(answers, ["", "", ""]);
  assert.equal(answersComplete([]), false);
  assert.equal(answersComplete(["one", " \t\n"]), false);
  assert.equal(answersComplete(["one", "二"]), true);
});
