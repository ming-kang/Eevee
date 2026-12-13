import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelChoice, ModelInfo, ModelProfilesDocument, ThinkingLevel } from "@eevee/protocol";
import {
  directModelChoice,
  groupModels,
  isPointInSafeTriangle,
  pickerKey,
  thinkingLevels,
} from "./model-picker-core.ts";
import {
  BUILTIN_MODEL_PROFILES,
  isBuiltinProfileId,
  replaceCustomModelProfiles,
  splitModelProfiles,
  updateBuiltinProfileModel,
} from "./model-profiles-core.ts";

const fixture = (
  provider: string,
  id: string,
  name: string,
  supportedThinkingLevels?: ThinkingLevel[],
): ModelInfo => ({
  provider,
  id,
  name,
  reasoning: !!supportedThinkingLevels,
  api: "faux",
  contextWindow: 16000,
  maxTokens: 2000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  available: true,
  ...(supportedThinkingLevels ? { supportedThinkingLevels } : {}),
});

test("safe triangle follows both submenu sides, including narrow and diagonal paths", () => {
  const right = { left: 100, right: 250, top: 30, bottom: 140 };
  const left = { left: -50, right: 100, top: 30, bottom: 140 };
  assert.ok(isPointInSafeTriangle({ x: 75, y: 89 }, { x: 50, y: 60 }, right));
  assert.ok(isPointInSafeTriangle({ x: 125, y: 45 }, { x: 150, y: 60 }, left));
  assert.ok(!isPointInSafeTriangle({ x: 75, y: 105 }, { x: 50, y: 60 }, right));
  assert.ok(!isPointInSafeTriangle({ x: 151, y: 60 }, { x: 150, y: 60 }, left));
  assert.ok(!isPointInSafeTriangle({ x: 101, y: 95 }, { x: 50, y: 60 }, right));
  assert.ok(!isPointInSafeTriangle({ x: 100, y: 80 }, { x: 100, y: 60 }, right));
});

test("model search matches names, ids, providers; empty search groups by provider", () => {
  const opus = fixture("anthropic", "c-46", "Claude Opus");
  const flash = fixture("google", "g-flash", "Gemini Flash");
  const haiku = fixture("anthropic", "c-45", "Claude Haiku");
  const unavailable: ModelInfo = { ...fixture("openai", "gpt-5", "GPT-5"), available: false };
  const models = [opus, unavailable, flash, haiku];
  assert.deepEqual(groupModels(models, " "), [
    { provider: "anthropic", models: [opus, haiku] },
    { provider: "google", models: [flash] },
  ]);
  assert.deepEqual(groupModels(models, " CLAUDE "), [{ provider: null, models: [opus, haiku] }]);
  assert.deepEqual(groupModels(models, "g-flash"), [{ provider: null, models: [flash] }]);
  assert.deepEqual(groupModels(models, "gpt"), [{ provider: null, models: [] }]);
  assert.deepEqual(groupModels(models, "missing"), [{ provider: null, models: [] }]);
});

test("direct selection keeps a supported level, defaults a sole level, otherwise omits it", () => {
  const active = { provider: "anthropic", modelId: "opus", thinkingLevel: "high" as const };
  const reasoning = fixture("g", "g", "Gemini", ["off", "high"]);
  assert.deepEqual(directModelChoice(reasoning, active), {
    provider: "g",
    modelId: "g",
    thinkingLevel: "high",
  });
  assert.deepEqual(directModelChoice(reasoning, { ...active, thinkingLevel: "xhigh" }), {
    provider: "g",
    modelId: "g",
  });
  assert.equal(
    directModelChoice(fixture("faux", "only", "Only", ["off"]), active).thinkingLevel,
    "off",
  );
  assert.deepEqual(directModelChoice(fixture("faux", "plain", "Plain"), active), {
    provider: "faux",
    modelId: "plain",
  });
  assert.deepEqual(thinkingLevels({ ...reasoning, reasoning: false }), []);
});

test("keyboard moves between search, model rows, and only nontrivial submenus", () => {
  const search = { row: -1, level: null };
  const row = { row: 0, level: null };
  const level = { row: 0, level: 2 };
  assert.deepEqual(pickerKey("ArrowDown", search, 4, 0), { kind: "focus", focus: row });
  assert.deepEqual(pickerKey("ArrowUp", row, 4, 0), {
    kind: "focus",
    focus: { row: 3, level: null },
  });
  assert.equal(pickerKey("ArrowRight", row, 4, 0), undefined);
  assert.equal(pickerKey("ArrowRight", row, 4, 1), undefined);
  assert.deepEqual(pickerKey("Enter", row, 4, 1), { kind: "select", focus: row });
  assert.deepEqual(pickerKey("ArrowRight", row, 4, 3, 2), { kind: "focus", focus: level });
  assert.deepEqual(pickerKey("ArrowDown", level, 4, 3), {
    kind: "focus",
    focus: { row: 0, level: 0 },
  });
  assert.deepEqual(pickerKey("Enter", level, 4, 3), { kind: "select", focus: level });
  assert.deepEqual(pickerKey("ArrowLeft", level, 4, 3), { kind: "focus", focus: row });
});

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
test("built-in profiles keep canonical order/ids and splitModelProfiles isolates customs", () => {
  assert.deepEqual(
    BUILTIN_MODEL_PROFILES.map(({ id }) => id),
    ["Quick", "Balanced", "Precise"],
  );
  for (const id of ["Quick", "Balanced", "Precise"]) assert.equal(isBuiltinProfileId(id), true);
  const { builtins, custom } = splitModelProfiles([
    { id: "Precise", description: "stale text", model: preciseModel },
    { id: "Research", description: "Long context research", model: customModel },
  ]);
  assert.deepEqual(
    builtins.map(({ id }) => id),
    ["Quick", "Balanced", "Precise"],
  );
  assert.equal(builtins[2]?.model, preciseModel);
  assert.equal(builtins[2]?.description, BUILTIN_MODEL_PROFILES[2].description);
  assert.deepEqual(custom, [
    { id: "Research", description: "Long context research", model: customModel },
  ]);
});

test("setting/clearing built-ins enforces canonical order; custom replace keeps built-ins", () => {
  const initial: ModelProfilesDocument = {
    profiles: [{ id: "Research", description: "Custom profile", model: customModel }],
    notes: "keep notes",
  };
  const withBalanced = updateBuiltinProfileModel(initial, "Balanced", balancedModel);
  assert.equal(withBalanced.notes, "keep notes");
  assert.deepEqual(
    withBalanced.profiles.map((i) => i.id),
    ["Balanced", "Research"],
  );
  const withQuick = updateBuiltinProfileModel(withBalanced, "Quick", fastModel);
  assert.deepEqual(
    withQuick.profiles.map((i) => i.id),
    ["Quick", "Balanced", "Research"],
  );
  assert.deepEqual(
    updateBuiltinProfileModel(withQuick, "Balanced", null).profiles.map((i) => i.id),
    ["Quick", "Research"],
  );
  const doc: ModelProfilesDocument = {
    profiles: [
      { id: "Quick", description: BUILTIN_MODEL_PROFILES[0].description, model: fastModel },
      { id: "OldCustom", description: "Old", model: customModel },
    ],
  };
  assert.deepEqual(
    replaceCustomModelProfiles(doc, [
      { id: "Reviewer", description: "Code review", model: balancedModel },
    ]).profiles.map((i) => i.id),
    ["Quick", "Reviewer"],
  );
});
