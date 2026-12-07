import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_MODEL_PROFILE_PRESETS,
  type ModelChoice,
  type ModelProfilesDocument,
} from "@eevee/protocol";
import { translate } from "./i18n-core.ts";
import {
  BUILTIN_MODEL_PROFILES,
  isBuiltinProfileId,
  replaceCustomModelProfiles,
  splitModelProfiles,
  updateBuiltinProfileModel,
  validateCustomProfiles,
} from "./model-profiles-core.ts";

const fastModel: ModelChoice = { provider: "openai", modelId: "gpt-5-mini" };
const balancedModel: ModelChoice = {
  provider: "anthropic",
  modelId: "claude-sonnet-4-6",
  thinkingLevel: "medium",
};
const preciseModel: ModelChoice = {
  provider: "anthropic",
  modelId: "claude-opus-4-6",
  thinkingLevel: "high",
};
const customModel: ModelChoice = { provider: "openai", modelId: "o4-mini" };

test("built-in profiles match canonical order and exact read-only descriptions", () => {
  assert.deepEqual(
    BUILTIN_MODEL_PROFILES.map(({ id, description }) => ({ id, description })),
    [
      {
        id: "Quick",
        description: "Fast, lightweight model for simple, well-scoped tasks.",
      },
      {
        id: "Balanced",
        description: "General-purpose model for everyday research, writing, and execution.",
      },
      {
        id: "Precise",
        description: "High-capability model for complex reasoning and high-stakes work.",
      },
    ],
  );
  assert.deepEqual(DEFAULT_MODEL_PROFILE_PRESETS, BUILTIN_MODEL_PROFILES);
  assert.equal(isBuiltinProfileId("Quick"), true);
  assert.equal(isBuiltinProfileId("Balanced"), true);
  assert.equal(isBuiltinProfileId("Precise"), true);
  assert.equal(isBuiltinProfileId("Custom"), false);
});

test("splitModelProfiles returns all built-ins in order and isolates custom profiles", () => {
  const { builtins, custom } = splitModelProfiles([
    { id: "Precise", description: "stale text", model: preciseModel },
    { id: "Research", description: "Long context research", model: customModel },
  ]);
  assert.deepEqual(builtins, [
    {
      id: "Quick",
      description: "Fast, lightweight model for simple, well-scoped tasks.",
      model: null,
    },
    {
      id: "Balanced",
      description: "General-purpose model for everyday research, writing, and execution.",
      model: null,
    },
    {
      id: "Precise",
      description: "High-capability model for complex reasoning and high-stakes work.",
      model: preciseModel,
    },
  ]);
  assert.deepEqual(custom, [
    { id: "Research", description: "Long context research", model: customModel },
  ]);
});

test("setting and clearing built-in profiles enforces Router visibility and canonical metadata", () => {
  const initial: ModelProfilesDocument = {
    profiles: [{ id: "Research", description: "Custom profile", model: customModel }],
    notes: "keep notes",
  };
  const withBalanced = updateBuiltinProfileModel(initial, "Balanced", balancedModel);
  assert.equal(withBalanced.notes, "keep notes");
  assert.deepEqual(
    withBalanced.profiles.map((item) => item.id),
    ["Balanced", "Research"],
  );
  assert.equal(
    withBalanced.profiles[0]?.description,
    "General-purpose model for everyday research, writing, and execution.",
  );

  const withQuick = updateBuiltinProfileModel(withBalanced, "Quick", fastModel);
  assert.deepEqual(
    withQuick.profiles.map((item) => item.id),
    ["Quick", "Balanced", "Research"],
  );

  const clearedBalanced = updateBuiltinProfileModel(withQuick, "Balanced", null);
  assert.deepEqual(
    clearedBalanced.profiles.map((item) => item.id),
    ["Quick", "Research"],
  );
});

test("replaceCustomModelProfiles keeps configured built-ins untouched", () => {
  const doc: ModelProfilesDocument = {
    profiles: [
      {
        id: "Quick",
        description: "Fast, lightweight model for simple, well-scoped tasks.",
        model: fastModel,
      },
      { id: "OldCustom", description: "Old", model: customModel },
    ],
  };
  const updated = replaceCustomModelProfiles(doc, [
    { id: "Reviewer", description: "Code review", model: balancedModel },
  ]);
  assert.deepEqual(
    updated.profiles.map((item) => item.id),
    ["Quick", "Reviewer"],
  );
});

test("validateCustomProfiles rejects missing fields, built-in collisions, and duplicates", () => {
  const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
    translate("en", key, params);

  assert.throws(
    () => validateCustomProfiles([{ id: " ", description: "desc", model: customModel }], t),
    /Each profile needs a name, description and model\./,
  );
  assert.throws(
    () => validateCustomProfiles([{ id: "Quick", description: "desc", model: customModel }], t),
    /conflicts with a built-in profile/,
  );
  assert.throws(
    () =>
      validateCustomProfiles(
        [
          { id: "Docs", description: "a", model: customModel },
          { id: "Docs", description: "b", model: fastModel },
        ],
        t,
      ),
    /Duplicate profile name: Docs/,
  );
  assert.deepEqual(
    validateCustomProfiles([{ id: " Docs ", description: " Write docs ", model: customModel }], t),
    [{ id: "Docs", description: "Write docs", model: customModel }],
  );
});
