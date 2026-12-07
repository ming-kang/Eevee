import assert from "node:assert/strict";
import { test } from "node:test";
import { validateWithSchema } from "@eevee/protocol";
import { createAskUserTool, normalizeAskUserArgs } from "../src/extensions/ask-user.ts";

test("normalizes flattened and stringified question arguments before validation", () => {
  const input = {
    question: "Which checks?",
    questions: '[{"options":"[\\"Lint\\",\\"Tests\\"]","multiSelect":"true"}]',
  };
  const normalized = normalizeAskUserArgs(input);
  assert.deepEqual(normalized, {
    questions: [{ question: "Which checks?", options: ["Lint", "Tests"], multiSelect: true }],
  });
  assert.equal(validateWithSchema(createAskUserTool().parameters, normalized).ok, true);
  assert.deepEqual(normalizeAskUserArgs({ question: "Which host?" }), {
    questions: [{ question: "Which host?" }],
  });
  assert.equal(
    validateWithSchema(createAskUserTool().parameters, normalizeAskUserArgs({ questions: "[" })).ok,
    false,
  );
});
