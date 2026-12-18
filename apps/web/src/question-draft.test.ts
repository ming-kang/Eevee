import assert from "node:assert/strict";
import { test } from "node:test";
import { QuestionId, type QuestionItem } from "@eevee/protocol";
import {
  answersComplete,
  clearQuestionDraft,
  emptyQuestionDraft,
  questionAnswers,
  questionDraftKey,
  readQuestionDraft,
  writeQuestionDraft,
} from "./question-draft.ts";
import { projectA, projectB } from "./test-projects.ts";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

test("answers retain exact option labels and discard stale selections without guessing", () => {
  const options = [{ label: "x    y" }, { label: "x y" }, { label: "Safe (Recommended)" }];
  const questions = [{ question: "Spacing", multiSelect: true, options }];
  assert.deepEqual(questionAnswers(questions, [["x y", "x    y", "Safe", "Obsolete"]], [""]), [
    "x y, x    y",
  ]);
  assert.deepEqual(questionAnswers(questions, [["Safe (Recommended)"]], [""]), [
    "Safe (Recommended)",
  ]);
});

test("answers retain selection order, trim additions, allow custom text, and require every answer", () => {
  const questions: QuestionItem[] = [
    { question: "Port?" },
    { question: "Checks?", multiSelect: true, options: [{ label: "Lint" }, { label: "Tests" }] },
    { question: "Anything else?", options: [{ label: "Nothing" }] },
  ];
  const selections = [[], ["Lint", "Tests"], []];
  const notes = ["  8080  ", "  Coverage ", "   "];
  const answers = questionAnswers(questions, selections, notes);
  assert.deepEqual(answers, ["8080", "Lint, Tests, Coverage", ""]);
  assert.equal(answersComplete(answers), false);
  assert.deepEqual(questionAnswers(questions, selections, [notes[0] ?? "", "", " Custom "]), [
    "8080",
    "Lint, Tests",
    "Custom",
  ]);
  assert.equal(
    answersComplete(questionAnswers(questions, selections, ["8080", "", "Custom"])),
    true,
  );
  assert.equal(answersComplete([]), false);
});

test("drafts restore collapse, progress and selections under keys scoped by project and question", () => {
  const store = storage();
  const draft = {
    collapsed: true,
    questionIndex: 1,
    selections: [["First"], ["Lint", "Tests"]],
    notes: ["Note", "  Keep whitespace  "],
  };
  assert.equal(writeQuestionDraft(projectA, QuestionId.from(1), draft, store), true);
  assert.deepEqual(readQuestionDraft(projectA, QuestionId.from(1), store), draft);
  assert.deepEqual(readQuestionDraft(projectB, QuestionId.from(1), store), emptyQuestionDraft());
  assert.deepEqual(readQuestionDraft(projectA, QuestionId.from(2), store), emptyQuestionDraft());
  assert.notEqual(
    questionDraftKey(projectA, QuestionId.from(1)),
    questionDraftKey(projectB, QuestionId.from(1)),
  );

  clearQuestionDraft(projectA, QuestionId.from(1), store);
  assert.deepEqual(readQuestionDraft(projectA, QuestionId.from(1), store), emptyQuestionDraft());
});

test("invalid or unavailable storage falls back without losing valid fields", () => {
  const store = storage();
  const key = questionDraftKey(projectA, QuestionId.from(1));
  store.setItem(
    key,
    JSON.stringify({
      collapsed: true,
      questionIndex: 2,
      selections: [["Keep", 4], null, "invalid"],
      notes: ["Note", 5],
      response: "Stale field",
    }),
  );
  assert.deepEqual(readQuestionDraft(projectA, QuestionId.from(1), store), {
    collapsed: true,
    questionIndex: 2,
    selections: [["Keep"], [], []],
    notes: ["Note", ""],
  });
  store.setItem(key, "not json");
  assert.deepEqual(readQuestionDraft(projectA, QuestionId.from(1), store), emptyQuestionDraft());

  const denied = {
    getItem: () => {
      throw new Error("Denied");
    },
    setItem: () => {
      throw new Error("Denied");
    },
    removeItem: () => {
      throw new Error("Denied");
    },
  };
  assert.deepEqual(readQuestionDraft(projectA, QuestionId.from(1), denied), emptyQuestionDraft());
  assert.equal(
    writeQuestionDraft(projectA, QuestionId.from(1), emptyQuestionDraft(), denied),
    false,
  );
  assert.doesNotThrow(() => clearQuestionDraft(projectA, QuestionId.from(1), denied));
});
