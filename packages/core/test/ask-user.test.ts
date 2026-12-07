import assert from "node:assert/strict";
import { test } from "node:test";
import { validateWithSchema } from "@eevee/protocol";
import { createAskUserTool, normalizeAskUserArgs } from "../src/extensions/ask-user.ts";

test("normalizes flattened, stringified, and string-option question arguments before validation", () => {
  const input = {
    question: "Which checks?",
    questions: '[{"options":"[\\"Lint\\",\\"Tests\\"]","multiSelect":"true"}]',
  };
  const normalized = normalizeAskUserArgs(input);
  assert.deepEqual(normalized, {
    questions: [
      {
        question: "Which checks?",
        options: [{ label: "Lint" }, { label: "Tests" }],
        multiSelect: true,
      },
    ],
  });
  assert.equal(validateWithSchema(createAskUserTool().parameters, normalized).ok, true);
  assert.deepEqual(normalizeAskUserArgs({ question: "Which host?" }), {
    questions: [{ question: "Which host?" }],
  });
  assert.deepEqual(
    normalizeAskUserArgs({
      questions: [
        { question: "Pick one", options: ["Fast", { label: "Accurate", description: "Best" }] },
      ],
    }),
    {
      questions: [
        {
          question: "Pick one",
          options: [{ label: "Fast" }, { label: "Accurate", description: "Best" }],
        },
      ],
    },
  );
  assert.equal(
    validateWithSchema(createAskUserTool().parameters, normalizeAskUserArgs({ questions: "[" })).ok,
    false,
  );
});

test("infers review and failure without overriding an explicit kind", () => {
  assert.deepEqual(normalizeAskUserArgs({ summary: "Review this" }), {
    kind: "review",
    summary: "Review this",
  });
  assert.deepEqual(normalizeAskUserArgs({ message: "Something failed" }), {
    kind: "failure",
    message: "Something failed",
  });
  assert.deepEqual(
    normalizeAskUserArgs({ kind: "failure", summary: "Not a review", message: "Failed" }),
    {
      kind: "failure",
      summary: "Not a review",
      message: "Failed",
    },
  );
});
