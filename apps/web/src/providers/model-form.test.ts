import assert from "node:assert/strict";
import { test } from "node:test";
import {
  emptyThinkingLevels,
  formatContextWindow,
  matchModelFields,
  modelFields,
  modelPatch,
} from "./model-form.ts";

test("formats context window token counts compactly", () => {
  assert.equal(formatContextWindow(1_000_000), "1M");
  assert.equal(formatContextWindow(1_500_000), "1.5M");
  assert.equal(formatContextWindow(400_000), "400K");
  assert.equal(formatContextWindow(200_000), "200K");
  assert.equal(formatContextWindow(512), "512");
});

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
