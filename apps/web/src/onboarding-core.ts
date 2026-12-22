import type { ModelChoice, ModelInfo } from "@eevee/protocol";
import { readStorageJson, removeStorage, writeStorage } from "./storage.ts";

const ONBOARDING_KEY = "eevee:onboarding";

export type OnboardingDraft = { readonly directory: string; readonly title?: string };

export function readOnboardingDraft(
  storage?: Pick<Storage, "getItem">,
): OnboardingDraft | undefined {
  const value = readStorageJson(ONBOARDING_KEY, storage);
  if (!value || typeof value !== "object") return undefined;
  const { directory, title } = value as Record<string, unknown>;
  if (typeof directory !== "string" || !directory.trim()) return undefined;
  return typeof title === "string" ? { directory, title } : { directory };
}

export function writeOnboardingDraft(
  draft: OnboardingDraft | undefined,
  storage?: Pick<Storage, "setItem" | "removeItem">,
) {
  if (draft) writeStorage(ONBOARDING_KEY, JSON.stringify(draft), storage);
  else removeStorage(ONBOARDING_KEY, storage);
}

export type OnboardingStep = "connect" | "directory" | "start";

export function onboardingStep(models: readonly ModelInfo[], directory?: string): OnboardingStep {
  if (!models.length) return "connect";
  return directory ? "start" : "directory";
}

export function isModelAvailable(
  choice: ModelChoice | null | undefined,
  models: readonly ModelInfo[],
): choice is ModelChoice {
  return (
    !!choice &&
    models.some(({ provider, id }) => provider === choice.provider && id === choice.modelId)
  );
}
