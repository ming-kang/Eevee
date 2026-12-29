import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelChoice, ModelInfo, ThinkingLevel } from "@eevee/protocol";
import {
  directModelChoice,
  groupModels,
  isPointInSafeTriangle,
  pickerKey,
  thinkingLevels,
} from "./model-picker-core.ts";
import { workerModelPatch } from "./settings-general-core.ts";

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

test("model search combines the visible provider name, model name and id in any order", () => {
  const match = fixture("team-1", "v2", "Atlas Mini");
  const models = [
    match,
    fixture("team-1", "v1", match.name),
    fixture("team-2", "v2", match.name),
    { ...fixture("team-1", "v2-pro", match.name), available: false },
  ];
  const label = (id: string) => (id === "team-1" ? "工作室" : "个人");
  assert.deepEqual(groupModels(models, "  mini 工作室   V2 ", label), [
    { provider: null, models: [match] },
  ]);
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

test("worker model patches set or clear only the selected preset", () => {
  const precise: ModelChoice = {
    provider: "anthropic",
    modelId: "claude-opus-4-6",
    thinkingLevel: "high",
  };
  assert.deepEqual(workerModelPatch("Precise", precise), { Precise: precise });
  assert.deepEqual(workerModelPatch("Balanced", null), { Balanced: null });
});
