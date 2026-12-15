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
    { label: "Safe", description: "Low risk", preview: "**Details**", recommended: true },
    { label: "快速", recommended: true },
    { label: "Other", recommended: false },
  ]);
  assert.equal(questionChoices({ question: "One", options: ["(Recommended)"] })[0]?.label, "");
});

test("answers retain selection order, trim additions, allow custom text, and require every answer", () => {
  const questions: QuestionItem[] = [
    { question: "Port?" },
    { question: "Checks?", multiSelect: true },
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
