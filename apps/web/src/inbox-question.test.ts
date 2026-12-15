import assert from "node:assert/strict";
import { test } from "node:test";
import type { QuestionItem } from "@eevee/protocol";
import {
  answersComplete,
  clearInboxDraft,
  emptyInboxDraft,
  inboxDraftKey,
  questionAnswers,
  questionChoices,
  readInboxDraft,
  writeInboxDraft,
} from "./inbox-question.ts";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

test("recommendation labels stay concise and match explicit or inline recommendations", () => {
  const question: QuestionItem = {
    question: "Which approach?",
    recommended: "Safe (Recommended)",
    options: [
      { label: "Safe (Recommended)", description: "Low risk", preview: "**Details**" },
      "快速（推荐）",
      "Other",
    ],
  };
  assert.deepEqual(questionChoices(question), [
    {
      value: "Safe (Recommended)",
      label: "Safe",
      description: "Low risk",
      preview: "**Details**",
      recommended: true,
    },
    { value: "快速（推荐）", label: "快速", recommended: true },
    { value: "Other", label: "Other", recommended: false },
  ]);
  assert.deepEqual(questionChoices({ question: "One", options: ["(Recommended)"] })[0], {
    value: "(Recommended)",
    label: "(Recommended)",
    recommended: true,
  });
});

test("raw option values keep whitespace and markers independent of their display labels", () => {
  const question: QuestionItem = {
    question: "Pick both",
    multiSelect: true,
    options: ["x    y", "x y", "Safe (Recommended)"],
  };
  const choices = questionChoices(question);
  assert.deepEqual(
    choices.map(({ value, label }) => ({ value, label })),
    [
      { value: "x    y", label: "x    y" },
      { value: "x y", label: "x y" },
      { value: "Safe (Recommended)", label: "Safe" },
    ],
  );
  assert.deepEqual(
    questionAnswers(
      [question],
      [[choices[0]?.value ?? "", choices[1]?.value ?? "", choices[2]?.value ?? ""]],
      [""],
    ),
    ["x    y, x y, Safe (Recommended)"],
  );
});

test("saved normalized selections restore only unique matches and never submit stale values", () => {
  assert.deepEqual(
    questionAnswers(
      [{ question: "Spacing", multiSelect: true, options: ["x    y"] }],
      [["x y"]],
      [""],
    ),
    ["x    y"],
  );
  assert.deepEqual(
    questionAnswers([{ question: "Marker", options: ["Safe (Recommended)"] }], [["Safe"]], [""]),
    ["Safe (Recommended)"],
  );
  assert.deepEqual(
    questionAnswers(
      [{ question: "Exact", options: ["Safe", "Safe (Recommended)"] }],
      [["Safe"]],
      [""],
    ),
    ["Safe"],
  );
  assert.deepEqual(
    questionAnswers(
      [{ question: "Ambiguous", multiSelect: true, options: ["x    y", "x  y"] }],
      [["x y"]],
      [""],
    ),
    [""],
  );
  assert.deepEqual(
    questionAnswers(
      [{ question: "Order", multiSelect: true, options: ["x    y", "x y"] }],
      [["x y", "x    y", "Obsolete"]],
      [""],
    ),
    ["x y, x    y"],
  );
});

test("answers retain selection order, trim additions, allow custom text, and require every answer", () => {
  const questions: QuestionItem[] = [
    { question: "Port?" },
    { question: "Checks?", multiSelect: true, options: ["Lint", "Tests"] },
    { question: "Anything else?", options: ["Nothing"] },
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

test("session drafts restore collapse, progress, selections and replies under scoped keys", () => {
  const store = storage();
  const draft = {
    collapsed: true,
    questionIndex: 1,
    selections: [["First"], ["Lint", "Tests"]],
    notes: ["Note", "  Keep whitespace  "],
    response: "Review reply",
  };
  assert.equal(writeInboxDraft("project:a", "inbox:1", draft, store), true);
  assert.deepEqual(readInboxDraft("project:a", "inbox:1", store), draft);
  assert.deepEqual(readInboxDraft("project", 'a",["inbox:1', store), emptyInboxDraft());
  assert.notEqual(inboxDraftKey("a:b", "c"), inboxDraftKey("a", "b:c"));

  clearInboxDraft("project:a", "inbox:1", store);
  assert.deepEqual(readInboxDraft("project:a", "inbox:1", store), emptyInboxDraft());
});

test("invalid or unavailable session data falls back without losing valid fields", () => {
  const store = storage();
  const key = inboxDraftKey("project", "item");
  store.setItem(
    key,
    JSON.stringify({
      collapsed: true,
      questionIndex: 2,
      selections: [["Keep", 4], null, "invalid"],
      notes: ["Note", 5],
      response: "Reply",
    }),
  );
  assert.deepEqual(readInboxDraft("project", "item", store), {
    collapsed: true,
    questionIndex: 2,
    selections: [["Keep"], [], []],
    notes: ["Note", ""],
    response: "Reply",
  });
  store.setItem(key, "not json");
  assert.deepEqual(readInboxDraft("project", "item", store), emptyInboxDraft());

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
  assert.deepEqual(readInboxDraft("project", "item", denied), emptyInboxDraft());
  assert.equal(writeInboxDraft("project", "item", emptyInboxDraft(), denied), false);
  assert.doesNotThrow(() => clearInboxDraft("project", "item", denied));
});
