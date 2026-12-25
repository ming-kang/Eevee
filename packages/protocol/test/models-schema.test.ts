import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ModelCostSchema as PiModelCostSchema,
  ModelInputLimitsSchema as PiModelInputLimitsSchema,
  ModelPromptCacheSchema as PiModelPromptCacheSchema,
  ThinkingLevelMapSchema as PiThinkingLevelMapSchema,
} from "@earendil-works/pi-ai/providers/model-schema";
import { validateWithSchema } from "../src/schemas/common.ts";
import {
  type CompatConfig,
  ModelCostSchema,
  type ModelEntryConfig,
  ModelEntryConfigSchema,
  ModelInputLimitsSchema,
  type ModelOverrideConfig,
  ModelPromptCacheSchema,
  ModelsConfigInputSchema,
  type ProviderConfig,
  ThinkingLevelMapSchema,
} from "../src/schemas/models.ts";

function expectRejected(value: unknown): void {
  const result = validateWithSchema(ModelsConfigInputSchema, value);
  assert.equal(result.ok, false, `expected ${JSON.stringify(value)} to be rejected`);
}

test("models schemas delegate model/compat fields to pi-ai schemas", () => {
  assert.equal(ModelCostSchema, PiModelCostSchema);
  assert.equal(ModelInputLimitsSchema, PiModelInputLimitsSchema);
  assert.equal(ModelPromptCacheSchema, PiModelPromptCacheSchema);
  assert.equal(ThinkingLevelMapSchema, PiThinkingLevelMapSchema);
});

test("models schema rejects invalid compat fields and non-object compat values", () => {
  for (const compat of [
    "not-an-object",
    { supportsDeveloperRole: "yes" },
    { supportsStore: 1 },
    { maxTokensField: "max_tokens_wrong" },
    { thinkingFormat: "bogus-format" },
    { thinkingFormat: 42 },
  ]) {
    expectRejected({
      providers: {
        custom: {
          baseUrl: "https://example.test/v1",
          api: "openai-completions",
          compat,
        },
      },
    });
  }
  expectRejected({
    providers: {
      custom: {
        models: [{ id: "m", compat: { supportsUsageInStreaming: "true" } }],
      },
    },
  });
});

test("models schema allows unknown compat extension fields", () => {
  const compat: CompatConfig = { supportsStore: true };
  const result = validateWithSchema(ModelsConfigInputSchema, {
    providers: {
      custom: {
        baseUrl: "https://example.test/v1",
        api: "openai-completions",
        compat: { ...compat, vendorSpecificFlag: { nested: [1, 2] } },
      },
    },
  });
  assert.equal(result.ok, true);
});

test("models schema enforces positive promptCache and bounded inputLimits from pi-ai", () => {
  for (const promptCache of [{ short: 0 }, { long: 0 }, { short: -5 }, { long: -0.5 }]) {
    expectRejected({
      providers: { custom: { models: [{ id: "m", promptCache }] } },
    });
  }
  for (const inputLimits of [
    { maxRequestBytes: 0 },
    { images: { maxPerMessage: 0 } },
    { images: { resize: { maxWidth: 0, jpegQuality: 50 } } },
    { images: { resize: { jpegQuality: 101 } } },
    { images: { resize: { jpegQuality: 1.5 } } },
  ]) {
    expectRejected({
      providers: { custom: { models: [{ id: "m", inputLimits }] } },
    });
  }
});

test("models schema accepts valid entry and override configs with Static-derived types", () => {
  const valid = validateWithSchema(ModelsConfigInputSchema, {
    providers: {
      custom: {
        baseUrl: "https://example.test/v1",
        api: "openai-completions",
        compat: { supportsStore: false, maxTokensField: "max_tokens", thinkingFormat: "deepseek" },
        models: [
          {
            id: "m",
            reasoning: true,
            thinkingLevelMap: { off: null, high: "high" },
            promptCache: { short: 60, long: 600 },
            inputLimits: {
              maxRequestBytes: 1024,
              images: { maxPerMessage: 4, resize: { maxWidth: 1024, jpegQuality: 85 } },
            },
            cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5 },
            compat: { supportsReasoningEffort: true },
          },
        ],
        modelOverrides: {
          m: {
            promptCache: { short: 120 },
            cost: { output: 3 },
            headers: { "X-Model": "yes" },
          },
        },
      },
    },
  });
  assert.equal(valid.ok, true);

  const entry: ModelEntryConfig = {
    id: "m",
    promptCache: { short: 30 },
    compat: { supportsStore: true },
  };
  const override: ModelOverrideConfig = { cost: { output: 2 }, headers: { "X-H": "1" } };
  const provider: ProviderConfig = { models: [entry], modelOverrides: { m: override } };
  const checked = validateWithSchema(ModelEntryConfigSchema, entry);
  assert.equal(checked.ok, true);
  assert.equal(provider.models?.[0]?.id, "m");
});
