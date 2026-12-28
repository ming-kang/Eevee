import type {
  ModelChoice,
  ModelInfo,
  WorkerModels,
  WorkerModelsPatch,
  WorkerProfile,
} from "@eevee/protocol";
import {
  configuredWorkerProfiles,
  WORKER_PROFILE_DESCRIPTIONS,
  WORKER_PROFILES,
} from "@eevee/protocol";
import { readStorageJson, removeStorage, writeStorage } from "./storage.ts";

const ONBOARDING_KEY = "eevee:onboarding";

export const ONBOARDING_STEPS = ["providers", "router", "workers", "project"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export type OnboardingPhase = "wait" | "preload" | "ready";

export function onboardingPhase(
  hasProjects: boolean | undefined,
  projectHint: string | null,
): OnboardingPhase {
  if (hasProjects === undefined) return projectHint ? "wait" : "preload";
  return hasProjects ? "wait" : "ready";
}

export type OnboardingDraft = {
  readonly step?: OnboardingStep;
  readonly directory?: string;
  readonly title?: string;
};

export function readOnboardingDraft(storage?: Pick<Storage, "getItem">): OnboardingDraft {
  const value = readStorageJson(ONBOARDING_KEY, storage);
  if (!value || typeof value !== "object") return {};
  const { step, directory, title } = value as Record<string, unknown>;
  const known = ONBOARDING_STEPS.find((item) => item === step);
  return {
    ...(known && { step: known }),
    ...(typeof directory === "string" && directory.trim() && { directory }),
    ...(typeof title === "string" && { title }),
  };
}

export function writeOnboardingDraft(
  draft: OnboardingDraft | undefined,
  storage?: Pick<Storage, "setItem" | "removeItem">,
) {
  if (draft) writeStorage(ONBOARDING_KEY, JSON.stringify(draft), storage);
  else removeStorage(ONBOARDING_KEY, storage);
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

const hasUsableProfile = (workers: WorkerModels | undefined, models: readonly ModelInfo[]) =>
  configuredWorkerProfiles(workers).some(({ model }) => isModelAvailable(model, models));

export function firstUnfinishedStep(
  models: readonly ModelInfo[],
  router: ModelChoice | null | undefined,
  workers: WorkerModels | undefined,
): OnboardingStep {
  if (!models.length) return "providers";
  if (!isModelAvailable(router, models)) return "router";
  return hasUsableProfile(workers, models) ? "project" : "workers";
}

export function shownStep(
  chosen: OnboardingStep | undefined,
  unfinished: OnboardingStep,
): OnboardingStep {
  const wanted = chosen ?? (unfinished === "project" ? "project" : "providers");
  const isPast = ONBOARDING_STEPS.indexOf(wanted) > ONBOARDING_STEPS.indexOf(unfinished);
  return isPast ? unfinished : wanted;
}

export type PickedProfiles = Partial<Record<WorkerProfile, ModelChoice | null>>;

export function onboardingProfiles(
  workers: WorkerModels | undefined,
  picked: PickedProfiles,
  router: ModelChoice | null | undefined,
  models: readonly ModelInfo[],
) {
  const patch: WorkerModelsPatch = {};
  if (!hasUsableProfile(workers, models) && isModelAvailable(router, models))
    patch.Balanced = router;
  const rows = WORKER_PROFILES.map((id) => {
    const choice = picked[id];
    if (choice === null || isModelAvailable(choice, models)) patch[id] = choice;
    const model = id in patch ? patch[id] : workers?.[id];
    return {
      id,
      description: WORKER_PROFILE_DESCRIPTIONS[id],
      model: isModelAvailable(model, models) ? model : null,
    };
  });
  return { rows, patch, ready: rows.some(({ model }) => model) };
}
