import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyThinkingLevels, matchModelFields, modelFields, modelPatch } from "./model-form.ts";

test("create includes only changed metadata and preserves an explicit token count of zero", () => {
  const fields = {
    ...modelFields(),
    id: " model-id ",
    maxTokens: "0",
    reasoning: true,
    thinkingLevels: emptyThinkingLevels(),
  };
  assert.deepEqual(modelPatch(fields), {
    id: "model-id",
    maxTokens: 0,
    reasoning: true,
    thinkingLevels: fields.thinkingLevels,
  });
  assert.throws(() => modelPatch({ ...fields, maxTokens: "-1" }), /nonnegative integers/);
  assert.throws(() => modelPatch({ ...fields, input: [] }), /input type/);
});

test("catalog auto-fill leaves the requested model ID alone", () => {
  const fields = matchModelFields(
    { ...modelFields(), id: "local-model" },
    {
      providerId: "provider",
      modelId: "reference",
      name: "Reference",
      api: "openai-completions",
      contextWindow: 64_000,
      maxTokens: 4_096,
      input: ["text", "image"],
      reasoning: true,
      tier: "exact",
      diffs: [],
    },
  );
  assert.deepEqual(modelPatch(fields), {
    id: "local-model",
    name: "Reference",
    contextWindow: 64_000,
    maxTokens: 4_096,
    input: ["text", "image"],
    reasoning: true,
  });
});
