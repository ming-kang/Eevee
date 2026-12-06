import assert from "node:assert/strict";
import { test } from "node:test";
import type { EngineSettings } from "@eevee/protocol";
import {
  buildMemoryBudgetSettingsPatch,
  buildPromptsSettingsPatch,
  buildRunPolicySettingsPatch,
  formatTokenShorthand,
  hasFormErrors,
  isFormDirty,
  isPromptsFormDirty,
  memoryBudgetFormFromSettings,
  msToSecondsText,
  promptsFormFromSettings,
  runPolicyFormFromSettings,
  secondsTextToMs,
  validateMemoryBudgetForm,
  validateRunPolicyForm,
} from "../src/components/settings/config-form.ts";
import { cleanToolsSettings } from "../src/components/settings/tools-settings.ts";
import {
  commitSettingsSliceCandidate,
  flushSettingsSliceCandidate,
} from "../src/components/settings/useSettingsSliceForm.ts";
import { createSerialSaver } from "../src/lib/auto-save.ts";
import { computeContextBudgetBreakdown } from "../src/lib/context-budget.ts";
import { type LocaleKey, translateFor } from "../src/lib/i18n.ts";

test("duration helpers convert ms to human seconds without precision loss", () => {
  assert.equal(msToSecondsText(30_000), "30");
  assert.equal(msToSecondsText(1_500), "1.5");
  assert.equal(msToSecondsText(0), "0");
  assert.equal(secondsTextToMs("30"), 30_000);
  assert.equal(secondsTextToMs("1.5"), 1_500);
  assert.equal(secondsTextToMs("0"), 0);
  assert.equal(secondsTextToMs("-1"), undefined);
  assert.equal(secondsTextToMs("abc"), undefined);
});

test("runPolicy and memoryBudget forms produce disjoint settings patches without touching other slices", () => {
  const settings: EngineSettings = {
    maxActiveWorkers: 4,
    backgroundAfterMs: 15_000,
    routerContextTokens: 360_000,
    routerMemoryViewRatio: 0.15,
    workerContextTokens: 320_000,
    workerKeepRecentRatio: 0.1,
    routerInstructions: "Global rule",
    models: {
      router: { provider: "anthropic", modelId: "claude-sonnet-4" },
      dreamer: { provider: "anthropic", modelId: "claude-haiku-4-5" },
    },
    tools: {
      worker: { powershell: true },
    },
  };

  const runForm = runPolicyFormFromSettings(settings);
  assert.equal(runForm.backgroundAfterSec, "15");
  assert.equal(isFormDirty(runForm, runForm), false);

  const runPatch = buildRunPolicySettingsPatch(runForm);
  assert.deepEqual(runPatch, {
    maxActiveWorkers: 4,
    backgroundAfterMs: 15_000,
    models: {
      router: { provider: "anthropic", modelId: "claude-sonnet-4" },
      worker: null,
    },
    tools: {
      worker: { powershell: true },
    },
    merge: false,
  });
  assert.equal("routerInstructions" in runPatch, false);
  assert.equal("promptTemplates" in runPatch, false);
  assert.equal("routerContextTokens" in runPatch, false);

  const memForm = memoryBudgetFormFromSettings(settings);
  assert.equal(memForm.routerMemoryViewPct, "15");
  assert.equal(memForm.workerContextTokens, "320000");
  assert.equal(memForm.workerKeepRecentPct, "10");

  const memPatch = buildMemoryBudgetSettingsPatch(memForm);
  assert.deepEqual(memPatch, {
    models: {
      dreamer: { provider: "anthropic", modelId: "claude-haiku-4-5" },
    },
    routerContextTokens: 360_000,
    routerMemoryViewRatio: 0.15,
    workerContextTokens: 320_000,
    workerKeepRecentRatio: 0.1,
  });
  assert.equal("tools" in memPatch, false);
  assert.equal("routerInstructions" in memPatch, false);

  const normalizedDefaultTools = cleanToolsSettings(
    { router: { read: true }, worker: { ls: false } },
    true,
  );
  assert.equal(normalizedDefaultTools, undefined);
});

test("validateRunPolicyForm and validateMemoryBudgetForm report field errors cleanly", () => {
  const baseRun = runPolicyFormFromSettings({});
  assert.equal(hasFormErrors(validateRunPolicyForm(baseRun)), false);

  const invalidRun = {
    ...baseRun,
    maxActiveWorkers: "-1",
    backgroundAfterSec: "fast",
  };
  const runErrors = validateRunPolicyForm(invalidRun);
  assert.equal(hasFormErrors(runErrors), true);
  assert.ok(runErrors.maxActiveWorkers);
  assert.ok(runErrors.backgroundAfterSec);
  assert.throws(() => buildRunPolicySettingsPatch(invalidRun));

  const baseMem = memoryBudgetFormFromSettings({});
  assert.equal(hasFormErrors(validateMemoryBudgetForm(baseMem)), false);
  const invalidMem = {
    ...baseMem,
    routerContextTokens: "0",
    routerMemoryViewPct: "95",
  };
  const memErrors = validateMemoryBudgetForm(invalidMem);
  assert.equal(hasFormErrors(memErrors), true);
  assert.ok(memErrors.routerContextTokens);
  assert.ok(memErrors.routerMemoryViewPct);
  assert.throws(() => buildMemoryBudgetSettingsPatch(invalidMem));

  assert.equal(formatTokenShorthand("80000"), "80k");
  assert.equal(formatTokenShorthand("12500"), "12.5k");
  assert.equal(formatTokenShorthand("1500000"), "1.5M");
  assert.equal(formatTokenShorthand("500"), undefined);
  assert.equal(formatTokenShorthand("invalid"), undefined);

  const enT = (key: LocaleKey, params?: Readonly<Record<string, string | number>>) =>
    translateFor("en", key, params);
  const enErrors = validateRunPolicyForm(invalidRun, enT);
  assert.match(enErrors.maxActiveWorkers ?? "", /integer/i);

  const promptsForm = promptsFormFromSettings({ routerInstructions: "Stay concise" });
  assert.equal(isPromptsFormDirty(promptsForm, { routerInstructions: "  Stay concise  " }), false);
  assert.equal(isPromptsFormDirty(promptsForm, { routerInstructions: "Updated" }), true);
  assert.deepEqual(buildPromptsSettingsPatch({ routerInstructions: "   " }), {
    routerInstructions: null,
  });
});

test("commitSettingsSliceCandidate cancels pending debounced save on revert-to-clean and invalid edit", async () => {
  const savedPatches: string[] = [];
  const saver = createSerialSaver<{ readonly maxActiveWorkers: string }>({
    merge: (_prev, next) => next,
    save: async (form) => {
      savedPatches.push(form.maxActiveWorkers);
    },
    savedResetMs: 0,
  });

  const saved = { maxActiveWorkers: "3" };
  const validate = (form: { readonly maxActiveWorkers: string }) =>
    /^\d+$/.test(form.maxActiveWorkers) ? {} : { maxActiveWorkers: "invalid" };

  commitSettingsSliceCandidate({
    next: { maxActiveWorkers: "5" },
    saved,
    immediate: false,
    debounceMs: 25,
    isDirty: isFormDirty,
    validate,
    saver,
  });
  assert.equal(saver.hasPending(), true);

  commitSettingsSliceCandidate({
    next: { maxActiveWorkers: "3" },
    saved,
    immediate: false,
    debounceMs: 25,
    isDirty: isFormDirty,
    validate,
    saver,
  });
  assert.equal(saver.hasPending(), false);

  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.deepEqual(savedPatches, []);

  commitSettingsSliceCandidate({
    next: { maxActiveWorkers: "7" },
    saved,
    immediate: false,
    debounceMs: 25,
    isDirty: isFormDirty,
    validate,
    saver,
  });
  assert.equal(saver.hasPending(), true);

  commitSettingsSliceCandidate({
    next: { maxActiveWorkers: "-2" },
    saved,
    immediate: false,
    debounceMs: 25,
    isDirty: isFormDirty,
    validate,
    saver,
  });
  assert.equal(saver.hasPending(), false);

  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.deepEqual(savedPatches, []);

  commitSettingsSliceCandidate({
    next: { maxActiveWorkers: "6" },
    saved,
    immediate: false,
    debounceMs: 100,
    isDirty: isFormDirty,
    validate,
    saver,
  });
  await flushSettingsSliceCandidate({
    current: { maxActiveWorkers: "6" },
    saved,
    isDirty: isFormDirty,
    validate,
    saver,
  });
  assert.deepEqual(savedPatches, ["6"]);
});

test("computeContextBudgetBreakdown computes capped effective tokens and segment allocations", () => {
  const capped = computeContextBudgetBreakdown({
    contextWindow: 200_000,
    targetTokens: 400_000,
    reservedRatio: 0.1,
  });
  assert.equal(capped.capped, true);
  assert.equal(capped.effectiveTokens, 200_000 - 16_384);
  assert.equal(capped.reservedTokens + capped.headroomTokens, capped.effectiveTokens);

  const uncapped = computeContextBudgetBreakdown({
    contextWindow: undefined,
    targetTokens: 100_000,
    reservedRatio: 0.25,
  });
  assert.equal(uncapped.capped, false);
  assert.equal(uncapped.effectiveTokens, 100_000);
  assert.equal(uncapped.reservedTokens, 25_000);
  assert.equal(uncapped.headroomTokens, 75_000);
});
