import type { ModelChoice, ModelProfile, ModelProfilesDocument } from "@eevee/protocol";
import { FieldErrors } from "./form-errors.ts";
import type { Translate } from "./i18n-core.ts";

export const BUILTIN_MODEL_PROFILES = [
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
] as const;

export type BuiltinProfileId = (typeof BUILTIN_MODEL_PROFILES)[number]["id"];

type BuiltinProfileEntry = {
  readonly id: BuiltinProfileId;
  readonly description: string;
  readonly model: ModelChoice | null;
};

const BUILTIN_PROFILE_ID_SET: ReadonlySet<string> = new Set(
  BUILTIN_MODEL_PROFILES.map((profile) => profile.id),
);

function isBuiltinProfileId(id: string): id is BuiltinProfileId {
  return BUILTIN_PROFILE_ID_SET.has(id);
}

export function splitModelProfiles(profiles: readonly ModelProfile[]): {
  builtins: BuiltinProfileEntry[];
  custom: ModelProfile[];
} {
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));
  const builtins: BuiltinProfileEntry[] = BUILTIN_MODEL_PROFILES.map((preset) => ({
    id: preset.id,
    description: preset.description,
    model: byId.get(preset.id)?.model ?? null,
  }));
  const custom = profiles.filter((profile) => !isBuiltinProfileId(profile.id));
  return { builtins, custom };
}

function composeModelProfiles(
  builtins: readonly BuiltinProfileEntry[],
  custom: readonly ModelProfile[],
): ModelProfile[] {
  const configuredBuiltins: ModelProfile[] = [];
  for (const preset of BUILTIN_MODEL_PROFILES) {
    const entry = builtins.find((item) => item.id === preset.id);
    if (entry?.model) {
      configuredBuiltins.push({
        id: preset.id,
        description: preset.description,
        model: entry.model,
      });
    }
  }
  return [...configuredBuiltins, ...custom];
}

export function updateBuiltinProfileModel(
  document: ModelProfilesDocument,
  id: BuiltinProfileId,
  model: ModelChoice | null,
): ModelProfilesDocument {
  const { builtins, custom } = splitModelProfiles(document.profiles);
  const nextBuiltins = builtins.map((entry) => (entry.id === id ? { ...entry, model } : entry));
  return {
    ...document,
    profiles: composeModelProfiles(nextBuiltins, custom),
  };
}

export function replaceCustomModelProfiles(
  document: ModelProfilesDocument,
  custom: readonly ModelProfile[],
): ModelProfilesDocument {
  const { builtins } = splitModelProfiles(document.profiles);
  return {
    ...document,
    profiles: composeModelProfiles(builtins, custom),
  };
}

export function validateCustomProfiles(
  drafts: readonly { id: string; description: string; model: ModelChoice | null }[],
  t: Translate,
): ModelProfile[] {
  const seen = new Set<string>();
  return drafts.map(({ id, description, model }, index): ModelProfile => {
    const trimmedId = id.trim();
    const trimmedDescription = description.trim();
    if (!model || !trimmedId || !trimmedDescription) {
      const message = t("Each profile needs a name, description and model.");
      throw new FieldErrors({
        ...(!trimmedId && { [`${index}-id`]: message }),
        ...(!trimmedDescription && { [`${index}-description`]: message }),
        ...(!model && { [`${index}-model`]: message }),
      });
    }
    if (isBuiltinProfileId(trimmedId)) {
      throw new FieldErrors({
        [`${index}-id`]: t("Profile name conflicts with a built-in profile."),
      });
    }
    if (seen.has(trimmedId)) {
      throw new FieldErrors({
        [`${index}-id`]: t("Duplicate profile name: {name}", { name: trimmedId }),
      });
    }
    seen.add(trimmedId);
    return { id: trimmedId, description: trimmedDescription, model };
  });
}
