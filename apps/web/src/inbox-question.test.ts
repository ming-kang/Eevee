import assert from "node:assert/strict";
import { test } from "node:test";
import type { QuestionItem } from "@eevee/protocol";
import {
  answersComplete,
  clearInboxDraft,
  emptyInboxDraft,
  inboxDraftKey,
  questionAnswers,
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
