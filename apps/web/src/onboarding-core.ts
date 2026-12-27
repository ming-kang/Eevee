import type { ModelChoice, ModelInfo, ModelProfilesDocument } from "@eevee/protocol";
import {
  type BuiltinProfileId,
  splitModelProfiles,
  updateBuiltinProfileModel,
} from "./model-profiles-core.ts";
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

const hasUsableProfile = (document: ModelProfilesDocument, models: readonly ModelInfo[]) =>
  document.profiles.some(({ model }) => isModelAvailable(model, models));

export function firstUnfinishedStep(
  models: readonly ModelInfo[],
  router: ModelChoice | null | undefined,
  profiles: ModelProfilesDocument,
): OnboardingStep {
  if (!models.length) return "providers";
  if (!isModelAvailable(router, models)) return "router";
  return hasUsableProfile(profiles, models) ? "project" : "workers";
}

export function shownStep(
  chosen: OnboardingStep | undefined,
  unfinished: OnboardingStep,
): OnboardingStep {
  const wanted = chosen ?? (unfinished === "project" ? "project" : "providers");
  const isPast = ONBOARDING_STEPS.indexOf(wanted) > ONBOARDING_STEPS.indexOf(unfinished);
  return isPast ? unfinished : wanted;
}

export type PickedProfiles = Partial<Record<BuiltinProfileId, ModelChoice | null>>;

export function onboardingProfiles(
  document: ModelProfilesDocument,
  picked: PickedProfiles,
  router: ModelChoice | null | undefined,
  models: readonly ModelInfo[],
) {
  const { builtins, custom } = splitModelProfiles(document.profiles);
  const suggested = hasUsableProfile(document, models) ? null : (router ?? null);
  const rows = builtins.map((profile) => {
    const saved = profile.id === "Balanced" && suggested ? suggested : profile.model;
    const model = profile.id in picked ? picked[profile.id] : saved;
    return { ...profile, model: isModelAvailable(model, models) ? model : null };
  });
  const usable = custom.filter(({ model }) => isModelAvailable(model, models));
  return { rows, custom: usable, ready: usable.length > 0 || rows.some(({ model }) => model) };
}

export function saveOnboardingProfiles(
  document: ModelProfilesDocument,
  rows: ReturnType<typeof onboardingProfiles>["rows"],
  picked: PickedProfiles,
): ModelProfilesDocument {
  return rows
    .filter(({ id, model }) => model || id in picked)
    .reduce((next, { id, model }) => updateBuiltinProfileModel(next, id, model), document);
}
