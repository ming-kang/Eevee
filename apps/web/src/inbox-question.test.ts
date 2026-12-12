import assert from "node:assert/strict";
import test from "node:test";
import { questionChoices } from "./inbox-question.ts";

test("normalizes options and marks the recommended one", () => {
  assert.deepEqual(
    questionChoices({
      question: "Layout?",
      options: ["Sections", { label: "Cheat sheet", description: "One table" }],
      recommended: " sections ",
    }),
    [
      { label: "Sections", recommended: true },
      { label: "Cheat sheet", description: "One table", recommended: false },
    ],
  );
});

test("marks nothing when the recommendation matches no option", () => {
  const choices = questionChoices({ question: "Q", options: ["A", "B"], recommended: "C" });
  assert.equal(
    choices.some((choice) => choice.recommended),
    false,
  );
  assert.deepEqual(questionChoices({ question: "Free text" }), []);
});
