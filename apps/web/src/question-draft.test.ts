import assert from "node:assert/strict";
import { test } from "node:test";
import { QuestionId, type QuestionItem } from "@eevee/protocol";
import {
  answersComplete,
  chooseOption,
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
  const answer = (selected: string[]) =>
    questionAnswers(questions, { ...emptyQuestionDraft(), selections: [selected] });
  assert.deepEqual(answer(["x y", "x    y", "Safe", "Obsolete"]), ["x y, x    y"]);
  assert.deepEqual(answer(["Safe (Recommended)"]), ["Safe (Recommended)"]);
});

test("answers retain selection order, trim additions, allow custom text, and require every answer", () => {
  const questions: QuestionItem[] = [
    { question: "Port?" },
    { question: "Checks?", multiSelect: true, options: [{ label: "Lint" }, { label: "Tests" }] },
    { question: "Anything else?", options: [{ label: "Nothing" }] },
  ];
  const draft = {
    ...emptyQuestionDraft(),
    selections: [[], ["Lint", "Tests"], []],
    own: ["  8080  ", "  Coverage ", "   "],
    ownChosen: [false, true, true],
  };
  const answers = questionAnswers(questions, draft);
  assert.deepEqual(answers, ["8080", "Lint, Tests, Coverage", ""]);
  assert.equal(answersComplete(answers), false);
  const complete = questionAnswers(questions, { ...draft, own: ["8080", "", " Custom "] });
  assert.deepEqual(complete, ["8080", "Lint, Tests", "Custom"]);
  assert.equal(answersComplete(complete), true);
  assert.equal(answersComplete([]), false);
});

test("your own answer replaces a single choice, and a note stays apart from the answer", () => {
  const questions = [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }];
  const chosen = {
    ...chooseOption(emptyQuestionDraft(), 0, { label: "A" }),
    notes: ["after lunch"],
  };
  assert.deepEqual(questionAnswers(questions, chosen), ["A — after lunch"]);
  const own = { ...chooseOption(chosen, 0, "own"), own: ["Use C"] };
  assert.deepEqual(own.selections, [[]]);
  assert.deepEqual(questionAnswers(questions, own), ["Use C"]);
  const back = chooseOption(own, 0, { label: "B" });
  assert.deepEqual(questionAnswers(questions, back), ["B — after lunch"]);
  const both = chooseOption(
    chooseOption(emptyQuestionDraft(), 0, { label: "A" }, true),
    0,
    "own",
    true,
  );
  assert.deepEqual(both.selections, [["A"]]);
  assert.deepEqual(both.ownChosen, [true]);
});

test("drafts restore collapse, progress and selections under keys scoped by project and question", () => {
  const store = storage();
  const draft = {
    collapsed: true,
    questionIndex: 1,
    selections: [["First"], ["Lint", "Tests"]],
    own: ["", "Mine"],
    ownChosen: [false, true],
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
      notes: ["Note", "Typed instead", 5],
      response: "Stale field",
    }),
  );
  assert.deepEqual(readQuestionDraft(projectA, QuestionId.from(1), store), {
    collapsed: true,
    questionIndex: 2,
    selections: [["Keep"], [], []],
    own: ["", "Typed instead", ""],
    ownChosen: [false, true, false],
    notes: ["Note", "", ""],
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
