import type { Models } from "@earendil-works/pi-ai";
import type { ModelChoice } from "@eevee/agent";
import { ProjectError } from "./errors.ts";
import { type ModelProfileEntry, parseModelSpec } from "./roles.ts";

export type ResolvedModelProfile = {
  readonly profileId: string;
  readonly model: ModelChoice;
};

export function resolveProfileChoice(
  profiles: readonly ModelProfileEntry[],
  rawProfile: string,
  models: Models,
): ResolvedModelProfile {
  const trimmed = rawProfile.trim();
  if (trimmed === "") {
    throw new ProjectError("invalid_profile", "Model profile must not be empty.");
  }

  const matched =
    profiles.find((entry) => entry.id === trimmed) ??
    profiles.find((entry) => entry.id.toLowerCase() === trimmed.toLowerCase());
  if (matched !== undefined) {
    if (models.getModel(matched.model.provider, matched.model.modelId) === undefined) {
      throw new ProjectError(
        "invalid_profile",
        `Model profile "${matched.id}" references unknown model ${matched.model.provider}/${matched.model.modelId}.`,
      );
    }
    return { profileId: matched.id, model: matched.model };
  }

  if (trimmed.includes("/")) {
    const parsed = parseModelSpec(trimmed, models);
    if (parsed !== undefined) {
      return { profileId: trimmed, model: parsed };
    }
  }

  if (profiles.length > 0) {
    const names = profiles.map((entry) => entry.id).join(", ");
    throw new ProjectError(
      "invalid_profile",
      `Unknown model profile "${trimmed}". Available profiles: ${names}.`,
    );
  }
  throw new ProjectError("invalid_profile", `Unknown model profile "${trimmed}".`);
}

export type TicketModelChoice = {
  readonly profileId?: string;
  readonly model?: ModelChoice;
  readonly hasChange: boolean;
};

export function resolveTicketModelChoice(options: {
  readonly profiles: readonly ModelProfileEntry[];
  readonly models: Models;
  readonly profile?: string;
  readonly model?: ModelChoice;
  readonly defaultModel?: ModelChoice;
}): TicketModelChoice {
  let profileId: string | undefined;
  let effectiveModel: ModelChoice | undefined = options.defaultModel;

  if (options.profile !== undefined) {
    const resolved = resolveProfileChoice(options.profiles, options.profile, options.models);
    profileId = resolved.profileId;
    effectiveModel = resolved.model;
  }

  if (options.model !== undefined) {
    if (options.models.getModel(options.model.provider, options.model.modelId) === undefined) {
      throw new ProjectError(
        "invalid_model",
        `Unknown model ${options.model.provider}/${options.model.modelId}.`,
      );
    }
    effectiveModel = options.model;
  }

  return {
    ...(profileId === undefined ? {} : { profileId }),
    ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
    hasChange: options.profile !== undefined || options.model !== undefined,
  };
}
