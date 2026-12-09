import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelDetail } from "@eevee/protocol";
import {
  emptyThinkingLevels,
  formatContextWindow,
  inheritedCompat,
  matchModelFields,
  modelFields,
  modelPatch,
  thinkingLevelsFromMap,
} from "./model-form.ts";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, imageOutput: 0 };

function detail(overrides: Partial<ModelDetail>): ModelDetail {
  return {
    provider: "provider",
    id: "model",
    name: "Model",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    reasoning: false,
    input: ["text"],
    contextWindow: 200_000,
    maxTokens: 64_000,
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 },
    available: true,
    isCustom: false,
    isBuiltin: true,
    hasOverride: false,
    supportedThinkingLevels: [],
    thinkingLevels: emptyThinkingLevels(),
    ...overrides,
  };
}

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
    cost: ZERO_COST,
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
    cost: ZERO_COST,
  });
});

test("catalog auto-fill applies cost, thinking map, compat, and advanced diffs", () => {
  const fields = matchModelFields(
    { ...modelFields(), id: "custom" },
    {
      providerId: "provider",
      modelId: "reference",
      name: "Reference",
      api: "anthropic-messages",
      contextWindow: 200_000,
      maxTokens: 64_000,
      input: ["text"],
      reasoning: true,
      tier: "fuzzy",
      diffs: [
        {
          field: "cost",
          applicable: true,
          checked: true,
          same: false,
          currentText: "",
          referenceText: "{}",
          value: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, imageOutput: 30 },
        },
        {
          field: "thinkingLevelMap",
          applicable: true,
          checked: true,
          same: false,
          currentText: "",
          referenceText: "{}",
          value: { off: null, high: "xhigh", max: "ultimate" },
        },
        {
          field: "compat",
          applicable: true,
          checked: true,
          same: false,
          currentText: "",
          referenceText: "{}",
          value: { thinkingFormat: "openrouter" },
        },
        {
          field: "samplingParams",
          applicable: true,
          checked: true,
          same: false,
          currentText: "",
          referenceText: "{}",
          value: { temperature: 0.5 },
        },
      ],
    },
  );
  assert.deepEqual(fields.cost, {
    input: "3",
    output: "15",
    cacheRead: "0.3",
    cacheWrite: "3.75",
    imageOutput: "30",
  });
  assert.deepEqual(fields.thinkingLevels?.high, {
    enabled: true,
    mappedTo: "xhigh",
    inherited: false,
  });
  assert.equal(fields.thinkingLevels?.off.enabled, false);
  assert.deepEqual(modelPatch(fields).compat, { thinkingFormat: "openrouter" });
  assert.deepEqual(modelPatch(fields).samplingParams, { temperature: 0.5 });
});

test("thinkingLevelsFromMap derives enabled state and mappings", () => {
  const config = thinkingLevelsFromMap({
    off: null,
    low: "low",
    high: "xhigh",
    xhigh: "extreme",
  });
  assert.equal(config.off.enabled, false);
  assert.deepEqual(config.low, { enabled: true, inherited: false, mappedTo: undefined });
  assert.deepEqual(config.high, { enabled: true, mappedTo: "xhigh", inherited: false });
  assert.deepEqual(config.xhigh, { enabled: true, mappedTo: "extreme", inherited: false });
  assert.equal(config.max.enabled, false);
});

test("modelPatch sends api, baseUrl, cost, compat, headers, and advanced fields", () => {
  const provider = {
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    config: { api: "anthropic-messages", compat: { thinkingFormat: "openrouter" } },
  };
  const fields = {
    ...modelFields(undefined, provider),
    id: "custom-model",
    api: "openai-completions",
    cost: { input: "2", output: "8", cacheRead: "1", cacheWrite: "2", imageOutput: "40" },
    advanced: {
      inputLimits: '{"maxImageBytes": 100}',
      promptCache: "",
      samplingParams: "",
      samplingParamsByThinkingLevel: "",
    },
  };
  fields.compat = { values: { supportsStrictMode: false }, pending: {} };
  const patch = modelPatch(fields, undefined, { provider });
  assert.equal(patch.api, "openai-completions");
  assert.equal(patch.baseUrl, undefined);
  assert.deepEqual(patch.cost, {
    input: 2,
    output: 8,
    cacheRead: 1,
    cacheWrite: 2,
    imageOutput: 40,
  });
  assert.deepEqual(patch.compat, { supportsStrictMode: false });
  assert.deepEqual(patch.inputLimits, { maxImageBytes: 100 });
});

test("modelPatch clears removed fields with null and rejects bad advanced JSON", () => {
  const model = detail({
    isCustom: true,
    api: "anthropic-messages",
    headers: { "X-Custom": "1" },
    inputLimits: { images: { maxBytes: 10 } },
  });
  const provider = {
    api: "anthropic-messages",
    baseUrl: "https://api.example.com/v1",
    config: { api: "anthropic-messages", baseUrl: "https://api.example.com/v1" },
  };
  const fields = modelFields(model, provider);
  fields.headers = [];
  fields.advanced.inputLimits = "";
  const patch = modelPatch(fields, model, { provider });
  assert.deepEqual(patch.headers, {});
  assert.equal(patch.inputLimits, null);
  fields.advanced.promptCache = "{bad json";
  assert.throws(() => modelPatch(fields, model, { provider }), /valid JSON/);
});

test("builtin model patches only changed cost keys and override compat", () => {
  const model = detail({
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1, imageOutput: 30 },
    compat: { thinkingFormat: "openrouter", store: false },
    override: { compat: { store: false } },
  });
  const provider = { api: "openai-completions", baseUrl: "", config: {} };
  const fields = modelFields(model, provider);
  fields.cost.output = "9";
  fields.cost.imageOutput = "";
  fields.compat = {
    values: { store: false, supportsDeveloperRole: true },
    pending: {},
  };
  const patch = modelPatch(fields, model, { provider });
  assert.deepEqual(patch.cost, { output: 9, imageOutput: 0 });
  assert.deepEqual(patch.compat, { store: false, supportsDeveloperRole: true });
});

test("inheritedCompat separates provider values from model-owned overrides", () => {
  const provider = {
    api: "openai-completions",
    baseUrl: "",
    config: { compat: { thinkingFormat: "openrouter" } },
  };
  const custom = detail({
    isCustom: true,
    compat: { thinkingFormat: "openrouter", store: false },
  });
  assert.deepEqual(inheritedCompat(custom, provider), { thinkingFormat: "openrouter" });
  assert.deepEqual(modelFields(custom, provider).compat.values, { store: false });
  const builtin = detail({
    compat: { thinkingFormat: "openrouter", store: false },
    override: { compat: { store: false } },
  });
  assert.deepEqual(inheritedCompat(builtin, provider), { thinkingFormat: "openrouter" });
  assert.deepEqual(inheritedCompat(undefined, provider), { thinkingFormat: "openrouter" });
});
